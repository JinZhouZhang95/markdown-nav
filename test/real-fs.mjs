// 真实环境验证：带界面的 Edge（临时配置目录，不影响正在运行的 Edge）+ 临时测试文件夹。
// 验证授权对话框、新建文件夹、重命名、删除、编辑保存、复制路径在真实磁盘与系统剪贴板上的结果。
// 用法：node test/real-fs.mjs（会在桌面短暂弹出 Edge 窗口）
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { launch, connect, sleep } from './cdp.mjs'

const here = import.meta.dirname
const log = (...a) => console.log('[real]', ...a)
let pass = 0, fail = 0
const check = (name, ok, info = '') => { (ok ? pass++ : fail++); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info ? '  ' + info : ''}`) }
const ps = (file, args = []) => spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(here, file), ...args], { encoding: 'utf8', timeout: 60000 })

// 临时测试文件夹：建在工作目录下（Edge 拒绝授权 AppData\Local\Temp 下的文件夹：提示“包含系统文件”）
const work = realpathSync.native(mkdtempSync(join(process.cwd(), 'mdnav-real-')))
const site = join(work, 'site')
mkdirSync(join(site, 'sub'), { recursive: true })
mkdirSync(join(site, 'toDelete'), { recursive: true })
writeFileSync(join(site, 'a.md'), '---\ntitle: 真实测试\n---\n\n# 标题\n\n正文。\n')
writeFileSync(join(site, 'crlf.md'), '\uFEFF# CRLF\r\n\r\n第一行\r\n')
writeFileSync(join(site, 'notes.txt'), '笔记\n')
writeFileSync(join(site, 'sub', 'c.md'), '# 子文档\n')
writeFileSync(join(site, 'toDelete', 'inner.txt'), '要被一起删掉的文件\n')
const siteUrl = pathToFileURL(site).href + '/'
log('测试文件夹:', site)

const page = await launch({ port: Number(process.env.MDN_PORT) || 9334, headless: false, loadExtension: join(here, '../ext') })
let cdp
try {
  cdp = await connect(page.base)
  const ev = (s) => cdp.evaluate(s)
  const waitFor = cdp.waitFor
  const center = (sel) => ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; el.scrollIntoView({ block: 'nearest' }); const r = el.getBoundingClientRect(); return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)] })()`)
  const mouse = async (p, type, button = 'left') => cdp.send('Input.dispatchMouseEvent', { type, x: p[0], y: p[1], button, clickCount: 1 })
  const clickReal = async (sel) => { const p = await center(sel); if (!p) return false; await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p[0], y: p[1] }); await mouse(p, 'mousePressed'); await mouse(p, 'mouseReleased'); return true }
  const rowCenter = (name) => ev(`(() => { const li = [...document.querySelectorAll('.mdn-tree .mdn-node')].find(n => n.querySelector('.mdn-label')?.textContent === ${JSON.stringify(name)}); if (!li) return null; li.scrollIntoView({ block: 'nearest' }); const r = li.querySelector('.mdn-row').getBoundingClientRect(); return [Math.round(r.left + 80), Math.round(r.top + r.height / 2)] })()`)
  const rightClickRow = async (name) => { const p = await rowCenter(name); if (!p) return false; await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p[0], y: p[1] }); await mouse(p, 'mousePressed', 'right'); await mouse(p, 'mouseReleased', 'right'); return waitFor('!!document.querySelector(".mdn-menu")', 5000) }
  const enterOn = (sel) => ev(`(() => { const i = document.querySelector(${JSON.stringify(sel)}); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })()`)
  const dialog = (timeout) => ps('dialog.ps1', ['-Path', site, '-TimeoutSec', String(timeout)]).stdout || ''
  // 导航：不等 CDP 的 load 事件（带界面的 Edge 首次启动时标签页状态不定），直接轮询页面就绪
  const nav = async (url) => {
    const r = await cdp.send('Page.navigate', { url })
    if (r.errorText) throw new Error('navigate: ' + r.errorText)
    return waitFor(`document.readyState === "complete" && location.href.split('#')[0] === ${JSON.stringify(url)}`, 20000)
  }

  await cdp.send('Page.bringToFront')
  await nav(siteUrl + 'a.md')
  await waitFor('!!document.querySelector(".mdn-tree .mdn-node")', 20000)
  await sleep(500)
  check('页面接管，根目录为测试文件夹', (await ev('document.querySelector(".mdn-root-input").value')) === site + '\\', await ev('document.querySelector(".mdn-root-input").value'))

  // A. 复制绝对路径：真实右键 + 真实点击，核对系统剪贴板
  check('右键行弹出菜单', await rightClickRow('notes.txt'))
  await clickReal('.mdn-menu-item[data-id="copy"]')
  await sleep(600)
  const clip = (ps('get-clipboard.ps1').stdout || '').trim()
  check('复制绝对路径：系统剪贴板内容正确', clip === join(site, 'notes.txt'), JSON.stringify(clip))
  check('状态行提示已复制路径', /已复制路径/.test(await ev('document.querySelector(".mdn-tree-status").textContent')), await ev('document.querySelector(".mdn-tree-status").textContent'))

  // B. 新建文件夹：真实的授权对话框（对话框只在 Edge 窗口处于前台时弹出：先把测试窗口切到前台，再用 UI 自动化填路径并确认）
  log('前置窗口:', (ps('focus-window.ps1', ['-TitleLike', '真实测试 - ']).stdout || '').trim())
  await sleep(500)
  await clickReal('[data-tool=newfolder]')
  const d1 = dialog(25)
  log('对话框自动化:', d1.trim().replace(/\r?\n/g, ' | '))
  check('授权对话框被自动填写并确认', /CLICKED/.test(d1), d1.split(/\r?\n/).slice(0, 8).join(' | '))
  // 选完文件夹后 Edge 可能再问一次“允许此站点编辑文件？”：点“允许”
  const perm = ps('permission.ps1', ['-TitleLike', '真实测试 - ']).stdout.trim()
  log('编辑权限提示:', perm)
  const inputOk = await waitFor('!!document.querySelector(".mdn-newfolder-input")', 15000)
  check('授权后出现新建文件夹输入框', inputOk)
  if (!inputOk) { // 失败时留下现场：状态行、内容脚本的控制台错误、屏幕截图
    log('状态行:', await ev('document.querySelector(".mdn-tree-status").textContent'))
    log('控制台:', cdp.events.filter((m) => m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error').map((m) => m.params.args.map((a) => a.value ?? a.description).join(' ')).join(' || ').slice(0, 600))
    log(ps('shot.ps1', ['-Out', join(work, 'fail.png')]).stdout.trim(), work)
  }
  await ev('(() => { document.querySelector(".mdn-newfolder-input").value = "新建 folder" })()')
  await enterOn('.mdn-newfolder-input')
  await waitFor('document.querySelector(".mdn-newfolder-input") === null', 10000)
  let created = false // 创建是异步落盘的：最多等 10 秒
  for (let i = 0; i < 50 && !created; i++) { created = existsSync(join(site, '新建 folder')); if (!created) await sleep(200) }
  check('磁盘上出现新建的文件夹', created && statSync(join(site, '新建 folder')).isDirectory())

  // C. 重命名：真实的 FileSystemHandle.move
  check('右键 notes.txt', await rightClickRow('notes.txt'))
  await clickReal('.mdn-menu-item[data-id="rename"]')
  check('出现重命名输入框', await waitFor('!!document.querySelector(".mdn-rename")', 5000))
  await ev('(() => { document.querySelector(".mdn-rename").value = "renamed.txt" })()')
  await enterOn('.mdn-rename')
  await waitFor('document.querySelector(".mdn-rename") === null', 10000)
  await waitFor('!!document.querySelector(".mdn-status-undo")', 10000) // 改名完成后状态行才给撤销
  check('磁盘上文件已改名', existsSync(join(site, 'renamed.txt')) && !existsSync(join(site, 'notes.txt')), (existsSync(join(site, 'renamed.txt')) ? 'renamed.txt 存在; ' : 'renamed.txt 不存在; ') + (existsSync(join(site, 'notes.txt')) ? 'notes.txt 仍存在' : 'notes.txt 已不在'))
  check('状态行给出撤销', !!(await ev('document.querySelector(".mdn-status-undo")')), await ev('document.querySelector(".mdn-tree-status").textContent'))
  await clickReal('.mdn-status-undo')
  await waitFor('!document.querySelector(".mdn-status-undo")', 10000)
  check('撤销后改回原名', existsSync(join(site, 'notes.txt')) && !existsSync(join(site, 'renamed.txt')))

  // D. 删除带内容的文件夹：菜单内确认
  check('右键 toDelete', await rightClickRow('toDelete'))
  await clickReal('.mdn-menu-item[data-id="delete"]')
  check('出现删除确认问答', await waitFor('!!document.querySelector(".mdn-menu-question-confirm")', 5000))
  await clickReal('.mdn-menu-question-confirm')
  await waitFor('!document.querySelector(".mdn-menu")', 10000)
  await sleep(500)
  check('磁盘上文件夹连同内容被删除', !existsSync(join(site, 'toDelete')))

  // E. 编辑保存：真实写盘；LF 文件与 CRLF+BOM 文件
  await clickReal('[data-act=edit]')
  check('进入编辑器（不再需要授权）', await waitFor('!!document.querySelector("textarea.mdn-editor")', 5000))
  await ev('(() => { const ta = document.querySelector("textarea.mdn-editor"); ta.value += "\\n新增一行\\n"; ta.dispatchEvent(new Event("input", { bubbles: true })); ta.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true })) })()')
  await waitFor('!document.querySelector("textarea.mdn-editor")', 10000)
  check('保存后磁盘内容更新（LF）', readFileSync(join(site, 'a.md'), 'utf8').endsWith('\n新增一行\n'), JSON.stringify(readFileSync(join(site, 'a.md'), 'utf8').slice(-12)))
  await clickReal('.mdn-tree .mdn-node.is-file .mdn-label[href$="/crlf.md"]')
  await waitFor('document.title === "crlf.md"', 10000)
  await clickReal('[data-act=edit]')
  await waitFor('!!document.querySelector("textarea.mdn-editor")', 5000)
  await ev('(() => { const ta = document.querySelector("textarea.mdn-editor"); ta.value = ta.value.replace("第一行", "第一行（改）"); ta.dispatchEvent(new Event("input", { bubbles: true })); ta.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true })) })()')
  await waitFor('!document.querySelector("textarea.mdn-editor")', 10000)
  const bytes = readFileSync(join(site, 'crlf.md'))
  const text = bytes.toString('utf8')
  check('保存沿用 BOM 与 CRLF', bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf && text.includes('\r\n') && !/(?<!\r)\n/.test(text) && text.includes('第一行（改）'), JSON.stringify(text))

  // F. 授权跨刷新保留：句柄存进了 IndexedDB，F5 后点编辑不再弹对话框
  await nav(siteUrl + 'a.md')
  await waitFor('!!document.querySelector(".mdn-tree .mdn-node")', 20000)
  await sleep(500)
  await clickReal('[data-act=edit]')
  const ok = await waitFor('!!document.querySelector("textarea.mdn-editor")', 6000)
  check('刷新后无需再次授权即可编辑', ok)
  if (!ok) { const d2 = dialog(8); log('刷新后仍弹出了对话框:', d2.trim().replace(/\r?\n/g, ' | ')) }
} catch (e) {
  fail++
  console.log('FAIL exception:', e.stack || e)
} finally {
  cdp?.close()
  await page.close()
  if (!existsSync(join(work, 'fail.png'))) rmSync(work, { recursive: true, force: true }) // 有失败现场时保留供查看

}
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
