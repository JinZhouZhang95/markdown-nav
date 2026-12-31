// 后台：按需注入主包、读文件 / 目录列表（file:// 需要扩展的“文件 URL 访问”权限）
// 读取上限：文本 2 MB、二进制（DOCX 预览）10 MB，超出的部分不读；文本响应带 size（实际读取字节数）、truncated、
// sha256（编辑保存时比对磁盘是否变过）与 editBlock（能否就地编辑：encoding | lineEndings | size）
import { sha256Hex, textEditBlock } from '../shared/text-edit.js'
import { decodeText } from '../shared/decode.js'
const CAP = { read: 2e6, binary: 10e6 }
async function readCap(body, cap) {
  const reader = body.getReader()
  const chunks = []
  let n = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    n += value.length
    if (cap && n >= cap) { reader.cancel().catch(() => {}); break }
  }
  const out = new Uint8Array(cap ? Math.min(n, cap) : n)
  let o = 0
  for (const c of chunks) {
    if (o >= out.length) break
    out.set(c.subarray(0, out.length - o), o)
    o += c.length
  }
  return out
}
const toBase64 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s) }

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender.tab?.id
  if (msg.type === 'boot' && tabId != null) {
    chrome.scripting.insertCSS({ target: { tabId }, files: ['dist/content.css'] })
      .then(() => chrome.scripting.executeScript({ target: { tabId }, files: ['dist/content.js'] }))
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: String(e.message || e) }))
    return true
  }
  if (msg.type === 'inject' && tabId != null && Array.isArray(msg.files)) {
    // 只允许注入扩展自带的 vendor 脚本
    const files = msg.files.filter((f) => /^vendor\/[\w.-]+\/[\w.-]+$/.test(f))
    if (!files.length) { sendResponse({ ok: false, error: 'invalid files' }); return false }
    chrome.scripting.executeScript({ target: { tabId }, files })
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: String(e.message || e) }))
    return true
  }
  if (msg.type === 'listing' && tabId != null && typeof msg.url === 'string' && /^file:\/\//.test(msg.url) && typeof msg.html === 'string' && msg.html.length < 5e6) {
    // 隐藏目录帧回传的目录页 HTML → 转交同一标签页的顶层帧
    chrome.tabs.sendMessage(tabId, { type: 'listing', url: msg.url, html: msg.html }, { frameId: 0 }).catch(() => {})
    return false
  }
  if (msg.type === 'ping') { sendResponse({ ok: true }); return false } // 只为确认后台已在运行：目录帧 load 后的 800ms 从这次应答起算（shared/bg.js）
  if (['read', 'list', 'binary'].includes(msg.type) && typeof msg.url === 'string' && /^(file|https?):/i.test(msg.url)) {
    const cap = CAP[msg.type] || 0
    fetch(msg.url, { cache: 'no-store', signal: AbortSignal.timeout(10000) })
      .then(async (r) => {
        if (!r.ok) throw new Error('HTTP ' + r.status)
        const bytes = await readCap(r.body, cap)
        const truncated = !!cap && bytes.length >= cap
        if (msg.type === 'binary') return sendResponse({ ok: true, b64: toBase64(bytes), size: bytes.length, truncated })
        const text = decodeText(bytes)
        const edit = msg.type === 'read' ? { sha256: await sha256Hex(bytes), editBlock: truncated ? 'size' : textEditBlock(bytes) } : {}
        sendResponse({ ok: true, text, html: text, size: bytes.length, truncated, ...edit })
      })
      .catch((e) => sendResponse({ ok: false, error: String(e.message || e) }))
    return true
  }
  return false
})
