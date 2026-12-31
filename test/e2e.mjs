// 端到端：启动 headless Edge 加载 ext/，用本地 HTTP 站点（text/plain + Chromium 风格目录列表）验证渲染、侧栏、页内切换、搜索、目录页；再做 file:// 验证
import { createServer } from 'node:http'
import { readFileSync, statSync, readdirSync, existsSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { join, resolve, extname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { launch, connect, openWS, sleep } from './cdp.mjs'
import { encodeEditedText, detectIndentUnit, editableText } from '../src/shared/text-edit.js'
import { gbkBytes, utf16Bytes } from '../tests/bytes.mjs'

const root = resolve(import.meta.dirname, '..')
const ext = join(root, 'ext')
const site = join(root, 'test/fixtures/site')
const zzFiles = ['zz-live.md', 'zz-empty.md', 'zz-big.log', 'zz-gbk.md', 'zz-utf16.txt', 'zz-bom.md', 'zz-gbk.log', 'zz-nodata.log', 'zz-pipes.txt', 'zz-rename.md', 'zz-renamed.md', 'zz-renamed-2.md', 'zz-moved.md', 'zz-page.md', 'zz-page-2.md'].map((f) => join(site, f)) // 运行时生成的测试文件：开跑前清掉上次中断留下的，结束时删除
for (const f of zzFiles) rmSync(f, { force: true })
const log = (...a) => console.log('[e2e]', ...a)
let pass = 0, fail = 0
const check = (name, ok, info = '') => { (ok ? pass++ : fail++); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info ? '  ' + info : ''}`) }

// ---------- 测试站点 ----------
const listing = (dirPath) => {
  const rows = readdirSync(dirPath, { withFileTypes: true }).filter((d) => d.name !== 'plain.html').map((d) => {
    const st = statSync(join(dirPath, d.name))
    const isdir = d.isDirectory() ? 1 : 0
    return `addRow(${JSON.stringify(d.name)},${JSON.stringify(d.name)},${isdir},${isdir ? 0 : st.size},"${st.size} B",${Math.floor(st.mtimeMs / 1000)},"x")`
  }).join('\n')
  return `<html><head><meta charset="utf-8"></head><body><h1>Index of</h1><table id="tbody"></table><script>function addRow(name, url, isdir, size, size_string, date_modified, date_modified_string) {}</script><script>\n${rows}\n</script></body></html>`
}
let listingRequests = 0
const failNextListing = new Set() // 列在这里的目录，下一次目录请求回 500（只失败一次）
let held = null // 扣住某个路径的响应（「读取期间切到别的文件」要一个晚到的响应）：{ path, parked: [send] }，等用例放行再发，其余请求照常
const server = createServer((req, res) => {
  let p
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname) } catch { res.writeHead(400); return res.end('bad url: ' + req.url) }
  if (p === '/') log('   request', req.url)
  const abs = join(site, p)
  if (!existsSync(abs)) { res.writeHead(404); return res.end('not found') }
  if (statSync(abs).isDirectory()) {
    if (!p.endsWith('/')) { res.writeHead(301, { Location: p + '/' }); return res.end() }
    listingRequests++
    if (failNextListing.delete(p)) { res.writeHead(500); return res.end('forced listing failure') }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    return res.end(listing(abs))
  }
  const send = () => { res.writeHead(200, { 'Content-Type': extname(abs) === '.html' ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8' }); res.end(readFileSync(abs)) }
  if (held?.path === p) return held.parked.push(send)
  send()
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`

const page = await launch({ loadExtension: ext })
let cdp
try {
  cdp = await connect(page.base)
  const go = async (url) => { await cdp.navigate(url); return cdp.waitFor('!!document.getElementById("mdn")', 15000) }
  // F5：同一条目重新加载（保留标签页的 sessionStorage），等到新文档的正文与目录树都出来
  const reloadPage = async () => {
    await cdp.evaluate('window.__mdnBeforeReload = 1')
    for (let i = cdp.events.length - 1; i >= 0; i--) if (cdp.events[i].method === 'Page.loadEventFired') cdp.events.splice(i, 1)
    await cdp.send('Page.reload')
    const ready = await cdp.waitFor('!window.__mdnBeforeReload && !!document.querySelector(".mdn-doc")?.children.length && document.querySelectorAll(".mdn-tree .mdn-node").length >= 1', 15000)
    await sleep(300)
    return ready
  }
  const open = async (url) => { await go(url); await cdp.waitFor('document.querySelectorAll(".mdn-tree .mdn-node, .mdn-tree .mdn-tree-empty").length >= 1', 15000); await sleep(300) } // 等侧栏初始化
  const text = (sel) => cdp.evaluate(`document.querySelector(${JSON.stringify(sel)})?.textContent || ''`)
  const count = (sel) => cdp.evaluate(`document.querySelectorAll(${JSON.stringify(sel)}).length`)
  const rootHref = () => cdp.evaluate('document.querySelector(".mdn-root-input")?.value')
  const hasFile = (name) => cdp.waitFor(`[...document.querySelectorAll(".mdn-tree .mdn-node.is-file .mdn-label")].some(a => a.textContent === ${JSON.stringify(name)})`, 10000)
  const clickLabel = (sel) => cdp.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true })()`)
  // 页内切换：同一文档、地址栏更新（file:// 不允许 pushState，则只检查内容）、内容更新
  const inPageTo = async (sel, expectPath, expectText) => {
    await cdp.evaluate('window.__mdnProbe = (window.__mdnProbe || 0) + 1')
    const probe = await cdp.evaluate('window.__mdnProbe')
    await clickLabel(sel)
    const cond = expectPath ? `location.pathname === ${JSON.stringify(expectPath)} && ` : ''
    const ok = await cdp.waitFor(`${cond}(document.querySelector(".mdn-doc")?.textContent || "").includes(${JSON.stringify(expectText)})`, 15000)
    return ok && (await cdp.evaluate('window.__mdnProbe')) === probe
  }

  // 1. 渲染 a.md
  log('--- markdown page')
  check('接管并渲染 a.md', await go(`${base}/a.md`))
  await cdp.waitFor('document.querySelectorAll(".mdn-mermaid svg").length > 0 || document.querySelector(".mdn-mermaid-error")', 20000)
  check('标题渲染', (await count('.mdn-doc h1')) === 1 && (await count('.mdn-doc h2')) === 1 && (await count('.mdn-doc h3')) === 1)
  check('FrontMatter 元数据', /测试文档 A/.test(await text('.mdn-meta')) && /e2e/.test(await text('.mdn-meta')), await text('.mdn-meta'))
  check('[[toc]] 替换为目录', (await count('.mdn-toc')) === 1 && !/\[\[toc\]\]/.test(await text('.mdn-doc')))
  check('GitHub 告警转换', (await count('.mdn-alert-tip')) === 1 && /提示/.test(await text('.mdn-alert-title')))
  check('裸 <title> 被转义且后文可见', /principle-<title>/.test(await text('.mdn-doc')) && (await count('.mdn-doc h3')) === 1)
  check('任务列表复选框', (await count('.mdn-doc input.task-list-item-checkbox')) === 2)
  check('表格', (await count('.mdn-doc table')) >= 1 && (await count('.mdn-table-wrap')) >= 1)
  check('代码高亮', (await count('pre.mdn-code code.language-python .hljs-keyword')) > 0)
  check('复制按钮', (await count('pre.mdn-code .mdn-copy')) === 1)
  check('KaTeX 公式', (await count('.mdn-doc .katex')) >= 2, String(await count('.mdn-doc .katex')))
  check('Mermaid 图', (await count('.mdn-mermaid svg')) === 1, String(await count('.mdn-mermaid svg')))
  check('脚注', (await count('.mdn-doc .footnotes')) === 1)
  check('emoji/高亮/插入/上下标', (await count('.mdn-doc mark')) >= 1 && (await count('.mdn-doc ins')) === 1 && (await count('.mdn-doc sub')) === 1 && (await count('.mdn-doc sup')) >= 1 && /😄/.test(await text('.mdn-doc p')))
  check('定义列表/缩写', (await count('.mdn-doc dl')) === 1 && (await count('.mdn-doc abbr[title]')) === 1)
  check('外链新标签打开', await cdp.evaluate(`document.querySelector('.mdn-doc a[href="https://example.com"]').target === '_blank'`))
  check('正文相对链接转绝对地址（指向同目录 b.md）', (await count('.mdn-doc a[href$="/b.md"]')) === 1 && (await cdp.evaluate(`document.querySelector('.mdn-doc a[href$="/b.md"]').getAttribute('href')`)) === `${base}/b.md`)
  check('文档标题来自 FrontMatter', (await cdp.evaluate('document.title')) === '测试文档 A')

  // 2. 侧栏目录树
  log('--- sidebar tree')
  const ok2 = await cdp.waitFor('document.querySelectorAll(".mdn-tree .mdn-node").length >= 4', 10000)
  const treeLabels = await cdp.evaluate('[...document.querySelectorAll(".mdn-tree .mdn-node.is-file > .mdn-row .mdn-label")].map(a => a.textContent)')
  check('目录树列出同级 md/txt，过滤隐藏与无关文件', ok2 && JSON.stringify(treeLabels) === JSON.stringify(['a.md', 'b.md', 'notes.txt']), JSON.stringify(treeLabels))
  check('当前文件高亮', (await text('.mdn-node.is-current .mdn-label')) === 'a.md')
  check('文件夹排在前面', (await cdp.evaluate('document.querySelector(".mdn-tree .mdn-node").dataset.url.endsWith("/sub/")')))
  check('根目录栏显示当前文件所在目录', (await rootHref()) === `${base}/`)
  check('搜索框默认隐藏', await cdp.evaluate('document.querySelector(".mdn-search-row").hidden'))
  const subLabel = '.mdn-tree .mdn-node.is-dir > .mdn-row .mdn-label'
  await clickLabel(subLabel)
  check('单击文件夹 = 展开，不跳转', (await hasFile('c.md')) && (await cdp.evaluate('location.pathname')) === '/a.md')
  await clickLabel(subLabel)
  check('再次单击 = 收起', await cdp.waitFor(`!${'[...document.querySelectorAll(".mdn-tree .mdn-node.is-file .mdn-label")].some(a => a.textContent === "c.md")'}`, 10000))
  // 目录读取失败（服务端这一次回 500）：状态行只报读取失败和错误详情，不归因于文件 URL 权限；收起再展开要重新读取
  const tocLabel = '.mdn-tree .mdn-node.is-dir[data-url$="/toc/"] > .mdn-row .mdn-label'
  failNextListing.add('/toc/')
  await clickLabel(tocLabel)
  const tocFailed = await cdp.waitFor('!!document.querySelector(\'.mdn-node.is-dir[data-url$="/toc/"] .mdn-error\')', 8000)
  check('目录读取失败：行上标 ✕，状态行只报读取失败和错误详情', tocFailed && (await text('.mdn-tree-status')) === '读取目录失败：HTTP 500', await text('.mdn-tree-status'))
  const tocOpen = 'document.querySelector(\'.mdn-node.is-dir[data-url$="/toc/"]\').classList.contains("is-open")'
  await clickLabel(tocLabel)
  await cdp.waitFor(`!${tocOpen}`, 5000)
  await clickLabel(tocLabel)
  check('读取失败后收起再展开：重新读取并列出内容', await hasFile('outline.md'))
  await clickLabel(tocLabel) // 收起，树恢复原状
  await cdp.evaluate('document.querySelector(".mdn-tree .mdn-node.is-dir .mdn-twisty").click()')
  check('三角按钮展开子目录', await hasFile('c.md'))
  check('大纲数量与标题一致', (await count('.mdn-outline a')) === 3, String(await count('.mdn-outline a')))
  await cdp.evaluate('document.querySelector(\'.mdn-tab[data-tab="outline"]\').click()')
  check('大纲面板可切换', await cdp.evaluate('!document.querySelector(\'[data-panel=outline]\').hidden'))
  await cdp.evaluate('document.querySelector(\'.mdn-tab[data-tab="folder"]\').click()')

  // 3. 页内切换：树中文件 / 正文链接 / 前进后退
  log('--- in-page navigation')
  check('点击树中子目录文件：页内切换（同一文档，地址栏更新）', await inPageTo('.mdn-tree .mdn-node.is-file .mdn-label[href$="/sub/c.md"]', '/sub/c.md', '子目录文档 C'))
  check('切换后根目录不变', (await rootHref()) === `${base}/`)
  check('切换后当前文件高亮 c.md', (await text('.mdn-node.is-current .mdn-label')) === 'c.md')
  check('切换后文档标题更新', (await cdp.evaluate('document.title')) === 'c.md')
  await cdp.evaluate('history.back()')
  check('后退回到 a.md', await cdp.waitFor('location.pathname === "/a.md" && (document.querySelector(".mdn-doc")?.textContent || "").includes("标题一")', 15000))
  check('正文里的 md 链接也页内打开', await inPageTo('.mdn-doc a[href$="/b.md"]', '/b.md', '文档 B'))
  await cdp.evaluate('history.forward()')
  await sleep(600)
  check('前进不超出已推入的记录', (await cdp.evaluate('location.pathname')) === '/b.md')
  await cdp.evaluate('history.back()')
  check('后退回到 a.md（含 FrontMatter）', await cdp.waitFor('location.pathname === "/a.md" && (document.querySelector(".mdn-doc")?.textContent || "").includes("标题一")', 15000) && (await cdp.evaluate('document.title')) === '测试文档 A')
  await cdp.evaluate('history.forward()')
  check('前进到 b.md', await cdp.waitFor('location.pathname === "/b.md" && (document.querySelector(".mdn-doc")?.textContent || "").includes("文档 B")', 15000))
  const reqBefore = listingRequests
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/a.md"]')
  await cdp.waitFor('location.pathname === "/a.md" && (document.querySelector(".mdn-doc")?.textContent || "").includes("标题一")', 15000)
  await sleep(800)
  check('切换文件不重新请求目录列表', listingRequests === reqBefore, `${reqBefore} -> ${listingRequests}`)
  await cdp.evaluate('document.querySelector("[data-tool=refresh]").click()')
  await sleep(800)
  check('刷新根目录才重新请求', listingRequests > reqBefore, `${reqBefore} -> ${listingRequests}`)

  // 读取还没返回就页内切到别的文件（#16）：晚到的响应不能盖掉当前文件。测试站点扣住 b.md 的响应，切到 a.md 并画出来之后再放行
  const shownAs = `document.querySelector(".mdn-tb-path").textContent + " / " + (/文档 B/.test(document.querySelector(".mdn-doc").textContent) ? "b.md 正文" : /标题一/.test(document.querySelector(".mdn-doc").textContent) ? "a.md 正文" : "别的")`
  // 在树里点 b.md，等测试站点收到它的请求（读取已在途）才返回；没等到返回 false
  const openSlow = async () => {
    held = { path: '/b.md', parked: [] }
    await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/b.md"]')
    for (const end = Date.now() + 10000; !held.parked.length && Date.now() < end;) await sleep(50)
    return held.parked.length > 0
  }
  const releaseSlow = () => { const h = held; held = null; for (const send of h.parked) send() }
  const onA = 'document.querySelector(".mdn-tb-path").textContent === "a.md" && /标题一/.test(document.querySelector(".mdn-doc").textContent)'
  const onB = 'document.querySelector(".mdn-tb-path").textContent === "b.md" && /文档 B/.test(document.querySelector(".mdn-doc").textContent)'
  const reading = await openSlow()
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/a.md"]')
  const switched = await cdp.waitFor(onA, 10000)
  // 放行后记下 1.5 s 内标题栏与正文经过的每个状态：盖掉的状态只停到下一次自动刷新，短的时候只有几毫秒，标题栏还晚于正文才换，轮询会漏
  await cdp.evaluate(`(() => { window.__mdnStates = []; const snap = () => { const s = ${shownAs}; if (window.__mdnStates.at(-1) !== s) window.__mdnStates.push(s) }; window.__mdnWatch = new MutationObserver(snap); window.__mdnWatch.observe(document.body, { childList: true, subtree: true }); snap() })()`)
  releaseSlow()
  await sleep(1500)
  const states = await cdp.evaluate('(() => { window.__mdnWatch.disconnect(); return window.__mdnStates })()')
  // 对照：停在该文件上不动时，放行后它照常画出来，否则上面的「没被盖掉」可能只是因为 b.md 根本显示不出来
  const readingAlone = await openSlow()
  releaseSlow()
  const shownAlone = await cdp.waitFor(onB, 10000)
  check('读取期间切到别的文件：晚到的响应不盖掉当前文件（标题栏与正文仍是后点的 a.md）', reading && switched && states.length === 1 && states[0] === 'a.md / a.md 正文' && readingAlone && shownAlone, `放行后依次看到：${states.join(' → ')}；对照（停在 b.md 上放行）：${shownAlone ? '显示 b.md' : '没显示 b.md'}；请求扣住=${reading}/${readingAlone}，已切到 a.md=${switched}`)
  // 晚到的响应被丢弃后，openUrl 的后半段（滚动、高亮）也不该跟着做：否则目录树标着 b.md、正文却是 a.md，滚动位置还被清零
  const readingTail = await openSlow()
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/a.md"]')
  const switchedTail = await cdp.waitFor(onA, 10000)
  await cdp.evaluate(`(() => { const main = document.querySelector('.mdn-main'); const cur = () => document.querySelector('.mdn-tree .mdn-node.is-current')?.dataset.url || ''; window.__mdnOff = 0; window.__mdnMinTop = Infinity; main.addEventListener('scroll', () => { window.__mdnMinTop = Math.min(window.__mdnMinTop, main.scrollTop) }); new MutationObserver(() => { if (!cur().endsWith('/a.md')) window.__mdnOff++ }).observe(document.querySelector('.mdn-tree'), { attributes: true, childList: true, subtree: true, attributeFilter: ['class'] }); main.scrollTop = 200 })()`)
  await sleep(200) // 等「滚到 200」自己的 scroll 事件发完再开始记
  await cdp.evaluate('window.__mdnMinTop = document.querySelector(".mdn-main").scrollTop')
  const top0 = await cdp.evaluate('document.querySelector(".mdn-main").scrollTop')
  releaseSlow()
  await sleep(1500)
  const tail = await cdp.evaluate('({ off: window.__mdnOff, minTop: window.__mdnMinTop, cur: document.querySelector(".mdn-tree .mdn-node.is-current")?.dataset.url || "", top: document.querySelector(".mdn-main").scrollTop })')
  check('读取期间切到别的文件：晚到的响应丢弃后，目录树仍标着 a.md，滚动位置不变', readingTail && switchedTail && top0 > 0 && tail.off === 0 && tail.top === top0 && tail.minTop === top0, `滚动前=${top0}，放行后高亮离开 a.md 的次数=${tail.off}，当前高亮=${tail.cur.split('/').pop()}，位置=${tail.top}，最低=${tail.minTop}`)

  // 回到 a.md：后面的用例从这个文件开始
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/a.md"]')
  await cdp.waitFor(onA, 10000)

  // 4. 搜索按键（开关，仿 pi-web）+ 搜索
  log('--- search key')
  await clickLabel('[data-tool=search]')
  check('点击搜索键：显示搜索框并聚焦', await cdp.evaluate('!document.querySelector(".mdn-search-row").hidden && document.activeElement === document.querySelector(".mdn-search")'))
  await clickLabel('[data-tool=search]')
  check('再点搜索键：关闭搜索框', await cdp.evaluate('document.querySelector(".mdn-search-row").hidden && !document.querySelector(\'[data-panel=folder]\').hidden'))
  await cdp.evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }))')
  check('/ 键打开搜索框', await cdp.evaluate('!document.querySelector(".mdn-search-row").hidden && document.activeElement === document.querySelector(".mdn-search")'), `hidden=${await cdp.evaluate('document.querySelector(".mdn-search-row").hidden')} active=${await cdp.evaluate('document.activeElement?.className')}`)
  await cdp.evaluate('(() => { const i = document.querySelector(".mdn-search"); i.value = "needle-word-123"; i.dispatchEvent(new Event("input")) })()')
  const ok4 = await cdp.waitFor('document.querySelectorAll(".mdn-result").length >= 1', 15000)
  const res = await cdp.evaluate('[...document.querySelectorAll(".mdn-result")].map(a => a.getAttribute("href"))')
  check('全文搜索命中 b.md（含子目录扫描）', ok4 && res.length === 1 && res[0].endsWith('/b.md#mdn-q=needle-word-123'), JSON.stringify(res))
  check('搜索摘要写明文件数与匹配数', (await text('.mdn-results-count')) === '1 个文件，共 2 处匹配', JSON.stringify(await text('.mdn-results-count')))
  check('搜索结果摘要高亮', (await count('.mdn-result-snip mark')) >= 1)
  check('有内容时显示 × 清空键', await cdp.evaluate('!document.querySelector(".mdn-search-clear").hidden'))
  await cdp.evaluate('window.__mdnProbe = 7; document.querySelector(".mdn-result").click()')
  check('点击结果页内打开并高亮关键词', await cdp.waitFor('location.pathname === "/b.md" && document.querySelectorAll(".mdn-doc mark").length >= 2', 15000) && (await cdp.evaluate('window.__mdnProbe')) === 7)
  check('Esc 清空并关闭搜索框，回到目录树', await cdp.evaluate('(() => { const i = document.querySelector(".mdn-search"); i.focus(); i.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return document.querySelector(".mdn-search-row").hidden && i.value === "" && !document.querySelector("[data-panel=folder]").hidden })()'))
  // 文件内容变了：点刷新按键之后，搜索读到磁盘上的新内容
  const bPath = join(site, 'b.md'), bOrig = readFileSync(bPath)
  const searchFor = async (q) => {
    await clickLabel('[data-tool=search]')
    await cdp.evaluate(`(() => { const i = document.querySelector(".mdn-search"); i.value = ${JSON.stringify(q)}; i.dispatchEvent(new Event("input")) })()`)
    return cdp.waitFor('/个文件，共/.test(document.querySelector(".mdn-results-count")?.textContent || "")', 15000)
  }
  try {
    writeFileSync(bPath, bOrig.toString('utf8').replaceAll('needle-word-123', 'needle-word-gone'))
    await clickLabel('[data-tool=refresh]'); await sleep(800)
    await searchFor('needle-word-123')
    check('文件内容变化后点刷新：搜索不再命中旧内容', /0 个文件/.test(await text('.mdn-results-count')), await text('.mdn-results-count'))
  } finally {
    writeFileSync(bPath, bOrig)
    await cdp.evaluate('(() => { const i = document.querySelector(".mdn-search"); i.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })) })()')
    await clickLabel('[data-tool=refresh]')
  }

  // 5. 根目录规则：整页打开 = 文件所在目录；页内切换不换根（根外文件除外）；自选根目录
  log('--- choose root')
  await open(`${base}/a.md`)
  await cdp.evaluate(`(() => { const i = document.querySelector(".mdn-root-input"); i.focus(); i.value = ${JSON.stringify(`${base}/sub`)}; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })()`)
  check('地址栏输入路径回车：切换根', (await cdp.waitFor(`document.querySelector(".mdn-root-input").value === ${JSON.stringify(`${base}/sub/`)}`, 10000)) && (await hasFile('c.md')))
  await cdp.evaluate(`(() => { const i = document.querySelector(".mdn-root-input"); i.focus(); i.value = "Z:/no/such/dir"; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })()`)
  check('无效路径给出提示', await cdp.waitFor('!document.querySelector(".mdn-tree-status").hidden', 8000), await text('.mdn-tree-status'))
  await cdp.evaluate(`(() => { const i = document.querySelector(".mdn-root-input"); i.focus(); i.value = "garbage///"; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })()`)
  check('Esc 还原地址栏', (await rootHref()) === `${base}/sub/`)
  check('已去除固定按键', await cdp.evaluate('!document.querySelector("[data-tool=pin]")'))
  check('http 根目录下新建文件夹键禁用', await cdp.evaluate('document.querySelector("[data-tool=newfolder]").disabled'))
  await cdp.evaluate('window.__mdnProbe = 5')
  await clickLabel('.mdn-doc a[href$="/b.md"]')
  check('页内打开根外文件 → 根重置为其所在目录（同一文档）', await cdp.waitFor(`(document.querySelector(".mdn-doc")?.textContent || "").includes("文档 B") && document.querySelector(".mdn-root-input").value === ${JSON.stringify(`${base}/`)}`, 15000) && (await cdp.evaluate('window.__mdnProbe')) === 5)
  await open(`${base}/sub/c.md`) // 整页打开：标签页记忆的根（base/）虽包含该文件，仍按所在目录
  check('整页打开子目录文件：根为其所在目录', (await rootHref()) === `${base}/sub/`, await rootHref())
  await open(`${base}/a.md`)
  check('整页打开根外文件：根为其所在目录', (await rootHref()) === `${base}/`)
  await clickLabel('.mdn-node.is-dir[data-url$="/sub/"] .mdn-setroot')
  check('把子目录设为根', (await cdp.waitFor(`document.querySelector(".mdn-root-input").value === ${JSON.stringify(`${base}/sub/`)}`, 10000)) && (await cdp.evaluate('document.querySelector("[data-tool=up]").disabled')) === false)
  await cdp.evaluate('document.querySelector("[data-tool=up]").click()')
  check('↑ 上级回到上一级', (await cdp.waitFor(`document.querySelector(".mdn-root-input").value === ${JSON.stringify(`${base}/`)}`, 10000)))

  // 6. 目录索引页：双击打开、点文件页内切换、后退恢复
  log('--- folder page')
  await open(`${base}/a.md`)
  await cdp.evaluate('document.querySelector(".mdn-tree .mdn-node.is-dir .mdn-twisty").click()')
  await hasFile('c.md')
  await cdp.evaluate('window.__mdnProbe = 3')
  await cdp.evaluate('document.querySelector(".mdn-tree .mdn-node.is-dir > .mdn-row .mdn-label").dispatchEvent(new MouseEvent("click", {bubbles: true, cancelable: true, detail: 2}))')
  check('双击文件夹页内打开目录索引页', await cdp.waitFor('location.pathname === "/sub/" && !!document.querySelector(".mdn-folder")', 15000) && (await cdp.evaluate('window.__mdnProbe')) === 3)
  const folderRows = await cdp.evaluate('[...document.querySelectorAll(".mdn-folder a")].map(a => a.textContent)')
  check('索引页含上级与 md 文件', JSON.stringify(folderRows) === JSON.stringify(['../', 'c.md']), JSON.stringify(folderRows))
  check('索引页保持原根目录', (await rootHref()) === `${base}/`)
  await clickLabel('.mdn-folder a.mdn-fname[href$="/c.md"]')
  check('索引页点文件页内打开', await cdp.waitFor('location.pathname === "/sub/c.md" && (document.querySelector(".mdn-doc")?.textContent || "").includes("子目录文档 C")', 15000) && (await cdp.evaluate('window.__mdnProbe')) === 3)
  await cdp.evaluate('history.back()')
  check('后退恢复目录索引页', await cdp.waitFor('location.pathname === "/sub/" && !!document.querySelector(".mdn-folder")', 15000))
  await cdp.navigate(`${base}/sub/`)
  check('直接打开目录 URL：渲染索引页，根为该目录，标题栏路径为目录名', (await cdp.waitFor('!!document.querySelector(".mdn-folder")', 15000)) && (await rootHref()) === `${base}/sub/` && (await text('.mdn-tb-path')) === 'sub' && /目录 · 1/.test(await text('.mdn-tb-meta')), `folder=${await count('.mdn-folder')} root=${await rootHref()} path=${await text('.mdn-tb-path')} meta=${await text('.mdn-tb-meta')}`)

  // 7. 标题栏（仿 pi-web）与设置
  log('--- titlebar / settings')
  await open(`${base}/a.md`)
  check('标题栏：相对根目录的路径 + 元信息', (await text('.mdn-tb-path')) === 'a.md' && /^markdown · \d+ 行 · \d+(\.\d+)? (B|kB)$/.test(await text('.mdn-tb-meta')), `${await text('.mdn-tb-path')} | ${await text('.mdn-tb-meta')}`)
  check('标题栏路径悬停为完整路径', (await cdp.evaluate('document.querySelector(".mdn-tb-path").title')) === `${base}/a.md`)
  check('模式开关默认「渲染」，自动刷新点亮', await cdp.evaluate('document.querySelector(\'.mdn-mode[data-mode="render"]\').classList.contains("is-on") && document.querySelector(".mdn-live").title.includes("开启")'))
  await cdp.evaluate('document.querySelector(\'.mdn-mode[data-mode="source"]\').click()')
  check('标题栏「源码」切换', await cdp.waitFor('!!document.querySelector(".mdn-raw") && document.querySelector(\'.mdn-mode[data-mode="source"]\').classList.contains("is-on")', 10000))
  await cdp.evaluate('document.querySelector(\'.mdn-mode[data-mode="render"]\').click()')
  check('切回「渲染」', await cdp.waitFor('!document.querySelector(".mdn-raw") && document.querySelector(".mdn-doc h1") && document.querySelector(\'.mdn-mode[data-mode="render"]\').classList.contains("is-on")', 10000))
  await cdp.evaluate('document.querySelector(\'[data-act="wrap"]\').click()')
  check('标题栏代码换行开关', await cdp.waitFor('document.getElementById("mdn").classList.contains("mdn-wrap-code") && document.querySelector(\'[data-act="wrap"]\').classList.contains("is-on")', 10000))
  await cdp.evaluate('document.querySelector(\'[data-act="wrap"]\').click()')
  await cdp.waitFor('!document.getElementById("mdn").classList.contains("mdn-wrap-code")', 10000)
  await cdp.evaluate('document.querySelector(\'[data-act="outline"]\').click()')
  check('标题栏大纲键切到大纲面板', await cdp.evaluate('!document.querySelector(\'[data-panel=outline]\').hidden'))
  await cdp.evaluate('document.querySelector(\'.mdn-tab[data-tab="folder"]\').click()')
  const theme0 = await cdp.evaluate('document.documentElement.dataset.theme')
  await cdp.evaluate('document.querySelector(\'[data-act="theme"]\').click()')
  check('主题切换', await cdp.waitFor(`document.documentElement.dataset.theme !== ${JSON.stringify(theme0)}`, 10000))
  await cdp.evaluate('document.querySelector(\'[data-act="sidebar"]\').click()')
  check('隐藏侧栏（标题栏仍可见）', await cdp.waitFor('document.getElementById("mdn").classList.contains("mdn-no-side") && !!document.querySelector(".mdn-titlebar")', 10000))
  await cdp.evaluate('document.querySelector(\'[data-act="sidebar"]\').click()')
  await cdp.waitFor('!document.getElementById("mdn").classList.contains("mdn-no-side")', 10000)
  check('右下角悬浮按钮条已取消', (await count('.mdn-bar')) === 0)

  // 8. 眼睛显示全部文件 + 非 Markdown 文件的页内预览（同 pi-web）
  log('--- all files / previews')
  await open(`${base}/a.md`)
  check('默认目录树只列 Markdown/txt', !(await cdp.evaluate('[...document.querySelectorAll(".mdn-tree .mdn-label")].some(a => /\.(py|html|png|pdf|bin|dat)$/.test(a.textContent))')))
  await clickLabel('[data-tool=allfiles]')
  check('眼睛：目录树显示非 Markdown 文件', (await hasFile('code.py')) && (await hasFile('data.bin')) && (await count('[data-tool=allfiles].is-on')) === 1)
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/code.py"]')
  check('点击 .py：页内源码视图（高亮）', await cdp.waitFor('location.pathname === "/code.py" && !!document.querySelector(".mdn-src code .hljs-keyword")', 15000) && (await text('.mdn-tb-path')) === 'code.py' && /^python · \d+ 行/.test(await text('.mdn-tb-meta')), `${await text('.mdn-tb-path')} | ${await text('.mdn-tb-meta')}`)
  check('源码视图无模式开关', await cdp.evaluate('document.querySelector(".mdn-modes").hidden'))
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/preview.html"]')
  check('点击 .html：默认源码视图，带「预览|源码」开关', await cdp.waitFor('location.pathname === "/preview.html" && !!document.querySelector(".mdn-src")', 15000) && (await count('.mdn-mode')) === 2)
  await cdp.evaluate('document.querySelector(\'.mdn-mode[data-mode="preview"]\').click()')
  check('切到「预览」：沙箱 iframe', await cdp.waitFor('!!document.querySelector("iframe.mdn-frame[src$=\\"/preview.html\\"]")', 10000) && (await cdp.evaluate('document.querySelector("iframe.mdn-frame").getAttribute("sandbox")')) === 'allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads')
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/pic.png"]')
  check('点击图片：页内显示 <img>，元信息带尺寸', await cdp.waitFor('location.pathname === "/pic.png" && document.querySelector(".mdn-media img")?.naturalWidth === 1', 15000) && /png · 1 × 1/.test(await text('.mdn-tb-meta')), await text('.mdn-tb-meta'))
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/doc.pdf"]')
  check('点击 PDF：浏览器阅读器 iframe（不加沙箱）', await cdp.waitFor('location.pathname === "/doc.pdf" && !!document.querySelector("iframe.mdn-frame[src$=\\"/doc.pdf\\"]")', 15000) && (await cdp.evaluate('document.querySelector("iframe.mdn-frame").hasAttribute("sandbox")')) === false)
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/data.bin"]')
  check('点击二进制：提示无法预览 + 打开链接', await cdp.waitFor('location.pathname === "/data.bin" && /二进制文件/.test(document.querySelector(".mdn-notice")?.textContent || "")', 15000) && (await cdp.evaluate('document.querySelector(".mdn-notice-link").getAttribute("href")')) === `${base}/data.bin`)
  await clickLabel('[data-tool=allfiles]')
  check('再点眼睛：非 Markdown 文件隐藏', await cdp.waitFor('[...document.querySelectorAll(".mdn-tree .mdn-label")].every(a => !/\.(py|html|png|pdf|bin|dat)$/.test(a.textContent))', 10000))

  // 其他页面类型
  log('--- other pages')
  await cdp.navigate(`${base}/plain.html`)
  await sleep(800)
  check('普通 HTML 页不接管', !(await cdp.evaluate('!!document.getElementById("mdn")')) && (await text('h1')) === 'Plain HTML page')
  check('.txt 当 Markdown 渲染', (await go(`${base}/notes.txt`)) && await cdp.waitFor('/粗体/.test(document.querySelector(".mdn-doc strong")?.textContent || "")', 10000))
  // 含几千行竖线的文本（没有分隔行，不成表格）：整页打开到正文出来的用时不能随行数平方增长（#30）。
  // 修复前 8000 行要卡半分钟以上，同样行数把竖线换成逗号只要 0.3 秒；上限 10 秒，给满载的机器留余量
  const pipeRows = 8000, pipeLimit = 10000
  writeFileSync(join(site, 'zz-pipes.txt'), `# 竖线文本\n\n${Array.from({ length: pipeRows }, (_, i) => `列${i} | 值${i} | 备注${i}`).join('\n')}\n`)
  try {
    const tPipe = Date.now()
    await cdp.navigate(`${base}/zz-pipes.txt`)
    // 先等正文真的出来再看用时：修复前这里卡半分钟，不等完，后面的用例会跟着失败
    const pipeShown = await cdp.waitFor(`(document.querySelector(".mdn-doc")?.textContent || "").includes("备注${pipeRows - 1}")`, 180000)
    const pipeMs = Date.now() - tPipe
    check(`含 ${pipeRows} 行竖线的 txt：整页打开后正文在 ${pipeLimit / 1000} 秒内出来`, pipeShown && pipeMs < pipeLimit, pipeShown ? `${pipeMs} ms` : '180 秒内正文没出来')
    check('竖线文本逐行显示在正文里', (await cdp.evaluate(`(document.querySelector(".mdn-doc")?.textContent.match(/备注\\d+/g) || []).length`)) === pipeRows && (await text('.mdn-tb-path')) === 'zz-pipes.txt' && (await text('.mdn-tb-meta')).startsWith('text · 8003 行 · '), `${await text('.mdn-tb-path')} | ${await text('.mdn-tb-meta')}`)
  } finally { rmSync(join(site, 'zz-pipes.txt'), { force: true }) }

  // 9. file://（目录用隐藏 iframe 读取；页内切换用 hash 路由）
  log('--- file://')
  const siteUrl = pathToFileURL(site).href + '/'
  await open(siteUrl + 'a.md')
  await sleep(1500)
  const treeState = await text('.mdn-tree')
  check('file:// md 渲染', (await count('.mdn-doc h3')) === 1)
  check('file:// 目录树读取', /a\.md/.test(treeState) && /b\.md/.test(treeState), treeState.replace(/\s+/g, ' ').slice(0, 80))
  check('file:// 根目录栏显示 Windows 路径', /^[a-zA-Z]:\\/.test(await rootHref()), await rootHref())
  check('file:// 树中文件链接带 href', await cdp.evaluate('[...document.querySelectorAll(".mdn-tree .mdn-node.is-file .mdn-label")].every(a => (a.getAttribute("href") || "").startsWith(' + JSON.stringify(siteUrl) + '))'))
  check('file:// 标题栏路径为文件名', (await text('.mdn-tb-path')) === 'a.md' && /^[a-zA-Z]:\\/.test(await cdp.evaluate('document.querySelector(".mdn-tb-path").title')), await cdp.evaluate('document.querySelector(".mdn-tb-path").title'))
  const sitePath = decodeURIComponent(new URL(siteUrl).pathname)
  check('file:// 页内切换：路径不变，hash 路由记录当前文件', await inPageTo('.mdn-tree .mdn-node.is-file .mdn-label[href$="/b.md"]', null, '文档 B') && (await cdp.evaluate('document.title')) === 'b.md' && (await cdp.evaluate('location.pathname')) === sitePath + 'a.md' && (await cdp.evaluate('location.hash')) === '#mdn=' + siteUrl + 'b.md' && (await text('.mdn-tb-path')) === 'b.md', `${await cdp.evaluate('location.pathname')}${await cdp.evaluate('location.hash')}`)
  check('file:// 切换后当前文件高亮更新', await cdp.waitFor('document.querySelector(".mdn-node.is-current .mdn-label")?.textContent === "b.md"', 10000))
  check('file:// 再点 a.md 页内切回', await inPageTo('.mdn-tree .mdn-node.is-file .mdn-label[href$="/a.md"]', null, '标题一') && (await cdp.evaluate('document.title')) === '测试文档 A')
  await cdp.evaluate('history.back()')
  check('file:// 后退回到 b.md（hash 历史）', await cdp.waitFor('(document.querySelector(".mdn-doc")?.textContent || "").includes("文档 B") && document.title === "b.md"', 10000))
  await cdp.evaluate('history.forward()')
  check('file:// 前进回到 a.md', await cdp.waitFor('(document.querySelector(".mdn-doc")?.textContent || "").includes("标题一") && document.title === "测试文档 A"', 10000))
  await cdp.evaluate('document.querySelector(".mdn-outline a")?.click()')
  check('file:// 大纲锁点：hash 路由保留并附带标题 id', await cdp.waitFor('location.hash.startsWith(' + JSON.stringify('#mdn=' + siteUrl + 'a.md#') + ') && !!document.querySelector(".mdn-outline a.is-active")', 10000), await cdp.evaluate('location.hash'))
  // 后台 Service Worker 停过之后第一次展开目录（当前文件不是 Markdown 时它 30 秒没有消息就自行停止）：目录页要等后台冷启动后才转交回来，
  // 冷启动偶发慢于预算。概率事件这里做成确定的：停掉后台，并让它的下一次启动停在调试器里，过了预算再放行
  const swTargets = async () => (await (await fetch(`${page.base}/json/list`)).json()).filter((t) => t.type === 'service_worker' && t.url.endsWith('/dist/background.js'))
  const browser = await openWS((await (await fetch(`${page.base}/json/version`)).json()).webSocketDebuggerUrl) // 浏览器级会话：页面会话看不到扩展的后台
  const swAttached = (waiting) => browser.events.filter((m) => m.method === 'Target.attachedToTarget' && m.params.targetInfo.type === 'service_worker' && m.params.targetInfo.url.endsWith('/dist/background.js') && m.params.waitingForDebugger === waiting)
  let heldListed = false, heldStart = null, heldInfo = ''
  try {
    await browser.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
    // 正在运行的后台不是被停住的那次启动：先放开它，停掉后台后新起的那个才会等调试器
    for (const m of swAttached(false)) await browser.send('Target.detachFromTarget', { sessionId: m.params.sessionId })
    await cdp.send('ServiceWorker.enable')
    let version // ServiceWorker.enable 的版本事件不一定在返回前就到
    for (let i = 0; i < 40 && !version; i++) { version = cdp.events.filter((m) => m.method === 'ServiceWorker.workerVersionUpdated').flatMap((m) => m.params.versions).find((v) => v.scriptURL.endsWith('/dist/background.js')); if (!version) await sleep(100) }
    if (!version) throw new Error('MD Nav service worker version not reported')
    await cdp.send('ServiceWorker.stopWorker', { versionId: version.versionId })
    for (let i = 0; i < 50 && (await swTargets()).length; i++) await sleep(100)
    const stopped = (await swTargets()).length === 0
    await cdp.evaluate('document.querySelector(\'.mdn-tree .mdn-node.is-dir[data-url$="/toc/"] .mdn-twisty\').click()')
    await sleep(1500) // 帧 load 之后 800ms 的预算早已过去
    heldStart = swAttached(true)[0] || null
    if (heldStart) await browser.send('Runtime.runIfWaitingForDebugger', {}, heldStart.params.sessionId)
    heldListed = await hasFile('outline.md')
    heldInfo = `worker ${stopped ? 'stopped' : 'STILL RUNNING'} before the click, its start ${heldStart ? 'held until 1500 ms' : 'NOT held'}; status "${await text('.mdn-tree-status')}"`
  } catch (e) {
    heldInfo = 'EXCEPTION ' + (e.message || e)
  } finally {
    for (const m of swAttached(true)) await browser.send('Runtime.runIfWaitingForDebugger', {}, m.params.sessionId).catch(() => {}) // 中途出错时也不能把后台一直停住
    await browser.send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }).catch(() => {})
    browser.ws.close()
  }
  check('后台停过且冷启动慢于 800ms 预算：展开目录仍列出来', heldListed && !!heldStart, heldInfo)
  await cdp.evaluate('document.querySelector(\'.mdn-tree .mdn-node.is-dir[data-url$="/toc/"] .mdn-twisty\').click()') // 收起，树恢复原状
  await cdp.evaluate('document.querySelector(".mdn-tree .mdn-node.is-dir .mdn-twisty").click()')
  await hasFile('c.md')
  await cdp.evaluate('window.__mdnProbe = 9; document.querySelector(".mdn-tree .mdn-node.is-dir > .mdn-row .mdn-label").dispatchEvent(new MouseEvent("click", {bubbles: true, cancelable: true, detail: 2}))')
  check('file:// 双击文件夹页内打开目录页', await cdp.waitFor('!!document.querySelector(".mdn-folder")', 15000) && (await cdp.evaluate('window.__mdnProbe')) === 9 && (await cdp.evaluate('document.title')) === 'sub')
  await clickLabel('.mdn-folder a.mdn-fname[href$="/c.md"]')
  check('file:// 目录页点文件页内打开', await cdp.waitFor('(document.querySelector(".mdn-doc")?.textContent || "").includes("子目录文档 C")', 15000))
  const winRoot = decodeURIComponent(new URL(siteUrl).pathname).replace(/^\//, '').replace(/\//g, '\\')
  check('file:// 目录页保持 file 根', (await rootHref()) === winRoot, await rootHref())
  await cdp.navigate('about:blank')
  await go(siteUrl + 'a.md#mdn=' + siteUrl + 'sub/c.md')
  await cdp.waitFor('!!document.querySelector(".mdn-tree .mdn-node")', 15000)
  await cdp.waitFor('document.title === "c.md"', 15000) // 目录树先于正文出来，机器负载高时标题会晚几毫秒才写入：等到它再断言，等不到仍失败
  check('file:// 打开带 hash 路由的地址：还原当前文件，根为地址栏文件所在目录', (await cdp.evaluate('document.title')) === 'c.md' && (await text('.mdn-tb-path')) === 'sub/c.md' && (await rootHref()) === winRoot, `${await cdp.evaluate('document.title')} | ${await text('.mdn-tb-path')} | ${await rootHref()}`)
  // 根目录规则：整页打开（含 F5）后，根 = 地址栏文件所在目录，也就是打开文件时设置的那个。页内切到子目录文件、会话中改过根目录都不改变它
  const fixturesRoot = winRoot.slice(0, -'site\\'.length)
  const state = async () => `${await cdp.evaluate('document.title')} | ${await text('.mdn-tb-path')} | ${await rootHref()}`
  const expandDir = async (name) => { // 目录行出来后再展开（改根后树要重新读取）；已展开的不动
    const row = `.mdn-tree .mdn-node.is-dir[data-url$="/${name}/"]`
    await cdp.waitFor(`!!document.querySelector('${row}')`, 10000)
    if (!(await cdp.evaluate(`document.querySelector('${row}').classList.contains('is-open')`))) await cdp.evaluate(`document.querySelector('${row} .mdn-twisty').click()`)
  }
  const openInPage = async (dir, file, text) => {
    await expandDir(dir)
    const shown = await hasFile(file)
    await clickLabel(`.mdn-tree .mdn-node.is-file .mdn-label[href$="/${dir}/${file}"]`)
    return shown && cdp.waitFor(`(document.querySelector(".mdn-doc")?.textContent || "").includes(${JSON.stringify(text)})`, 15000)
  }
  const rootIs = (value) => cdp.waitFor(`document.querySelector(".mdn-root-input").value === ${JSON.stringify(value)}`, 10000)
  await open(siteUrl + 'a.md')
  const openedC = await openInPage('sub', 'c.md', '子目录文档 C')
  await reloadPage()
  check('F5：根目录输入框回到打开文件时设置的根，当前文件与展开状态还原', openedC && (await cdp.evaluate('document.title')) === 'c.md' && (await text('.mdn-tb-path')) === 'sub/c.md' && (await rootHref()) === winRoot && (await text('.mdn-node.is-current .mdn-label')) === 'c.md' && (await count('.mdn-node.is-dir.is-open[data-url$="/sub/"]')) === 1, await state())
  const upTo = async (value) => { await clickLabel('[data-tool="up"]'); return rootIs(value) }
  check('会话中把根改到上级后 F5：根仍是地址栏文件所在目录', (await upTo(fixturesRoot)) && (await reloadPage()) && (await text('.mdn-tb-path')) === 'sub/c.md' && (await rootHref()) === winRoot, await state())
  const wentUp = await upTo(fixturesRoot)
  const openedOutside = await openInPage('outside', 'other.md', 'A file outside')
  await reloadPage()
  check('F5 时当前文件不在地址栏文件的目录下：根取当前文件所在目录', wentUp && openedOutside && (await text('.mdn-tb-path')) === 'other.md' && (await rootHref()) === fixturesRoot + 'outside\\', await state())

  // 树的条目菜单：F5 后目录树从标签页记忆还原，没有重新读取目录；⋯ 与右键仍要能打开菜单，页内切到同目录的另一个文件后也一样
  const entryMenu = async (name, how) => { // how：'more' = 行上的 ⋯，'context' = 右键；返回菜单项 id，没打开返回 '(no menu)'
    const row = `[...document.querySelectorAll('.mdn-tree .mdn-node')].find(n => n.querySelector('.mdn-label')?.textContent === ${JSON.stringify(name)})`
    await cdp.evaluate(how === 'more' ? `${row}.querySelector('.mdn-more').click()` : `${row}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 60 }))`)
    const opened = await cdp.waitFor('!!document.querySelector(".mdn-menu")', 3000)
    const ids = await cdp.evaluate('[...document.querySelectorAll(".mdn-menu .mdn-menu-item")].map(b => b.dataset.id)')
    await cdp.evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))')
    await cdp.waitFor('!document.querySelector(".mdn-menu")', 5000)
    return opened ? ids.join() : '(no menu)'
  }
  await open(siteUrl + 'a.md')
  await reloadPage()
  const menuAfterF5 = { more: await entryMenu('b.md', 'more'), context: await entryMenu('sub', 'context') }
  check('F5 后 ⋯ 与右键仍能打开条目菜单', menuAfterF5.more === 'copy,rename,delete' && menuAfterF5.context === 'copy,rename,newfolder,delete', `⋯ b.md → ${menuAfterF5.more}；右键 sub → ${menuAfterF5.context}`)
  const toSibling = await inPageTo('.mdn-tree .mdn-node.is-file .mdn-label[href$="/b.md"]', null, '文档 B')
  const menuAfterSwitch = { more: await entryMenu('a.md', 'more'), context: await entryMenu('sub', 'context') }
  check('页内切到同目录的另一个文件后，⋯ 与右键仍能打开条目菜单', toSibling && menuAfterSwitch.more === 'copy,rename,delete' && menuAfterSwitch.context === 'copy,rename,newfolder,delete', `⋯ a.md → ${menuAfterSwitch.more}；右键 sub → ${menuAfterSwitch.context}`)
  // 地址带标题（大纲点击后地址栏写出的形式）：整页打开与 F5 都停在所指的标题，不回到顶部
  const headingGap = () => cdp.evaluate(`(() => { const h = document.querySelector('.mdn-doc [id="三"]'); return h ? h.getBoundingClientRect().top - document.querySelector('.mdn-main').getBoundingClientRect().top : null })()`)
  const settleAt = async () => { await cdp.waitFor('!!document.querySelector(".mdn-node.is-current")', 15000); await sleep(300) }
  await cdp.navigate('about:blank') // 同一路径只改 # 不重新加载页面：先离开，才是整页打开
  await go(siteUrl + 'a.md#mdn=' + siteUrl + 'toc/outline.md#' + encodeURIComponent('三'))
  await settleAt()
  const gapOpen = await headingGap()
  check('打开带标题的地址：停在所指的标题，不回到顶部', gapOpen !== null && Math.abs(gapOpen) < 16, `offset=${gapOpen}`)
  await reloadPage()
  await settleAt()
  const gapReload = await headingGap()
  check('带标题的地址 F5 后：仍停在所指的标题', gapReload !== null && Math.abs(gapReload) < 16, `offset=${gapReload}`)

  // 9b. 大纲：点击条目高亮随之切换（末尾的标题滚不到顶边也选中）；滚动正文时高亮跟随
  log('--- outline')
  await open(siteUrl + 'toc/outline.md')
  await cdp.waitFor('document.querySelectorAll(".mdn-outline a").length === 4', 10000)
  await cdp.evaluate('document.querySelector(\'.mdn-tab[data-tab="outline"]\').click()')
  const tocA = (text) => `[...document.querySelectorAll('.mdn-outline a')].find(a => a.textContent === ${JSON.stringify(text)})`
  const tocH = (text) => `[...document.querySelectorAll('.mdn-doc h1,.mdn-doc h2,.mdn-doc h3,.mdn-doc h4')].find(h => h.textContent.replace(/^#/, '').trim() === ${JSON.stringify(text)})`
  const activeToc = () => cdp.evaluate('document.querySelector(".mdn-outline a.is-active")?.textContent || ""')
  const mainTop = 'document.querySelector(".mdn-main").getBoundingClientRect().top'
  const headingOffset = (text) => cdp.evaluate(`${tocH(text)}.getBoundingClientRect().top - ${mainTop}`) // 标题顶边距正文区顶边的像素
  const putHeading = (text, offset) => cdp.evaluate(`(() => { const m = document.querySelector('.mdn-main'); m.scrollTop += ${tocH(text)}.getBoundingClientRect().top - ${mainTop} - ${offset} })()`)
  // 滚动高亮有 100ms 节流，机器负载高时固定等待不够：轮询到预期的高亮为止
  const activeBecomes = (name) => cdp.waitFor(`document.querySelector('.mdn-outline a.is-active')?.textContent === ${JSON.stringify(name)}`, 3000)
  // 点击后的第一次滚动处理仍按点击时锁定的标题：等点击引起的滚动停下来、节流的处理跑完，之后的滚动才按位置算
  const settleScroll = async () => {
    let last = -1
    for (let i = 0; i < 40; i++) { const y = await cdp.evaluate('document.querySelector(".mdn-main").scrollTop'); if (y === last) break; last = y; await sleep(100) }
    await sleep(350)
  }
  check('大纲：打开时高亮第一个标题', (await activeToc()) === '一', await activeToc())
  await cdp.evaluate(`${tocA('二')}.click()`)
  check('点击条目：高亮切到该条目，标题滚到正文区顶边', (await activeBecomes('二')) && Math.abs(await headingOffset('二')) < 1, `${await activeToc()} offset=${await headingOffset('二')}`)
  await settleScroll()
  await putHeading('三', 2)
  check('滚动正文：滚到顶边的标题成为当前节', await activeBecomes('三'), await activeToc())
  await putHeading('三', 40)
  check('往回滚：上一节成为当前节', await activeBecomes('二'), await activeToc())
  await cdp.evaluate('document.querySelector(".mdn-main").scrollTop = 0')
  check('滚到顶部：高亮第一节', await activeBecomes('一'), await activeToc())
  await cdp.evaluate(`${tocA('四')}.click()`)
  check('点击末尾的标题（滚不到顶边）：仍高亮该条目', (await activeBecomes('四')) && (await cdp.evaluate('(() => { const m = document.querySelector(".mdn-main"); return m.scrollTop + m.clientHeight >= m.scrollHeight - 1 })()')) && (await headingOffset('四')) > 16, `${await activeToc()} offset=${await headingOffset('四')}`)
  await settleScroll()
  await cdp.evaluate('document.querySelector(".mdn-main").scrollTop -= 300')
  check('之后再滚动：高亮改回按位置计算', await activeBecomes('三'), await activeToc())

  // 10. 扩展页
  log('--- extension pages')
  const sw = (await (await fetch(`${page.base}/json/list`)).json()).find((t) => t.type === 'service_worker' && t.url.endsWith('/dist/background.js'))
  const extId = sw ? new URL(sw.url).host : null
  check('后台 Service Worker 已注册', !!extId, extId || '')
  if (extId) {
    await cdp.navigate(`chrome-extension://${extId}/options/options.html`)
    check('选项页加载并生成表单', await cdp.waitFor('document.querySelectorAll(".mdn-set-row").length > 20', 10000), String(await count('.mdn-set-row')))
    await cdp.navigate(`chrome-extension://${extId}/viewer/viewer.html`)
    check('查看器页加载（拖放提示）', await cdp.waitFor('!!document.querySelector(".mdn-drop-hint")', 10000))
  }

  // 11. 新建文件夹（file://；选择目录对话框用桩替换，在内容脚本的隔离世界里注入）
  log('--- new folder')
  await open(siteUrl + 'a.md')
  const stub = `(() => { const made = []; const h = { name: 'site', kind: 'directory', made, queryPermission: async () => 'granted', requestPermission: async () => 'granted', getDirectoryHandle: async (n, o) => { if (o && o.create) made.push(n); return { name: n, getDirectoryHandle: h.getDirectoryHandle } } }; globalThis.__mdnFakeHandle = h; globalThis.showDirectoryPicker = async () => h; return typeof globalThis.showDirectoryPicker })()`
  check('隔离世界可注入桩', (await cdp.evaluateInIsolated(extId, stub)) === 'function')
  check('本地根目录下新建文件夹键可用', !(await cdp.evaluate('document.querySelector("[data-tool=newfolder]").disabled')))
  await clickLabel('[data-tool=newfolder]')
  check('点击后树顶出现内联输入框并聚焦', await cdp.waitFor('!!document.querySelector(".mdn-newfolder-input") && document.activeElement === document.querySelector(".mdn-newfolder-input")', 8000))
  // 行与头部按键的外观取 pi-web 0.26.1 的实测值
  const field = await cdp.evaluate('(() => { const i = document.querySelector(".mdn-newfolder-input"), s = getComputedStyle(i); return [i.getAttribute("placeholder"), i.getBoundingClientRect().height, s.padding, s.borderRadius, s.fontSize] })()')
  check('输入框同 pi-web：无占位文字，高 20px，内边距 0 8px，圆角 5px，字号 12px', JSON.stringify(field) === JSON.stringify([null, 20, '0px 8px', '5px', '12px']), JSON.stringify(field))
  const rowHeights = await cdp.evaluate('(() => { const r = document.querySelector(".mdn-newfolder .mdn-row"), n = r?.closest("li").nextElementSibling?.querySelector(".mdn-row"); return n ? [r.getBoundingClientRect().height, n.getBoundingClientRect().height] : null })()')
  check('新建文件夹行与相邻树行等高', Array.isArray(rowHeights) && rowHeights[0] === rowHeights[1], JSON.stringify(rowHeights))
  const rowIcon = await cdp.evaluate('(() => { const a = document.querySelector(".mdn-newfolder .mdn-row-icon svg"), b = document.querySelector(".mdn-node.is-dir > .mdn-row .mdn-row-icon svg"); return [a?.getBoundingClientRect().width, a?.getBoundingClientRect().height, a && getComputedStyle(a).color, b && getComputedStyle(b).color] })()')
  check('行首文件夹图标 14×14，颜色同文件夹行', rowIcon[0] === 14 && rowIcon[1] === 14 && rowIcon[2] === rowIcon[3], JSON.stringify(rowIcon))
  const keys = await cdp.evaluate('(() => { const ks = [...document.querySelectorAll(".mdn-keys .mdn-tool")], xs = ks.map(k => { const r = k.getBoundingClientRect(); return r.left + r.width / 2 }); return { n: ks.length, svg: [...document.querySelectorAll(".mdn-keys svg")].map(s => { const r = s.getBoundingClientRect(); return [r.width, r.height] }), pitch: xs.slice(1).map((x, i) => x - xs[i]), gap: getComputedStyle(document.querySelector(".mdn-keys")).gap } })()')
  check('头部按键图标 13×13', keys.n > 0 && keys.svg.length === keys.n && keys.svg.every(([w, h]) => w === 13 && h === 13), JSON.stringify(keys.svg))
  check('头部按键相接：相邻中心距 24px，gap 0px', keys.n > 1 && keys.pitch.length === keys.n - 1 && keys.pitch.every((d) => d === 24) && keys.gap === '0px', `${JSON.stringify(keys.pitch)} gap=${keys.gap}`)
  await cdp.evaluate('(() => { const i = document.querySelector(".mdn-newfolder-input"); i.value = "新建 folder"; i.dispatchEvent(new Event("input", { bubbles: true })); i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })()')
  check('回车后在根目录下创建（名称正确）', await cdp.waitFor('document.querySelector(".mdn-newfolder-input") === null', 8000) && JSON.stringify(await cdp.evaluateInIsolated(extId, 'globalThis.__mdnFakeHandle.made')) === JSON.stringify(['新建 folder']))
  await clickLabel('[data-tool=newfolder]')
  await cdp.waitFor('!!document.querySelector(".mdn-newfolder-input")', 8000)
  await cdp.evaluate('(() => { const i = document.querySelector(".mdn-newfolder-input"); i.value = "cancel-me"; i.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })) })()')
  check('Esc 取消，不创建', await cdp.waitFor('document.querySelector(".mdn-newfolder-input") === null', 8000) && (await cdp.evaluateInIsolated(extId, 'globalThis.__mdnFakeHandle.made.length')) === 1)
  await clickLabel('[data-tool=newfolder]')
  await cdp.waitFor('!!document.querySelector(".mdn-newfolder-input")', 8000)
  await cdp.evaluate('(() => { const i = document.querySelector(".mdn-newfolder-input"); i.value = "a/b"; i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })()')
  check('非法名称给出提示，不创建', await cdp.waitFor('!document.querySelector(".mdn-tree-status").hidden && /无效/.test(document.querySelector(".mdn-tree-status").textContent)', 8000) && (await cdp.evaluateInIsolated(extId, 'globalThis.__mdnFakeHandle.made.length')) === 1)
  // 停在大纲页、搜索有结果时按新建文件夹键：同 pi-web，搜索清空收起、回到文件夹面板，输入行才看得见
  await cdp.evaluate('document.querySelector(\'.mdn-tab[data-tab="outline"]\').click()')
  const onOutline = await cdp.evaluate('!document.querySelector("[data-panel=outline]").hidden')
  await clickLabel('[data-tool=search]')
  await cdp.evaluate('(() => { const i = document.querySelector(".mdn-search"); i.value = "needle-word-123"; i.dispatchEvent(new Event("input")) })()')
  const hasResults = await cdp.waitFor('!document.querySelector("[data-panel=results]").hidden && document.querySelectorAll(".mdn-result").length >= 1', 15000)
  await clickLabel('[data-tool=newfolder]')
  const focused = await cdp.waitFor('!!document.querySelector(".mdn-newfolder-input") && document.activeElement === document.querySelector(".mdn-newfolder-input")', 8000)
  const afterKey = await cdp.evaluate('({ folder: !document.querySelector("[data-panel=folder]").hidden, searchClosed: document.querySelector(".mdn-search-row").hidden, query: document.querySelector(".mdn-search").value })')
  check('大纲页且搜索有结果时点新建文件夹键：搜索清空收起，回到文件夹面板，输入框聚焦', onOutline && hasResults && focused && afterKey.folder && afterKey.searchClosed && afterKey.query === '', JSON.stringify({ onOutline, hasResults, focused, ...afterKey }))
  // 同名已存在：文件系统不分大小写，创建接口遇到同名不报错也不新建，须先拦下并提示
  const madeJson = () => cdp.evaluateInIsolated(extId, 'JSON.stringify(globalThis.__mdnFakeHandle.made)')
  const made0 = await madeJson()
  const refused = async (name) => {
    await clickLabel('[data-tool=newfolder]'); await cdp.waitFor('!!document.querySelector(".mdn-newfolder-input")', 8000)
    await cdp.evaluate(`(() => { const i = document.querySelector(".mdn-newfolder-input"); i.value = ${JSON.stringify(name)}; i.dispatchEvent(new Event("input", { bubbles: true })); i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })()`)
    const closed = await cdp.waitFor('!document.querySelector(".mdn-newfolder-input")', 8000)
    return closed && /同名文件夹已存在/.test(await text('.mdn-tree-status')) && (await madeJson()) === made0
  }
  check('同名文件夹已存在：不创建，状态行提示', await refused('sub'), `status=${JSON.stringify(await text('.mdn-tree-status'))} made=${await madeJson()}`)
  check('仅大小写不同的同名同样拒绝', await refused('SUB'), `status=${JSON.stringify(await text('.mdn-tree-status'))} made=${await madeJson()}`)
  await cdp.evaluateInIsolated(extId, `globalThis.__mdnFakeHandle.made.length = ${JSON.parse(made0).length}`) // 没拦住时桩多记了创建：恢复，后面的用例仍从只建过「新建 folder」开始
  await cdp.evaluate('(() => { document.querySelector(".mdn-newfolder-input")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); const s = document.querySelector(".mdn-search"); s.focus(); s.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); document.querySelector(\'.mdn-tab[data-tab="folder"]\').click() })()') // 收起搜索、回到文件夹面板：上面的检查成败都不影响后面的用例

  // 根目录输入框里的路径大小写与磁盘不同（目录 site 写成 SITE）：Windows 的文件系统不分大小写，是同一个目录，新建文件夹和编辑保存都要照常可用。
  // 桩句柄的名字是磁盘上的大小写，同目录选择对话框给出来的句柄
  const typeRootValue = (value) => cdp.evaluate(`(() => { const i = document.querySelector(".mdn-root-input"); i.focus(); i.value = ${JSON.stringify(value)}; i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })()`) // 改根成功时输入框失焦并显示新根的路径；失败时保留输入的原文
  const typeRoot = async (value, url) => { // 目录树的条目换成新根下的 = 改根完成
    await typeRootValue(value)
    return cdp.waitFor(`document.querySelector(".mdn-tree .mdn-node")?.dataset.url.startsWith(${JSON.stringify(url)})`, 10000)
  }
  const caseRoot = await typeRoot(winRoot.replace(/site\\$/, 'SITE\\'), siteUrl.replace(/site\/$/, 'SITE/'))
  await clickLabel('[data-tool=newfolder]')
  const caseInput = await cdp.waitFor('!!document.querySelector(".mdn-newfolder-input")', 8000)
  let caseMade = made0
  if (caseInput) {
    await cdp.evaluate('(() => { const i = document.querySelector(".mdn-newfolder-input"); i.value = "case-folder"; i.dispatchEvent(new Event("input", { bubbles: true })); i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })()')
    for (let i = 0; i < 80 && caseMade === made0; i++) { caseMade = await madeJson(); if (caseMade === made0) await sleep(100) }
  }
  check('根目录大小写与磁盘不同：新建文件夹照常可用', caseRoot && caseInput && caseMade === JSON.stringify([...JSON.parse(made0), 'case-folder']), `root changed=${caseRoot} input shown=${caseInput} made=${caseMade} root=${await rootHref()} status=${JSON.stringify(await text('.mdn-tree-status'))}`)
  // 编辑保存：桩里 a.md 的字节与磁盘一致，保存时哈希才对得上
  const caseMd = readFileSync(join(site, 'a.md'))
  await cdp.evaluateInIsolated(extId, `(() => { const saved = []; globalThis.__mdnCaseSaved = saved; globalThis.__mdnFakeHandle.getFileHandle = async (n) => ({ name: n, getFile: async () => new File([Uint8Array.from(atob(${JSON.stringify(caseMd.toString('base64'))}), (c) => c.charCodeAt(0))], n), createWritable: async () => ({ write: async () => {}, close: async () => saved.push(n), abort: async () => {} }) }); return 'ok' })()`)
  const caseEditor = 'document.querySelector("textarea.mdn-editor")'
  await clickLabel('[data-act=edit]')
  const caseOpened = await cdp.waitFor(`!!${caseEditor}`, 8000)
  if (caseOpened) {
    await cdp.evaluate(`(() => { const ta = ${caseEditor}; ta.value += "\\n改动\\n"; ta.dispatchEvent(new Event("input", { bubbles: true })) })()`)
    await cdp.evaluate(`(() => { const ta = ${caseEditor}; ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); ta.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true })) })()`)
  }
  const caseSaved = caseOpened && await cdp.waitFor(`!${caseEditor}`, 8000) && JSON.stringify(await cdp.evaluateInIsolated(extId, 'globalThis.__mdnCaseSaved')) === '["a.md"]'
  const caseKeyBack = caseSaved && await cdp.waitFor('!document.querySelector("[data-act=edit]").hidden && !document.querySelector("[data-act=edit]").disabled', 8000)
  if (caseKeyBack) await clickLabel('[data-act=edit]')
  const caseAgain = caseKeyBack && await cdp.waitFor(`!!${caseEditor}`, 8000)
  check('根目录大小写与磁盘不同：编辑后照常可以保存，保存后还能再编辑', caseOpened && caseSaved && caseAgain, `editor opened=${caseOpened} saved=${caseSaved} edit key back=${caseKeyBack} edits again=${caseAgain} notice=${JSON.stringify(await text('.mdn-editor-notice'))} status=${JSON.stringify(await text('.mdn-tree-status'))}`)
  // 恢复：还开着编辑器（没保存成）就先把编辑稿改回原文再取消，否则会弹放弃确认；根目录改回磁盘上的大小写；桩的记录复原
  if (await cdp.evaluate(`!!${caseEditor}`)) await cdp.evaluate(`(() => { const ta = ${caseEditor}; ta.value = ${JSON.stringify(editableText(caseMd.toString('utf8')))}; ta.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector('.mdn-mode[data-mode=cancel]').click() })()`)
  await cdp.waitFor(`!${caseEditor}`, 8000)
  await cdp.evaluateInIsolated(extId, `globalThis.__mdnFakeHandle.made.length = ${JSON.parse(made0).length}`)
  await typeRoot(winRoot, siteUrl)

  // 根目录的盘符写成小写：Edge 打开 file:// 地址时把盘符规范成大写，目录页按帧地址回报，根目录也要是这个拼写才对得上
  await typeRootValue(winRoot + 'sub') // 先离开 site：改根失败时树上不会出现 site 自己的条目
  const rootShows = (path) => cdp.waitFor(`document.querySelector(".mdn-root-input")?.value === ${JSON.stringify(path)}`, 10000)
  const leftSite = await rootShows(winRoot + 'sub\\')
  await typeRootValue(winRoot[0].toLowerCase() + winRoot.slice(1))
  const lowerChanged = await rootShows(winRoot) && await cdp.waitFor(`[...document.querySelectorAll(".mdn-tree .mdn-node")].some(n => n.dataset.url === ${JSON.stringify(siteUrl + 'a.md')})`, 10000)
  check('根目录盘符写成小写：改根成功，目录照常列出', leftSite && lowerChanged, `left site=${leftSite} root shows=${lowerChanged} root=${await rootHref()} status=${JSON.stringify(await text('.mdn-tree-status'))}`)
  await typeRoot(winRoot, siteUrl)

  // 12. 就地编辑（file://；沿用上面的目录句柄桩，桩里的文件字节与磁盘一致；确认对话框用 CDP 接受）
  log('--- edit')
  const aMd = readFileSync(join(site, 'a.md'))
  const aText = editableText(aMd.toString('utf8'))
  const unit = detectIndentUnit(aText)
  // 点了会弹 confirm 的动作：不等它返回，先接受对话框
  const acceptDialog = async (expr) => {
    const p = cdp.evaluate(expr)
    const opened = await cdp.waitForEvent('Page.javascriptDialogOpening', 8000)
    await cdp.send('Page.handleJavaScriptDialog', { accept: true })
    await p
    return !!opened
  }
  await cdp.evaluateInIsolated(extId, `(() => { const h = globalThis.__mdnFakeHandle
    const st = { writes: [], conflict: false, fail: false, bytes: Uint8Array.from(atob(${JSON.stringify(aMd.toString('base64'))}), (c) => c.charCodeAt(0)) }
    const dec = (d) => (typeof d === 'string' ? d : new TextDecoder('utf-8', { ignoreBOM: true }).decode(d))
    const file = (name) => ({ name, kind: 'file', getFile: async () => new File([st.conflict ? st.bytes.buffer.slice(0, st.bytes.length - 1) : st.bytes], name),
      createWritable: async () => { if (st.fail) throw new Error('EACCES: permission denied'); let buf = ''; return { write: async (d) => { buf += dec(d) }, close: async () => { st.writes.push(buf) }, abort: async () => {} } } })
    h.getFileHandle = async (n) => file(n)
    h.getDirectoryHandle = async (n) => ({ name: n, getFileHandle: async (f) => file(n + '/' + f) })
    globalThis.__mdnEditStub = st; return 'ok' })()`)
  const editor = 'document.querySelector("textarea.mdn-editor")'
  const edit = async (text) => {
    await clickLabel('[data-act=edit]')
    await cdp.waitFor(`!!${editor}`, 8000)
    if (text != null) await cdp.evaluate(`(() => { const ta = ${editor}; ta.value = ${JSON.stringify(text)}; ta.dispatchEvent(new Event("input", { bubbles: true })) })()`)
  }
  const typeEditor = (extra) => cdp.evaluate(`(() => { const ta = ${editor}; ta.value += ${JSON.stringify(extra)}; ta.dispatchEvent(new Event("input", { bubbles: true })) })()`)
  check('文本文件显示编辑键且可用', await cdp.evaluate('!document.querySelector("[data-act=edit]").hidden && !document.querySelector("[data-act=edit]").disabled'))
  // 标题栏开关与「眼睛」改的是设置，设置变化会重绘正文：重绘后编辑键必须还在，渲染视图的内边距必须不变
  const editKey = '(() => { const b = document.querySelector("[data-act=edit]"); return !!b && !b.hidden && !b.disabled })()'
  const docPad = 'getComputedStyle(document.querySelector(".mdn-doc")).paddingTop'
  const pad0 = await cdp.evaluate(docPad)
  const toggle = async (sel, ready) => { await clickLabel(sel); return cdp.waitFor(ready, 10000) }
  const stillEditable = async () => (await cdp.evaluate(editKey)) && (await cdp.evaluate(docPad)) === pad0
  const padInfo = async () => `edit=${await cdp.evaluate('!document.querySelector("[data-act=edit]").hidden')} pad=${await cdp.evaluate(docPad)} (打开时 ${pad0})`
  check('切到「源码」后编辑键仍可用', await toggle('.mdn-mode[data-mode="source"]', '!!document.querySelector(".mdn-raw")') && (await cdp.evaluate(editKey)))
  check('切回「渲染」后编辑键仍可用，正文内边距不变', await toggle('.mdn-mode[data-mode="render"]', '!!document.querySelector(".mdn-doc h1")') && (await stillEditable()), await padInfo())
  const themeF = await cdp.evaluate('document.documentElement.dataset.theme')
  check('切换主题后编辑键仍可用', await toggle('[data-act="theme"]', `document.documentElement.dataset.theme !== ${JSON.stringify(themeF)}`) && (await stillEditable()), await padInfo())
  for (let now = await cdp.evaluate('document.documentElement.dataset.theme'); now !== themeF; now = await cdp.evaluate('document.documentElement.dataset.theme')) {
    await clickLabel('[data-act="theme"]')
    await cdp.waitFor(`document.documentElement.dataset.theme !== ${JSON.stringify(now)}`, 10000)
  }
  check('切换代码换行后编辑键仍可用', await toggle('[data-act="wrap"]', 'document.getElementById("mdn").classList.contains("mdn-wrap-code")') && (await stillEditable()), await padInfo())
  await toggle('[data-act="wrap"]', '!document.getElementById("mdn").classList.contains("mdn-wrap-code")')
  check('隐藏侧栏后编辑键仍可用', await toggle('[data-act="sidebar"]', 'document.getElementById("mdn").classList.contains("mdn-no-side")') && (await stillEditable()), await padInfo())
  await toggle('[data-act="sidebar"]', '!document.getElementById("mdn").classList.contains("mdn-no-side")')
  check('切换「眼睛」（显示全部文件）后编辑键仍可用', await toggle('[data-tool="allfiles"]', '!!document.querySelector("[data-tool=allfiles].is-on")') && (await hasFile('code.py')) && (await stillEditable()), await padInfo())
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/code.py"]')
  const srcShown = await cdp.waitFor('!!document.querySelector(".mdn-src")', 10000)
  await cdp.evaluate('document.querySelector(\'.mdn-tree .mdn-node.is-dir[data-url$="/sub/"] > .mdn-row .mdn-label\').dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }))')
  check('看过源码文件后打开目录索引页：目录页内边距不变', srcShown && await cdp.waitFor('!!document.querySelector(".mdn-folder")', 10000) && (await cdp.evaluate(docPad)) === pad0, await padInfo())
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/a.md"]')
  await cdp.waitFor('!!document.querySelector(".mdn-doc h1")', 10000)
  await toggle('[data-tool="allfiles"]', '!document.querySelector("[data-tool=allfiles].is-on")')
  await cdp.waitFor(`!${'[...document.querySelectorAll(".mdn-tree .mdn-label")].some(a => /\\.(py|png|pdf|bin)$/.test(a.textContent))'}`, 10000)
  await edit()
  check('点编辑：编辑器出现并聚焦，标题栏换成「取消 | 保存」，编辑键隐藏', await cdp.evaluate(`${editor} === document.activeElement && !!document.querySelector('.mdn-mode[data-mode="cancel"]') && !!document.querySelector('.mdn-mode[data-mode="save"]') && document.querySelector('[data-act=edit]').hidden && !document.querySelector('.mdn-mode[data-mode="render"]')`))
  check('编辑器文本为原文（LF、无 BOM）', (await cdp.evaluate(`${editor}.value`)) === aText)
  await cdp.evaluate(`(() => { const ta = ${editor}; ta.setSelectionRange(0, 0); ta.focus(); ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })) })()`)
  check('Tab 按文件缩进单位（2 空格）缩进首行', (await cdp.evaluate(`${editor}.value`)) === unit + aText, JSON.stringify((await cdp.evaluate(`${editor}.value`)).slice(0, 12)))
  check('有未保存改动时保存高亮', await cdp.evaluate(`document.querySelector('.mdn-mode[data-mode="save"]').classList.contains('is-accent')`))
  const edits = await cdp.evaluateInIsolated(extId, 'globalThis.__mdnEditStub.writes')
  check('未保存时不写盘', JSON.stringify(edits) === '[]')
  await cdp.evaluate(`(() => { const ta = ${editor}; ta.setSelectionRange(ta.value.length, ta.value.length); ta.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true })) })()`)
  check('Ctrl+S 保存：写盘（沿用原文件换行）后结束编辑，回到渲染视图', await cdp.waitFor(`!${editor} && !!document.querySelector('.mdn-mode[data-mode="render"]') && !document.querySelector('[data-act=edit]').hidden`, 8000) && JSON.stringify(await cdp.evaluateInIsolated(extId, 'globalThis.__mdnEditStub.writes')) === JSON.stringify([new TextDecoder('utf-8', { ignoreBOM: true }).decode(encodeEditedText(unit + aText, new Uint8Array(aMd)))]) && (await cdp.evaluate('!!document.querySelector(".mdn-doc h1")')))
  // 切走再切回，编辑稿仍在
  await edit(aText + '\n草稿行\n')
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/b.md"]')
  await cdp.waitFor('(document.querySelector(".mdn-doc")?.textContent || "").includes("文档 B")', 10000)
  check('切到其他文件：编辑器收起，渲染该文件', (await count('textarea.mdn-editor')) === 0 && !(await cdp.evaluate('document.querySelector("[data-act=edit]").hidden')))
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/a.md"]')
  check('切回原文件：编辑稿仍在并继续编辑', await cdp.waitFor(`!!${editor} && ${editor}.value === ${JSON.stringify(aText + '\n草稿行\n')}`, 10000))
  // 磁盘上的文件变过：保存被拒并提示
  await cdp.evaluateInIsolated(extId, 'globalThis.__mdnEditStub.conflict = true')
  await clickLabel('.mdn-mode[data-mode="save"]')
  check('磁盘文件已修改：保存被拒，提示条给出「重新载入 | 复制文本」，保存禁用', await cdp.waitFor('!document.querySelector(".mdn-editor-notice").hidden && /磁盘上被修改/.test(document.querySelector(".mdn-editor-notice").textContent) && document.querySelector(".mdn-mode[data-mode=save]").disabled', 8000) && (await cdp.evaluateInIsolated(extId, 'globalThis.__mdnEditStub.writes.length')) === 1)
  await cdp.evaluateInIsolated(extId, 'globalThis.__mdnEditStub.conflict = false')
  await acceptDialog('document.querySelector(\'[data-edit-act="reload"]\').click()')
  check('重新载入（接受放弃确认）：从磁盘现状重新开始，提示消失', await cdp.waitFor(`!!${editor} && ${editor}.value === ${JSON.stringify(aText)} && document.querySelector(".mdn-editor-notice").hidden && !document.querySelector('.mdn-mode[data-mode="save"]').disabled`, 10000))
  // 保存失败
  await typeEditor('x')
  await cdp.evaluateInIsolated(extId, 'globalThis.__mdnEditStub.fail = true')
  await clickLabel('.mdn-mode[data-mode="save"]')
  check('写入失败：提示保存失败，仍留在编辑中', await cdp.waitFor('!document.querySelector(".mdn-editor-notice").hidden && /保存失败/.test(document.querySelector(".mdn-editor-notice").textContent) && !!' + editor, 8000))
  await cdp.evaluateInIsolated(extId, 'globalThis.__mdnEditStub.fail = false')
  await acceptDialog('document.querySelector(\'.mdn-mode[data-mode="cancel"]\').click()')
  check('取消（接受放弃确认）：结束编辑，不写盘', await cdp.waitFor(`!${editor} && !!document.querySelector('.mdn-mode[data-mode="render"]')`, 8000) && (await cdp.evaluateInIsolated(extId, 'globalThis.__mdnEditStub.writes.length')) === 1)
  await edit()
  await clickLabel('.mdn-mode[data-mode="cancel"]')
  check('无改动时取消不弹确认', await cdp.waitFor(`!${editor}`, 8000))
  await clickLabel('[data-tool=allfiles]')
  await hasFile('pic.png')
  check('非文本文件不显示编辑键', await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/pic.png"]') && await cdp.waitFor('!!document.querySelector(".mdn-media img")', 10000) && (await cdp.evaluate('document.querySelector("[data-act=edit]").hidden')))
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/a.md"]')
  await cdp.waitFor('!!document.querySelector(".mdn-doc h1")', 10000)
  await clickLabel('[data-tool=allfiles]') // 恢复：不显示非 Markdown 文件

  // 12b. 编辑与磁盘现状（file://，沿用上面的目录句柄桩）
  log('--- edit vs disk')
  writeFileSync(join(site, 'zz-live.md'), 'v1\n')
  await clickLabel('[data-tool=refresh]'); await hasFile('zz-live.md')
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/zz-live.md"]')
  await cdp.waitFor('document.title === "zz-live.md" && (document.querySelector(".mdn-doc")?.textContent || "").includes("v1")', 10000)
  writeFileSync(join(site, 'zz-live.md'), 'v2 heading\n')
  await cdp.waitFor('(document.querySelector(".mdn-doc")?.textContent || "").includes("v2 heading")', 10000) // 自动刷新把磁盘上的新文本画出来
  await edit()
  const liveText = await cdp.evaluate(`${editor}.value`)
  check('自动刷新后点编辑：编辑器是磁盘上的新文本', liveText === 'v2 heading\n', JSON.stringify(liveText))
  await clickLabel('.mdn-mode[data-mode="cancel"]'); await cdp.waitFor(`!${editor}`, 8000)
  // 12c. 空文件可以编辑；标题栏开关改设置后重绘，标签页标题不变
  log('--- edit misc')
  writeFileSync(join(site, 'zz-empty.md'), '')
  await clickLabel('[data-tool=refresh]'); await hasFile('zz-empty.md')
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/zz-empty.md"]')
  await cdp.waitFor('document.title === "zz-empty.md" && !!document.querySelector(\'.mdn-mode[data-mode="render"]\')', 10000)
  await clickLabel('[data-act=edit]')
  check('空文件可以编辑：点编辑出现空的编辑器', await cdp.waitFor(`!!${editor} && ${editor}.value === ""`, 8000))
  await clickLabel('.mdn-mode[data-mode="cancel"]'); await cdp.waitFor(`!${editor}`, 8000)
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/zz-live.md"]')
  await cdp.waitFor('document.title === "zz-live.md" && (document.querySelector(".mdn-doc")?.textContent || "").includes("v2 heading")', 10000)
  const titleC = await cdp.evaluate('document.title'), themeC = await cdp.evaluate('document.documentElement.dataset.theme')
  await cdp.evaluate('document.querySelector(".mdn-doc p").dataset.probe = "1"') // 重绘会换掉正文子节点，探针随之消失
  await clickLabel('[data-act="theme"]')
  check('设置变化重绘后标签页标题不变', await cdp.waitFor(`document.documentElement.dataset.theme !== ${JSON.stringify(themeC)} && !document.querySelector("[data-probe]") && !!document.querySelector(".mdn-doc p")`, 10000) && (await cdp.evaluate('document.title')) === titleC, await cdp.evaluate('document.title'))
  for (let now = await cdp.evaluate('document.documentElement.dataset.theme'); now !== themeC; now = await cdp.evaluate('document.documentElement.dataset.theme')) {
    await clickLabel('[data-act="theme"]')
    await cdp.waitFor(`document.documentElement.dataset.theme !== ${JSON.stringify(now)}`, 10000)
  }
  // 12d. 超过 2 MB 的文件只读前 2 MB：要有提示
  log('--- truncated read')
  writeFileSync(join(site, 'zz-big.log'), `${'x'.repeat(100)}\nEND-MARKER\n${'y'.repeat(2.1e6)}`)
  await clickLabel('[data-tool=allfiles]') // .log 不是 Markdown 类文件，开着「眼睛」才列出
  await cdp.waitFor('document.querySelector("[data-tool=allfiles]").classList.contains("is-on")', 10000)
  await clickLabel('[data-tool=refresh]'); await hasFile('zz-big.log')
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/zz-big.log"]')
  check('超过 2 MB 的文件：显示被截断的提示', await cdp.waitFor('!!document.querySelector(".mdn-src") && !!document.querySelector(".mdn-read-notice:not([hidden])")', 15000) && /2 MB/.test(await text('.mdn-read-notice')), await text('.mdn-read-notice'))
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/zz-live.md"]')
  await cdp.waitFor('document.title === "zz-live.md"', 10000)
  check('换到没有截断的文件：提示消失', await cdp.evaluate('document.querySelector(".mdn-read-notice")?.hidden !== false'))
  await clickLabel('[data-tool=allfiles]')

  // 13. 右键菜单 / ⋯（同 pi-web 文件树）：复制绝对路径、重命名（可撤销）、在子文件夹新建、删除（菜单内确认）；眼睛显示隐藏项并变淡
  log('--- tree menu')
  await cdp.evaluateInIsolated(extId, `(() => { const h = globalThis.__mdnFakeHandle; const st = globalThis.__mdnEditStub
    st.moved = []; st.removed = []; st.written = []
    const mk = (path, isDir) => ({ name: path.split('/').pop(), kind: isDir ? 'directory' : 'file', queryPermission: async () => 'granted', requestPermission: async () => 'granted',
      move: async (n) => { st.moved.push(path + ' -> ' + n) },
      ...(isDir ? { getFileHandle: async (f) => mk(path + '/' + f, false), getDirectoryHandle: async (d, o) => { if (o && o.create) h.made.push(path + '/' + d); return mk(path + '/' + d, true) }, removeEntry: async (n) => { st.removed.push(path + '/' + n) } }
                   : { getFile: async () => new File([st.bytes], path.split('/').pop()), createWritable: async () => { let buf = ''; return { write: async (d) => { buf += typeof d === 'string' ? d : new TextDecoder('utf-8', { ignoreBOM: true }).decode(d) }, close: async () => { st.written.push(path + ': ' + buf) }, abort: async () => {} } } }) })
    const rootMk = mk('site', true)
    h.move = rootMk.move; h.getFileHandle = rootMk.getFileHandle; h.getDirectoryHandle = rootMk.getDirectoryHandle; h.removeEntry = rootMk.removeEntry
    return 'ok' })()`)
  const node = (name) => `[...document.querySelectorAll('.mdn-tree .mdn-node')].find(n => n.querySelector('.mdn-label')?.textContent === ${JSON.stringify(name)})`
  const contextMenu = (name) => cdp.evaluate(`(() => { const li = ${node(name)}; li.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 60 })); return true })()`)
  const menuIds = () => cdp.evaluate('[...document.querySelectorAll(".mdn-menu .mdn-menu-item")].map(b => b.dataset.id)')
  await contextMenu('notes.txt')
  check('右键文件：菜单标题为条目名，列出 复制绝对路径 / 重命名 / 删除', await cdp.waitFor('!!document.querySelector(".mdn-menu")', 5000) && (await text('.mdn-menu-title')) === 'notes.txt' && JSON.stringify(await menuIds()) === JSON.stringify(['copy', 'rename', 'delete']), JSON.stringify(await menuIds()))
  check('菜单项带快捷字母 C R D，删除为红色', (await cdp.evaluate('[...document.querySelectorAll(".mdn-menu-shortcut")].map(k => k.textContent).join("")')) === 'CRD' && (await count('.mdn-menu-item.is-danger')) === 1)
  await cdp.evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))')
  check('Esc 关闭菜单', await cdp.waitFor('!document.querySelector(".mdn-menu")', 5000))
  await contextMenu('notes.txt'); await clickLabel('.mdn-menu-item[data-id="copy"]')
  check('复制绝对路径：菜单关闭，状态行提示', await cdp.waitFor('!document.querySelector(".mdn-menu") && /已复制路径|复制失败/.test(document.querySelector(".mdn-tree-status").textContent)', 5000), await text('.mdn-tree-status'))
  await cdp.evaluate(`(() => { ${node('sub')}.querySelector('.mdn-more').click() })()`)
  check('⋯ 按钮：文件夹菜单含「新建文件夹」', await cdp.waitFor('!!document.querySelector(".mdn-menu")', 5000) && JSON.stringify(await menuIds()) === JSON.stringify(['copy', 'rename', 'newfolder', 'delete']))
  await clickLabel('.mdn-menu-item[data-id="newfolder"]')
  check('在子文件夹新建：文件夹展开，子项顶部出现输入框', await cdp.waitFor('!!document.querySelector(".mdn-node.is-dir.is-open .mdn-children .mdn-newfolder-input")', 8000))
  await cdp.evaluate('(() => { const i = document.querySelector(".mdn-newfolder-input"); i.value = "inner"; i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })()')
  check('回车后在 sub 下创建（桩记录）', await cdp.waitFor('document.querySelector(".mdn-newfolder-input") === null', 8000) && JSON.stringify(await cdp.evaluateInIsolated(extId, 'globalThis.__mdnFakeHandle.made')) === JSON.stringify(['新建 folder', 'site/sub/inner']))
  await contextMenu('notes.txt'); await clickLabel('.mdn-menu-item[data-id="rename"]')
  check('重命名：行内输入框，选中不含扩展名的名字', await cdp.waitFor('!!document.querySelector(".mdn-rename") && document.activeElement === document.querySelector(".mdn-rename")', 5000) && (await cdp.evaluate('(() => { const i = document.querySelector(".mdn-rename"); return i.value === "notes.txt" && i.selectionStart === 0 && i.selectionEnd === 5 })()')), `active=${await cdp.evaluate('document.activeElement?.className')} val=${JSON.stringify(await cdp.evaluate('(() => { const i = document.querySelector(".mdn-rename"); return i ? [i.value, i.selectionStart, i.selectionEnd] : null })()'))}`)
  await cdp.evaluate('(() => { const i = document.querySelector(".mdn-rename"); i.value = "renamed.txt"; i.dispatchEvent(new Event("input", { bubbles: true })); i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })()')
  check('回车后改名（桩记录 move），状态行提示并给「撤销」', await cdp.waitFor('document.querySelector(".mdn-rename") === null && !!document.querySelector(".mdn-status-undo")', 8000) && /已重命名为 renamed\.txt/.test(await text('.mdn-tree-status')) && JSON.stringify(await cdp.evaluateInIsolated(extId, 'globalThis.__mdnEditStub.moved')) === JSON.stringify(['site/notes.txt -> renamed.txt']))
  await clickLabel('.mdn-status-undo')
  check('撤销：改回原名', await cdp.waitFor('!document.querySelector(".mdn-status-undo")', 8000) && JSON.stringify(await cdp.evaluateInIsolated(extId, 'globalThis.__mdnEditStub.moved')) === JSON.stringify(['site/notes.txt -> renamed.txt', 'site/renamed.txt -> notes.txt']))
  // 重命名正在编辑的文件（#9）：改名后继续输入再按 Ctrl+S，改名后输入的内容也要写进改名后的文件；改名时编辑稿没有改动的情况一样
  const renameEntry = async (from, to) => { // 桩只记录 move，目录树与保存后的重绘读的是磁盘，所以磁盘上也先改名；改名完成（状态行提示，或页面已整页跳到新路径）返回 true
    renameSync(join(site, from), join(site, to))
    await contextMenu(from); await clickLabel('.mdn-menu-item[data-id="rename"]')
    await cdp.waitFor('!!document.querySelector(".mdn-rename")', 5000)
    return cdp.waitFor(`(() => { const i = document.querySelector(".mdn-rename"); if (i) { i.value = ${JSON.stringify(to)}; i.dispatchEvent(new Event("input", { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return false } return /已重命名为|失败/.test(document.querySelector(".mdn-tree-status")?.textContent || "") || location.href.split('#')[0] === ${JSON.stringify(siteUrl + to)} })()`, 20000)
  }
  // 输入与 Ctrl+S 用轮询条件发出并确认生效：改名后的单次求值可能落空，落空了下一轮补发
  const typeInEditor = (extra) => cdp.waitFor(`(() => { const ta = ${editor}; if (!ta || ta.value.endsWith(${JSON.stringify(extra)})) return !!ta; ta.value += ${JSON.stringify(extra)}; ta.dispatchEvent(new Event("input", { bubbles: true })); return false })()`, 8000)
  const saveInEditor = () => cdp.waitFor(`(() => { const ta = ${editor}; if (!ta) return true; ta.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true })); return false })()`, 15000)
  const lastWrite = () => cdp.evaluateInIsolated(extId, 'globalThis.__mdnEditStub.written.slice(-1)[0] || ""')
  const writeInfo = (w) => { const i = w.indexOf(': '); return i < 0 ? JSON.stringify(w) : `${w.slice(0, i)} 改名前输入=${w.includes('TYPED-BEFORE-RENAME')} 改名后输入=${w.includes('TYPED-AFTER-RENAME')} 改名后才输入=${w.includes('CLEAN-THEN-TYPED')}` }
  writeFileSync(join(site, 'zz-rename.md'), aMd) // 与 a.md 同内容：桩里的字节与磁盘一致，保存时的哈希比对才过得了
  await clickLabel('[data-tool=refresh]'); await hasFile('zz-rename.md')
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/zz-rename.md"]')
  await cdp.waitFor('document.title === "zz-rename.md" && (document.querySelector(".mdn-doc")?.textContent || "").includes("标题一")', 15000)
  await edit()
  const typed1 = (await typeInEditor('TYPED-BEFORE-RENAME\n')) && (await renameEntry('zz-rename.md', 'zz-renamed.md')) && (await typeInEditor('TYPED-AFTER-RENAME\n'))
  const saved1 = await saveInEditor()
  const write1 = await lastWrite()
  check('编辑中重命名当前文件，继续输入后 Ctrl+S：改名前后输入的内容都写进改名后的文件', typed1 && saved1 && /^site\/zz-renamed\.md: /.test(write1) && /TYPED-BEFORE-RENAME/.test(write1) && /TYPED-AFTER-RENAME/.test(write1), `typed=${typed1} 写入=${writeInfo(write1)} 编辑器已关闭=${saved1}`)
  // 改名时编辑稿没有改动：之后输入的内容同样要保存，不能当作「没有改动」直接结束编辑
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/zz-renamed.md"]')
  await cdp.waitFor('document.title === "zz-renamed.md" && (document.querySelector(".mdn-doc")?.textContent || "").includes("标题一")', 15000)
  await edit()
  const typed2 = (await renameEntry('zz-renamed.md', 'zz-renamed-2.md')) && (await typeInEditor('CLEAN-THEN-TYPED\n'))
  const saved2 = await saveInEditor()
  const write2 = await lastWrite()
  check('改名时编辑稿没有改动，之后输入再 Ctrl+S：同样写盘', typed2 && saved2 && /^site\/zz-renamed-2\.md: /.test(write2) && /CLEAN-THEN-TYPED/.test(write2), `typed=${typed2} 写入=${writeInfo(write2)} 编辑器已关闭=${saved2}`)
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/b.md"]'); await cdp.waitFor('document.title === "b.md"', 10000) // 删除的是正在编辑的文件：先页内打开它
  await edit('改动\n')
  await contextMenu('b.md'); await clickLabel('.mdn-menu-item[data-id="delete"]')
  check('删除：菜单内确认问答（红色「删除」+「取消」，说明无法撤销）', await cdp.waitFor('!!document.querySelector(".mdn-menu-question")', 5000) && (await text('.mdn-menu-question .mdn-menu-title')) === '删除 b.md？' && /无法撤销/.test(await text('.mdn-menu-question-text')) && (await count('.mdn-menu-question-confirm')) === 1)
  await clickLabel('.mdn-menu-question-cancel')
  check('取消：不删除', await cdp.waitFor('!document.querySelector(".mdn-menu")', 5000) && JSON.stringify(await cdp.evaluateInIsolated(extId, 'globalThis.__mdnEditStub.removed')) === '[]')
  await contextMenu('b.md'); await clickLabel('.mdn-menu-item[data-id="delete"]'); await cdp.waitFor('!!document.querySelector(".mdn-menu-question-confirm")', 5000); await clickLabel('.mdn-menu-question-confirm')
  check('确认后删除（桩记录 removeEntry），提示已删除', await cdp.waitFor('!document.querySelector(".mdn-menu") && /已删除 b\.md/.test(document.querySelector(".mdn-tree-status").textContent)', 8000) && JSON.stringify(await cdp.evaluateInIsolated(extId, 'globalThis.__mdnEditStub.removed')) === JSON.stringify(['site/b.md']))
  check('删除正在编辑的文件：编辑状态结束，回到目录页', await cdp.waitFor(`!${editor} && !document.querySelector('.mdn-main').classList.contains('is-editing') && !document.querySelector('.mdn-mode[data-mode="cancel"]:not([hidden] *)')?.checkVisibility() && !!document.querySelector('.mdn-folder')`, 10000))
  await contextMenu('b.md'); await cdp.waitFor('!!document.querySelector(".mdn-menu-item[data-id=delete]")', 5000)
  await cdp.evaluate('document.querySelector(".mdn-menu-item[data-id=delete]").dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }))')
  check('Shift+点「删除」跳过确认', await cdp.waitFor('!document.querySelector(".mdn-menu") && !document.querySelector(".mdn-menu-question")', 8000) && (await cdp.evaluateInIsolated(extId, 'globalThis.__mdnEditStub.removed.length')) === 2)
  await clickLabel('[data-tool=allfiles]'); await hasFile('.hidden.md')
  check('眼睛：隐藏项显示并变淡，非 Markdown 文件不变淡', (await cdp.evaluate(`${node('.hidden.md')}.classList.contains('is-hidden') && getComputedStyle(${node('.hidden.md')}.querySelector('.mdn-label')).opacity`)) === '0.55' && (await cdp.evaluate(`${node('code.py')}.classList.contains('is-hidden')`)) === false)
  check('隐藏项悬停提示原因', /隐藏文件/.test(await cdp.evaluate(`${node('.hidden.md')}.querySelector('.mdn-label').title`)))
  await clickLabel('[data-tool=allfiles]')
  check('眼睛关闭：隐藏项与非 Markdown 文件都不列', await cdp.waitFor(`!${node('.hidden.md')} && !${node('code.py')}`, 8000))
  // 重命名当前打开的文件（#18，file://）：页面改不了地址栏里的路径，改名后 F5 会去打开旧路径。放在本节最后：改名会让页面整页跳转，上面的桩随旧文档消失
  const pageState = async () => { try { return await cdp.evaluate('({ path: location.href.split("#")[0].slice(-22), mdn: !!document.getElementById("mdn"), cur: document.querySelector(".mdn-node.is-current .mdn-label")?.textContent || "", zz: [...document.querySelectorAll(".mdn-tree .mdn-label")].map((a) => a.textContent).filter((t) => t.startsWith("zz-")).join(" "), body: (document.body?.innerText || "").replace(/\\s+/g, " ").slice(0, 44) })') } catch { return '（取不到页面）' } } // 只作证据，取不到不影响后面的用例
  const dialogSince = async (mark) => { await sleep(1500); const hit = cdp.events.slice(mark).find((m) => m.method === 'Page.javascriptDialogOpening'); if (!hit) return false; cdp.events.splice(cdp.events.indexOf(hit), 1); await cdp.send('Page.handleJavaScriptDialog', { accept: false }); return true } // 有对话框就选「留下」，后面的用例才跑得下去
  try {
    await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/a.md"]')
    await cdp.waitFor('(document.querySelector(".mdn-tb-path")?.textContent || "") === "a.md" && (document.querySelector(".mdn-doc")?.textContent || "").includes("标题一")', 15000)
    await edit()
    const typed0 = await typeInEditor('UNSAVED-BEFORE-RENAME\n')
    const mark = cdp.events.length
    const renamed = await renameEntry('a.md', 'zz-moved.md')
    const dialog = await dialogSince(mark)
    const kept = await cdp.waitFor(`${editor} && ${editor}.value.includes("UNSAVED-BEFORE-RENAME")`, 3000)
    const saved = kept && (await typeInEditor('TYPED-AFTER-RENAME\n')) && (await saveInEditor())
    const landed = await cdp.waitFor(`location.href.split('#')[0] === ${JSON.stringify(siteUrl + 'zz-moved.md')} && !!document.querySelector('.mdn-doc h1')`, 20000)
    await reloadPage()
    const afterF5 = await cdp.waitFor(`!!document.getElementById("mdn") && (document.querySelector(".mdn-tb-path")?.textContent || "") === "zz-moved.md" && (document.querySelector(".mdn-node.is-current .mdn-label")?.textContent || "") === "zz-moved.md" && location.href.split('#')[0] === ${JSON.stringify(siteUrl + 'zz-moved.md')}`, 15000)
    check('编辑稿未保存时重命名当前打开的文件：不弹「离开」确认、编辑稿不丢，Ctrl+S 后整页落到新路径，F5 显示改名后的文件', typed0 && renamed && !dialog && kept && saved && landed && afterF5, `改名=${renamed} 离开确认=${dialog} 编辑稿保留=${kept} 保存=${saved} 落到新路径=${landed} F5 后=${afterF5} 页面=${JSON.stringify(await pageState())}`)
  } finally { if (!existsSync(join(site, 'a.md')) && existsSync(join(site, 'zz-moved.md'))) renameSync(join(site, 'zz-moved.md'), join(site, 'a.md')) }
  // 没有编辑稿：改名后地址栏就是新路径，F5 回到改名后的文件
  writeFileSync(join(site, 'zz-page.md'), aMd)
  await open(siteUrl + 'zz-page.md')
  await clickLabel('[data-tool=refresh]'); await hasFile('zz-page.md') // 整页打开后目录树来自标签页记忆：刚写入的文件要刷新才列出来
  await cdp.evaluateInIsolated(extId, `(() => { globalThis.showDirectoryPicker = async () => ({ name: 'site', kind: 'directory', queryPermission: async () => 'granted', requestPermission: async () => 'granted', getFileHandle: async (n) => ({ name: n, kind: 'file', move: async () => {} }) }); return 'ok' })()`) // 这里只需要改名
  const renamed2 = await renameEntry('zz-page.md', 'zz-page-2.md')
  const landed2 = await cdp.waitFor(`location.href.split('#')[0] === ${JSON.stringify(siteUrl + 'zz-page-2.md')} && !!document.querySelector('.mdn-doc h1')`, 20000)
  await reloadPage()
  const afterF52 = await cdp.waitFor(`!!document.getElementById("mdn") && (document.querySelector(".mdn-tb-path")?.textContent || "") === "zz-page-2.md" && (document.querySelector(".mdn-node.is-current .mdn-label")?.textContent || "") === "zz-page-2.md" && location.href.split('#')[0] === ${JSON.stringify(siteUrl + 'zz-page-2.md')}`, 15000)
  check('重命名当前打开的文件：地址栏换成新路径，F5 显示改名后的文件而不是「未找到文件」页', renamed2 && landed2 && afterF52, `改名=${renamed2} 落到新路径=${landed2} F5 后=${afterF52} 页面=${JSON.stringify(await pageState())}`)
  await cdp.navigate(`chrome-extension://${extId}/options/options.html`)
  await cdp.waitFor('document.querySelectorAll(".mdn-set-row").length > 20', 10000)
  check('选项页不再有「显示隐藏文件」（并入眼睛）', await cdp.evaluate('[...document.querySelectorAll(".mdn-set-row")].every(r => !/显示隐藏文件/.test(r.textContent))'))

  // 14. 名字带中文、空格、%、&、' 的目录（file://）：Edge 的目录页对这些名字传入已编码的 url，条目地址只编码一次才读得到、展开得了；读不到时页内切换会整页跳走
  log('--- file:// names')
  const namesDir = join(root, 'test/fixtures/names')
  const namesUrl = pathToFileURL(namesDir).href + '/'
  const namesRoot = decodeURIComponent(new URL(namesUrl).pathname).replace(/^\//, '').replace(/\//g, '\\')
  const namesPage = namesUrl + "it's.md"
  const row = (name) => `[...document.querySelectorAll('.mdn-tree .mdn-node')].find(n => n.querySelector(':scope > .mdn-row > .mdn-label')?.textContent === ${JSON.stringify(name)})`
  const hrefOf = (name) => cdp.evaluate(`${row(name)}?.querySelector('.mdn-label').getAttribute('href') || ''`)
  // 点该行的名字：页内打开，正文出现期望文字，且仍是同一文档
  const openInTree = async (name, text) => {
    await cdp.evaluate('window.__mdnProbe = (window.__mdnProbe || 0) + 1')
    const probe = await cdp.evaluate('window.__mdnProbe')
    await cdp.evaluate(`(() => { ${row(name)}?.querySelector('.mdn-label').click() })()`)
    return (await cdp.waitFor(`(document.querySelector(".mdn-doc")?.textContent || "").includes(${JSON.stringify(text)})`, 15000)) && (await cdp.evaluate('window.__mdnProbe')) === probe
  }
  await open(namesPage)
  await cdp.waitFor('document.querySelectorAll(".mdn-tree .mdn-node").length === 5', 10000)
  // 条目地址 = 目录地址 + encodeURIComponent(文件名)，目录再加 /
  const wanted = ['目录 空格', '100%.md', "a&b.md", "it's.md", '笔记 说明.txt'].map((n) => [n, namesUrl + encodeURIComponent(n) + (n === '目录 空格' ? '/' : '')])
  const hrefs = await cdp.evaluate('[...document.querySelectorAll(".mdn-tree .mdn-node > .mdn-row > .mdn-label")].map(a => [a.textContent, a.getAttribute("href")])')
  check('file:// 特殊文件名：目录树列出五项，链接为编码一次的地址', hrefs.length === 5 && wanted.every(([n, h]) => hrefs.some(([n2, h2]) => n === n2 && h === h2)), JSON.stringify(hrefs.map(([n, h]) => [n, h.slice(namesUrl.length)])))
  check("file:// 点「笔记 说明.txt」页内切换：同一文档，hash 路由为该文件的 file URL", await openInTree('笔记 说明.txt', '带空格的笔记文件') && (await cdp.evaluate('location.hash')) === '#mdn=' + pathToFileURL(join(namesDir, '笔记 说明.txt')).href, await cdp.evaluate('location.hash'))
  check('file:// 点「100%.md」页内切换：同一文档，hash 路由为该文件的 file URL', await openInTree('100%.md', '带百分号的文档') && (await cdp.evaluate('location.hash')) === '#mdn=' + pathToFileURL(join(namesDir, '100%.md')).href, await cdp.evaluate('location.hash'))
  await cdp.evaluate(`(() => { ${row('目录 空格')}?.querySelector('.mdn-label').click() })()`)
  check('file:// 点「目录 空格」：展开并列出 b.md，链接为编码一次的地址', (await hasFile('b.md')) && (await hrefOf('b.md')) === namesUrl + encodeURIComponent('目录 空格') + '/b.md', await hrefOf('b.md'))
  const statusShown = () => cdp.evaluate('(() => { const s = document.querySelector(".mdn-tree-status"); return s && !s.hidden ? s.textContent : "" })()')
  // 页内切换最后才更新目录树的高亮：标题栏、状态行都等它出来再读，否则读到的还是上一个文件的
  check('file:// 点「目录 空格/b.md」页内切换：同一文档，hash 路由为该文件的 file URL，标题栏路径为相对根目录，目录树高亮它且状态行无报错', await openInTree('b.md', '带空格的目录里的文档') && (await cdp.waitFor('document.querySelector(".mdn-node.is-current .mdn-label")?.textContent === "b.md"', 10000)) && (await cdp.evaluate('location.hash')) === '#mdn=' + pathToFileURL(join(namesDir, '目录 空格', 'b.md')).href && (await text('.mdn-tb-path')) === '目录 空格/b.md' && (await statusShown()) === '', `${await cdp.evaluate('location.hash')} 状态行=${await statusShown()}`)
  // 收起当前文件所在目录再 F5：目录树不靠标签页记忆的展开状态，要靠当前文件重新展开到它
  await cdp.evaluate(`(() => { ${row('目录 空格')}?.querySelector('.mdn-label').click() })()`)
  await reloadPage()
  const restored = 'document.querySelectorAll(".mdn-node.is-dir.is-open").length === 1 && document.querySelector(".mdn-node.is-current .mdn-label")?.textContent === "b.md" && document.title === "b.md" && document.querySelector(".mdn-tb-path")?.textContent === "目录 空格/b.md" && document.querySelector(".mdn-root-input")?.value === ' + JSON.stringify(namesRoot)
  check('file:// 特殊文件名 F5：仍是同一文件，根为地址栏文件所在目录，收起的目录重新展开到它', await cdp.waitFor(restored, 10000), await state())
  check('file:// 特殊文件名：全程留在 MD Nav，没有跳到「找不到文件」页', await cdp.evaluate(`!!document.getElementById("mdn") && location.href.split("#")[0] === ${JSON.stringify(namesPage)}`), await cdp.evaluate('location.href'))
  // 14b. 文本编码（#11）：记事本存的 GBK（「ANSI」）与 UTF-16（「Unicode」）文件读得出来；带 BOM 的 UTF-8、没有 NUL 的二进制表现不变。
  // 读文件的有三处：file:// 页面（.md/.txt 渲染，.log 先过 looksBinary 再进源码视图）、查看器的拖放、弹窗的「打开本地文件」
  log('--- text encoding')
  const ENC_MD = '# 项目说明\n\n这是一个用记事本保存的中文文档。\n'
  const encFiles = {
    'zz-gbk.md': gbkBytes(ENC_MD),
    'zz-utf16.txt': utf16Bytes(ENC_MD),
    'zz-bom.md': Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(ENC_MD)]),
    'zz-gbk.log': gbkBytes('2026-12-31 连接数据库成功\n'),
    'zz-nodata.log': Uint8Array.from({ length: 4096 }, (_, i) => (((i * 37 + 11) % 128) << 1) | 1), // 全是奇数字节：没有 NUL 的二进制
  }
  const esc = (s) => JSON.stringify(s).replace(/\ufeff/g, '\\ufeff').replace(/\ufffd/g, '\\ufffd')
  const DOC = "document.querySelector('.mdn-doc')"
  // 标题渲染出来、正文在、没有解不了的字符（U+FFFD）
  const readable = () => cdp.waitFor(`(${DOC}?.querySelector('h1')?.textContent || '').endsWith('项目说明') && (${DOC}?.textContent || '').includes('这是一个用记事本保存的中文文档。') && !${DOC}?.textContent.includes('\\ufffd')`, 15000)
  const shown = async () => `text=${esc((await text('.mdn-doc')).slice(0, 36))}`
  // 编辑键起初是隐藏的，可编辑性定下来才显示：等它显示再读状态
  const EDIT = 'document.querySelector("[data-act=edit]")'
  const editShown = (disabled) => cdp.waitFor(`!${EDIT}.hidden && ${EDIT}.disabled === ${disabled}`, 10000)
  const notEditable = async () => (await editShown(true)) && /不是 UTF-8/.test(await cdp.evaluate(`${EDIT}.title`))
  const fileExpr = (name) => `new File([Uint8Array.from(${JSON.stringify([...encFiles[name]])})], ${JSON.stringify(name)})`
  for (const [name, bytes] of Object.entries(encFiles)) writeFileSync(join(site, name), bytes)
  try {
    await go(siteUrl + 'zz-gbk.md')
    check('GBK 文件（记事本的「ANSI」）打开：标题与正文可读', await readable(), await shown())
    check('GBK 文件仍不能就地编辑（保存会把它改写成 UTF-8）', await notEditable(), await cdp.evaluate(`${EDIT}.title`))
    await go(siteUrl + 'zz-utf16.txt')
    check('UTF-16 文件（记事本的「Unicode」）打开：标题与正文可读', await readable(), await shown())
    await go(siteUrl + 'zz-bom.md')
    // BOM 若留在文本里，第一行的 # 就不在行首，不成其为标题：标题渲染出来即 BOM 没有显示
    check('带 BOM 的 UTF-8 照常可读：BOM 不显示，可以编辑', (await readable()) && (await editShown(false)), await shown())
    // 从目录树页内打开（「眼睛」开着才列 .log）
    await open(siteUrl + 'a.md')
    await clickLabel('[data-tool=allfiles]')
    await cdp.waitFor('document.querySelector("[data-tool=allfiles]").classList.contains("is-on")', 10000)
    await clickLabel('[data-tool=refresh]'); await hasFile('zz-gbk.log')
    await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/zz-gbk.log"]')
    check('GBK 的 .log：源码视图可读，不再提示「二进制文件」', await cdp.waitFor('!!document.querySelector(".mdn-src") && (document.querySelector(".mdn-src").textContent || "").includes("连接数据库成功")', 15000) && (await count('.mdn-notice')) === 0, `notice=${esc(await text('.mdn-notice'))}`)
    await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/zz-nodata.log"]')
    check('没有 NUL 的二进制文件：仍提示「二进制文件」', await cdp.waitFor('/二进制文件/.test(document.querySelector(".mdn-notice")?.textContent || "")', 15000), esc(await text('.mdn-notice')))
    for (const name of ['zz-gbk.md', 'zz-utf16.txt']) {
      await cdp.navigate(`chrome-extension://${extId}/viewer/viewer.html`)
      await cdp.waitFor('!!document.querySelector(".mdn-drop-hint")', 10000)
      await cdp.evaluate(`(() => { const dt = new DataTransfer(); dt.items.add(${fileExpr(name)}); document.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })) })()`)
      check(`拖到查看器的 ${name}：可读`, await readable(), await shown())
    }
    // 弹窗的「打开本地文件」把文本存进 storage 再开查看器页：截下要开的地址，用当前标签页打开
    for (const name of ['zz-gbk.md', 'zz-utf16.txt']) {
      await cdp.navigate(`chrome-extension://${extId}/popup/popup.html`)
      await cdp.waitFor('!!document.querySelector(".mdn-set-actions input[type=file]")', 10000)
      await cdp.evaluate(`(() => { chrome.tabs.create = (o) => { window.__mdnOpened = o.url }; const input = document.querySelector('.mdn-set-actions input[type=file]'); const dt = new DataTransfer(); dt.items.add(${fileExpr(name)}); input.files = dt.files; input.dispatchEvent(new Event('change')) })()`)
      await cdp.waitFor('typeof window.__mdnOpened === "string"', 10000)
      await cdp.navigate(await cdp.evaluate('window.__mdnOpened'))
      check(`弹窗「打开本地文件」选 ${name}：可读`, await readable(), await shown())
    }
  } finally {
    for (const name of Object.keys(encFiles)) rmSync(join(site, name), { force: true })
    await open(siteUrl + 'a.md') // 回到测试站点；「眼睛」关回去，后面的用例按它关着来写
    if (await cdp.evaluate('document.querySelector("[data-tool=allfiles]").classList.contains("is-on")')) await clickLabel('[data-tool=allfiles]')
  }

  // 15. 关闭「txt 按 Markdown 渲染」：页内打开的 txt 显示源码（这个设置变化会让页面整页重载，所以放在最后）
  log('--- renderTxt off')
  const setRenderTxt = (on) => cdp.evaluateInIsolated(extId, `(async () => { const s = (await chrome.storage.sync.get('settings')).settings || {}; await chrome.storage.sync.set({ settings: { ...s, renderTxt: ${on} } }); return 'ok' })()`)
  const reloaded = async () => { await cdp.evaluate('window.__mdnBeforeReload = 1'); await sleep(50); return cdp.waitFor('!window.__mdnBeforeReload && !!document.querySelector(".mdn-tree .mdn-node")', 15000) }
  await open(siteUrl + 'a.md')
  await setRenderTxt(false)
  await reloaded()
  await clickLabel('[data-tool=allfiles]'); await hasFile('notes.txt') // 设置关闭后 txt 不算 Markdown 类文件，开着「眼睛」才列出
  await clickLabel('.mdn-tree .mdn-node.is-file .mdn-label[href$="/notes.txt"]')
  check('关闭「txt 按 Markdown 渲染」后，页内打开的 txt 显示源码', await cdp.waitFor('!!document.querySelector(".mdn-src") && !document.querySelector(".mdn-doc strong")', 10000))
  await setRenderTxt(true)
  await reloaded()
} catch (e) {
  fail++
  console.log('FAIL exception:', e.stack || e)
} finally {
  for (const f of zzFiles) rmSync(f, { force: true })
  cdp?.close()
  await page.close()
  server.close()
}
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
