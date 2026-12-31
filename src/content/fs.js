// 本地目录写入（新建文件夹、编辑后保存）。扩展没有磁盘写权限，只能走 File System Access API：
// 由用户在浏览器对话框里选中根目录授权一次；句柄存 IndexedDB，下次 queryPermission 仍为 granted 就不用再弹
import { sha256Hex, encodeEditedText } from '../shared/text-edit.js'
import { inRoot } from '../shared/util.js'
const mem = new Map() // rootUrl -> { handle }，IndexedDB 不可用时只在内存里记
let db = undefined
// 打开 IndexedDB（file:// 页面上不保证可用：出错或 3 秒无响应都视为不可用）
function openDb() {
  if (db !== undefined) return db
  db = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 3000)
    const done = (v) => { clearTimeout(timer); resolve(v) }
    try {
      const r = indexedDB.open('mdn-fs', 1)
      r.onupgradeneeded = () => r.result.createObjectStore('roots')
      r.onsuccess = () => done(r.result)
      r.onerror = r.onblocked = () => done(null)
    } catch { done(null) }
  })
  return db
}
async function idb(mode, fn) {
  const d = await openDb()
  if (!d) return undefined
  return new Promise((resolve) => {
    try {
      const tx = d.transaction('roots', mode)
      const rq = fn(tx.objectStore('roots'))
      tx.oncomplete = () => resolve(rq.result)
      tx.onabort = tx.onerror = () => resolve(undefined)
    } catch { resolve(undefined) } // 句柄无法结构化克隆等情况：不影响内存缓存
  })
}

// 仅本地目录（非盘符根）且浏览器支持选择目录
const dirName = (url) => { try { return decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || '') } catch { return '' } }
export const canCreateFolder = (rootUrl) => /^file:\/\/[^?#]*\/$/.test(rootUrl) && dirName(rootUrl) !== '' && typeof globalThis.showDirectoryPicker === 'function'
// 文件系统不区分大小写（Windows、macOS）：根目录输入框里的目录名与句柄上的（磁盘上的）大小写可以不同，却是同一个目录
const sameName = (a, b) => a.toLowerCase() === b.toLowerCase()

// 取根目录句柄：已授权直接返回；pick=true 且未授权时弹对话框（必须在用户手势里调用）
// 抛错：'unsupported' | 'mismatch'（选中的不是当前根目录）| 'denied' | 'aborted'
export async function rootHandle(rootUrl, { pick = false } = {}) {
  if (!canCreateFolder(rootUrl)) throw new Error('unsupported')
  const name = dirName(rootUrl)
  const rec = mem.get(rootUrl) || (await idb('readonly', (s) => s.get(rootUrl)))
  let h = rec?.handle
  if (h && !sameName(h.name, name)) h = null
  if (h && (await h.queryPermission({ mode: 'readwrite' })) === 'granted') return h
  if (!pick) throw new Error('denied')
  if (h && (await h.requestPermission({ mode: 'readwrite' })) === 'granted') {
    mem.set(rootUrl, rec)
    return h
  }
  try { h = await globalThis.showDirectoryPicker({ mode: 'readwrite' }) } catch (e) { throw new Error(e?.name === 'AbortError' ? 'aborted' : 'denied') }
  if (!sameName(h.name, name)) throw new Error('mismatch')
  if ((await h.queryPermission({ mode: 'readwrite' })) !== 'granted') throw new Error('denied')
  mem.set(rootUrl, { handle: h })
  await idb('readwrite', (s) => s.put({ handle: h }, rootUrl))
  return h
}

// 在根目录下新建文件夹（dirUrl 为 rootUrl 或其子目录）
export async function createFolder(rootUrl, dirUrl, name) {
  const root = await rootHandle(rootUrl)
  let h = root
  for (const part of decodeURIComponent(dirUrl.slice(rootUrl.length)).split('/').filter(Boolean)) h = await h.getDirectoryHandle(part)
  await h.getDirectoryHandle(name, { create: true })
}

export const validFolderName = (name) => name !== '' && name !== '.' && name !== '..' && !/[\\/:*?"<>|]/.test(name)

// 根目录下某目录（rootUrl 或其子目录）的句柄
export async function dirHandle(rootUrl, dirUrl, { pick = false } = {}) {
  if (!inRoot(dirUrl, rootUrl)) throw new Error('outside') // 编辑期间根目录变了
  const root = await rootHandle(rootUrl, { pick })
  let h = root
  for (const part of decodeURIComponent(dirUrl.slice(rootUrl.length)).split('/').filter(Boolean)) h = await h.getDirectoryHandle(part)
  return h
}

// 取根目录下文件的句柄（pick=true 时未授权可在用户手势里弹对话框 / 请求权限）
export async function fileHandle(rootUrl, fileUrl, { pick = false } = {}) {
  const dir = await dirHandle(rootUrl, fileUrl.slice(0, fileUrl.lastIndexOf('/') + 1), { pick })
  return dir.getFileHandle(decodeURIComponent(fileUrl.slice(fileUrl.lastIndexOf('/') + 1)))
}

// 保存编辑：磁盘上的字节须仍是编辑开始时的那一份（sha256 与 base 一致），否则返回 conflict；
// 沿用磁盘文件的 BOM 与换行风格写入；createWritable 写临时文件、close 时替换，中途失败不留半截
export async function writeText(rootUrl, fileUrl, text, base) {
  const fh = await fileHandle(rootUrl, fileUrl, { pick: true })
  const current = new Uint8Array(await (await fh.getFile()).arrayBuffer())
  if ((await sha256Hex(current)) !== base) return { conflict: true }
  const bytes = encodeEditedText(text, current)
  const w = await fh.createWritable()
  try { await w.write(bytes); await w.close() } catch (e) { try { await w.abort() } catch {} throw e }
  return { sha256: await sha256Hex(bytes) }
}

// 重命名（同一目录内改名，同 pi-web 的 rename）：FileSystemHandle.move。返回新 URL
export async function moveEntry(rootUrl, url, newName) {
  const isDir = url.endsWith('/')
  const base = isDir ? url.slice(0, -1) : url
  const h = isDir ? await dirHandle(rootUrl, url, { pick: true }) : await fileHandle(rootUrl, url, { pick: true })
  if (typeof h.move !== 'function') throw new Error('unsupported')
  await h.move(newName)
  return base.slice(0, base.lastIndexOf('/') + 1) + encodeURIComponent(newName) + (isDir ? '/' : '')
}

// 删除（目录连内容一起删，调用方已确认）
export async function removeEntry(rootUrl, url) {
  const isDir = url.endsWith('/')
  const base = isDir ? url.slice(0, -1) : url
  const dir = await dirHandle(rootUrl, base.slice(0, base.lastIndexOf('/') + 1), { pick: true })
  await dir.removeEntry(decodeURIComponent(base.slice(base.lastIndexOf('/') + 1)), { recursive: isDir })
}
