// 内容脚本主包：由后台按需注入（loader 判断页面类型后请求），负责页面接管、页内切换、各类文件的展示与就地编辑
import { loadSettings, saveSettings } from '../shared/settings.js'
import { detectKind } from '../shared/detect.js'
import { createRenderer } from './render.js'
import { createSidebar } from './sidebar.js'
import { createDocView, setHtml } from './view.js'
import { bgInject, bgRead, bgBinary, bgList } from '../shared/bg.js'
import { parseListing } from '../shared/listing.js'
import { t } from '../shared/i18n.js'
import { editableText } from '../shared/text-edit.js'
import { copyText } from '../shared/clipboard.js'
import { getDraft, startDraft, endDraft, draftAt, rebaseDraft, markConflict, isDirty, hasDirtyDraft } from './drafts.js'
import { canCreateFolder as canWriteRoot, rootHandle, writeText } from './fs.js'
import { dirname, parentDir, fileName, escapeHtml, formatSize, formatTime, fileKind, looksBinary, extOf, routeHash, parseHash, decodeSafe, inRoot } from '../shared/util.js'

const ready = () => (document.readyState === 'complete' ? null : new Promise((r) => addEventListener('load', r, { once: true })))
const isMdFile = (e) => /\.(md|markdown|mdown|mkd|mkdn)$/i.test(e.url)
const EDIT_MAX = 256 * 1024 // 编辑器承载的上限（同 pi-web）
const isGitPath = (url) => /\/\.git\//i.test(url.split(/[?#]/)[0])

// KaTeX / Mermaid / mammoth（DOCX）：按需把扩展自带脚本注入本页的隔离环境（与内容脚本同一个 world）
const once = (fn) => { let p; return () => (p ??= fn()) }
const loadKatex = once(async () => {
  if (globalThis.katex) return true
  const link = document.createElement('link')
  link.rel = 'stylesheet'
  link.href = chrome.runtime.getURL('vendor/katex/katex.min.css')
  document.head.append(link)
  const r = await bgInject(['vendor/katex/katex.min.js'])
  return r.ok && !!globalThis.katex
})
const loadMermaid = once(async () => {
  if (globalThis.mermaid) return true
  const r = await bgInject(['vendor/mermaid/mermaid.min.js'])
  return r.ok && !!globalThis.mermaid
})
const loadMammoth = once(async () => {
  if (globalThis.mammoth) return true
  const r = await bgInject(['vendor/mammoth/mammoth.browser.min.js'])
  return r.ok && !!globalThis.mammoth
})

async function readSource() {
  const pre = document.querySelector('body > pre') || document.querySelector('pre')
  if (pre && document.contentType !== 'text/html') return pre.textContent
  const r = await bgRead(location.href)
  return r.ok ? r.text : (pre?.textContent || '')
}
// 整页跳转（读不到文件等页内无法处理的情况）
const navigateTo = (url) => { const a = document.createElement('a'); a.href = url; document.body.append(a); a.click(); a.remove() }

async function boot() {
  if (document.getElementById('mdn')) return
  const kind = detectKind()
  if (kind === 'other') return
  let settings = await loadSettings()
  if (kind === 'txt' && !settings.renderTxt) return
  if (kind === 'folder' ? !settings.renderFolder : !settings.enabled) return
  await ready()
  history.scrollRestoration = 'manual'

  // 整页打开（地址栏、F5、新标签页）：根目录 = 地址栏文件所在目录（目录页为该目录），页内切换与会话中改根都不改变它
  // file:// 页面改不了地址栏路径：页内切换后的当前文件记在 # 里（hash 路由），F5 据此还原
  const route = parseHash(location.hash)
  const pageUrl = location.href.split('#')[0]
  const pageDir = dirname(pageUrl)
  const dir = route.url && !route.url.startsWith(pageDir) ? dirname(route.url) : pageDir
  const store = {
    load: () => { try { return JSON.parse(sessionStorage.getItem('mdn:tree') || 'null') } catch { return null } },
    save: (s) => { try { const j = JSON.stringify(s); sessionStorage.setItem('mdn:tree', j.length > 2e6 ? JSON.stringify({ root: s.root, expanded: s.expanded }) : j) } catch {} },
  }
  let currentUrl = route.url || pageUrl
  let shown = kind === 'folder' && !route.url ? 'folder' : 'doc' // folder：正文是目录索引页
  let page = null // 当前正文：{ url, kind, mode, text, sha256, editBlock, size }（后四项供编辑）
  let folderUrl = dir // 当前显示的目录索引页（设置变化时可重绘）
  const sidebar = createSidebar({
    getSettings: () => settings, root: dir, store, current: currentUrl,
    openFile: (url) => openUrl(url), openFolder: (url) => openUrl(url),
    setHeading, onRootChange: () => view.refreshTitle(), onEntryMoved, onEntryDeleted,
  })
  const view = createDocView({ renderer: createRenderer({ loadKatex }), loadMermaid, sidebar, onEdit: startEditing, onEditAct: editAct, onMode: setMode })
  document.body.className = 'mdn-body'
  document.body.replaceChildren(view.el)
  view.applySettings(settings)

  // ---------- 地址栏：http(s) 用 pushState；file:// 只能改 #，用 hash 路由，滚动位置按 hash 另记 ----------
  const scrollMemo = new Map()
  function pushUrl(url) {
    const y = view.main.scrollTop
    if (location.protocol === 'file:') { scrollMemo.set(location.hash, y); location.hash = routeHash(url); return }
    history.replaceState({ ...history.state, mdnScroll: y }, '')
    history.pushState({ mdnUrl: url }, '', url)
  }
  // 大纲与文内锚点：只替换当前历史项的 #
  function setHeading(id) {
    const h = location.protocol === 'file:' ? routeHash(currentUrl + '#' + encodeURIComponent(id)) : '#' + encodeURIComponent(id)
    try { history.replaceState(history.state, '', h) } catch { location.replace(h) }
    view.scrollToHeading(id)
  }
  const withFrag = (url, { heading = '', q = '' } = {}) => url + (heading ? '#' + encodeURIComponent(heading) : q ? '#mdn-q=' + encodeURIComponent(q) : '')
  function onHistory(ev) {
    const r = parseHash(location.hash)
    const target = r.url || location.href.split('#')[0]
    if (target === currentUrl) { if (r.heading) view.scrollToHeading(r.heading); return }
    // scroll：历史导航要恢复的滚动位置，没有记录就不传
    const scroll = location.protocol === 'file:' ? scrollMemo.get(location.hash) : ev.state?.mdnScroll
    openUrl(withFrag(target, r), { push: false, scroll })
  }
  addEventListener('popstate', onHistory)
  addEventListener('hashchange', onHistory)

  // ---------- 页内切换：读文件 → 渲染完成后一次性替换正文 → 更新地址，整页不刷新 ----------
  // scroll 为 null 时地址所指的标题或搜索高亮决定位置（render() 已滚到），否则滚到 scroll
  async function openUrl(url, { push = true, scroll = null, keepScroll = false } = {}) {
    const target = url.split('#')[0]
    currentUrl = target
    shown = target.endsWith('/') ? 'folder' : 'doc'
    if (push) pushUrl(url)
    if (!target.startsWith(sidebar.getRoot())) await sidebar.setRoot(dirname(target))
    if (target !== currentUrl) return // 换根期间已切到别的文件
    if (target.endsWith('/')) await renderFolder(target)
    else if (fileKind(target) === 'md' || (fileKind(target) === 'txt' && settings.renderTxt)) await showMarkdown(target, { keepScroll })
    else await showFile(target, fileKind(target))
    if (target !== currentUrl) return // 读取期间已切到别的文件：后面的滚动与高亮也不做
    const frag = parseHash(location.protocol === 'file:' ? routeHash(url) : '#' + (url.split('#')[1] || ''))
    if (scroll != null || !(frag.q || (frag.heading && view.doc.getElementById(frag.heading)))) view.main.scrollTop = scroll ?? 0
    await sidebar.reveal(target)
  }
  const editInfo = (r) => ({ text: r.text, sha256: r.sha256, editBlock: r.editBlock, size: r.size })
  async function showMarkdown(url, { keepScroll = false } = {}) {
    const r = await bgRead(url)
    if (url !== currentUrl) return // 读取期间已切到别的文件
    if (!r.ok) return navigateTo(url)
    page = { url, kind: fileKind(url), mode: 'render', ...editInfo(r) }
    await view.render(r.text, { keepScroll, title: fileName(url) || url, baseUrl: url, truncated: r.truncated })
    view.setEditable(editability())
    await resumeEditing()
  }
  // 非 Markdown 文件（同 pi-web）：图片 / 音频 / 视频直接显示，PDF 用浏览器阅读器，HTML 源码或沙箱预览，
  // DOCX 转 HTML；其余读文本：二进制给出提示，文本按源码高亮
  async function showFile(url, k) {
    const mode = page?.url === url && page.mode ? page.mode : 'source'
    page = { url, kind: k, mode }
    view.setEditable(null)
    if (k === 'image' || k === 'audio' || k === 'video') return view.showMedia(k, url, { meta: extOf(url) || k, title: fileName(url) })
    if (k === 'pdf') return view.showFrame(url, { meta: 'pdf', title: fileName(url) })
    if (k === 'html' && mode === 'preview') return view.showFrame(url, { sandbox: true, meta: 'html', modes: ['preview', 'source'], mode, title: fileName(url) })
    if (k === 'docx') return showDocx(url)
    const r = await bgRead(url)
    if (url !== currentUrl) return // 读取期间已切到别的文件
    if (!r.ok) return navigateTo(url)
    if (looksBinary(r.text)) return view.showNotice(t('ui_binary_no_preview'), { url, href: url, label: t('ui_open'), meta: `binary · ${formatSize(r.size)}${r.truncated ? '+' : ''}`, title: fileName(url) })
    Object.assign(page, editInfo(r))
    view.showSource(r.text, { url, lang: extOf(url), modes: k === 'html' ? ['preview', 'source'] : null, mode: 'source', title: fileName(url), truncated: r.truncated })
    view.setEditable(editability())
    await resumeEditing()
  }
  async function showDocx(url) {
    const fail = (msg) => view.showNotice(msg, { url, href: url, label: t('ui_open'), meta: 'docx', title: fileName(url) })
    const r = await bgBinary(url)
    if (!r.ok) return fail(`${t('ui_preview_failed')}：${r.error || ''}`)
    if (r.truncated) return fail(t('ui_docx_too_large'))
    const bytes = Uint8Array.from(atob(r.b64), (c) => c.charCodeAt(0))
    try {
      if (!(await loadMammoth())) throw new Error('mammoth unavailable')
      const { value } = await globalThis.mammoth.convertToHtml({ arrayBuffer: bytes.buffer })
      view.showHtml(value, { url, meta: `docx · ${formatSize(r.size)}`, title: fileName(url) })
    } catch (e) { fail(`${t('ui_preview_failed')}：${String(e.message || e)}`) }
  }
  // 标题栏「渲染 / 源码 / 预览」：Markdown 走持久化设置（storage.onChanged 后重绘），其余只影响当前页；「取消 / 保存」属于编辑
  function setMode(mode) {
    if (mode === 'cancel') return cancelEditing()
    if (mode === 'save') return saveDraft()
    if (!page) return
    if (page.kind === 'md' || page.kind === 'txt') return saveSettings({ raw: mode === 'source' }).catch(() => {})
    page.mode = mode
    return showFile(page.url, page.kind)
  }

  // ---------- 就地编辑（同 pi-web ADR 0009）----------
  // 可编辑：本地目录中的 UTF-8 文本、单一换行风格、不超过 256 KiB、不在 .git 里；http(s) 文件不提供
  function editability() {
    const p = page
    if (!p || location.protocol !== 'file:' || !p.sha256 || !canWriteRoot(sidebar.getRoot()) || !inRoot(p.url, sidebar.getRoot()) || isGitPath(p.url)) return { editable: false, reason: 'access' }
    if (p.editBlock === 'size' || p.size > EDIT_MAX) return { editable: false, reason: 'size' }
    if (p.editBlock) return { editable: false, reason: p.editBlock }
    return { editable: true }
  }
  // 点「编辑」：先取得根目录写授权（首次弹对话框，需在用户手势里），再以当前文本开始编辑稿
  async function startEditing() {
    const p = page
    if (!p || p.text == null || view.isEditing()) return // 空文件有文本（空串），可以编辑
    try { await rootHandle(sidebar.getRoot(), { pick: true }) } catch (e) {
      if (e?.message !== 'aborted') sidebar.showStatus(t(e?.message === 'mismatch' ? 'ui_new_folder_mismatch' : 'ui_new_folder_denied'))
      return
    }
    const text = editableText(p.text)
    const draft = startDraft(p.url, { text, base: p.sha256, returnMode: p.mode })
    view.showEditor({ url: p.url, draft, text, wrap: settings.codeWrap, focus: true })
  }
  // 打开的文件还有未结束的编辑稿：继续编辑；磁盘上的文件已不是编辑开始时那份则提示
  function resumeEditing() {
    const d = getDraft(page.url)
    if (!d) return
    if (page.sha256 && page.sha256 !== d.base) d.conflict = true
    view.showEditor({ url: page.url, draft: d, text: d.text, wrap: settings.codeWrap, focus: false })
    view.setEditState({ dirty: isDirty(d), changedOnDisk: d.conflict })
  }
  // 结束编辑：丢弃编辑稿，按编辑前的模式重新显示（重新读盘）
  async function finishEditing() {
    const returnMode = getDraft(page.url)?.returnMode
    endDraft(page.url)
    view.endEdit()
    if (returnMode) {
      page.mode = returnMode
      if (page.kind === 'md' || page.kind === 'txt') await showMarkdown(page.url)
      else await showFile(page.url, page.kind)
    }
    if (movedPath) return jumpToMovedPath() // 地址栏里的路径已被重命名：编辑结束了，可以整页跳过去
  }
  const confirmDiscard = () => { const d = getDraft(page.url); return !isDirty(d) || confirm(t('ui_discard_edit', fileName(page.url) || page.url)) }
  async function cancelEditing() {
    if (confirmDiscard()) await finishEditing()
  }
  let saving = false
  async function saveDraft() {
    const p = page, d = getDraft(p.url)
    if (!d || saving) return
    if (!isDirty(d) && !d.conflict) return finishEditing() // 没有改动：保存即完成，不写盘
    const { text, base, revision } = d
    saving = true
    view.setEditState({ saving: true, saveError: '' })
    try {
      let result
      try { result = await writeText(sidebar.getRoot(), p.url, text, base) } catch (e) { result = { error: String(e.message || e) } }
      if (result.conflict) { markConflict(p.url, revision); return view.setEditState({ changedOnDisk: true }) }
      if (result.error) { if (draftAt(p.url, revision)) view.setEditState({ saveError: result.error }); return }
      sidebar.forgetText(p.url) // 磁盘上的文本变了：搜索不能再命中旧内容
      const after = draftAt(p.url, revision)
      if (!after) return // 保存期间已取消并重开：不动新的编辑稿
      if (after.text === text) return finishEditing() // 保存期间没有新输入：编辑结束
      rebaseDraft(p.url, revision, text, result.sha256) // 保存期间有输入：从已保存的文本继续
      view.setEditState({ dirty: true })
    } finally {
      saving = false
      view.setEditState({ saving: false })
    }
  }
  // 输入时同步「有未保存改动」状态
  view.doc.addEventListener('input', (ev) => { if (view.isEditing() && ev.target.classList.contains('mdn-editor')) view.setEditState({ dirty: isDirty(getDraft(page.url)) }) })
  // 提示条：复制编辑稿文本；重新载入（丢弃编辑稿，从磁盘现状重新开始，先询问）
  async function editAct(a) {
    const p = page, d = getDraft(p.url)
    if (!d) return
    if (a === 'copy') return view.setEditState({ copied: await copyText(d.text) })
    if (a !== 'reload' || !confirmDiscard()) return
    const { revision, text } = d
    const r = await bgRead(p.url)
    if (!r.ok || draftAt(p.url, revision)?.text !== text) return // 读取期间又有输入或读失败：编辑稿保持原样
    Object.assign(p, editInfo(r))
    if (!editability().editable) return finishEditing()
    const next = startDraft(p.url, { text: editableText(r.text), base: r.sha256, returnMode: d.returnMode })
    view.showEditor({ url: p.url, draft: next, text: next.text, wrap: settings.codeWrap, focus: true })
  }

  // file:// 页面改不了地址栏里的路径：地址栏里的文件（或它所在的目录）被重命名后，F5 打开的是旧路径。只有整页跳到新路径才改得过来
  let movedPath = ''
  // 目录树里重命名了条目：当前文件在其中，地址（含 file:// 的 hash 路由）与标题栏路径跟着改
  function onEntryMoved(from, to) {
    const inside = (u) => u === from || u.startsWith(from.endsWith('/') ? from : from + '/')
    if (inside(currentUrl)) {
      currentUrl = to + currentUrl.slice(from.length)
      if (page) page.url = currentUrl
      const h = parseHash(location.hash)
      const frag = h.heading ? '#' + encodeURIComponent(h.heading) : ''
      try { history.replaceState(history.state, '', location.protocol === 'file:' ? routeHash(currentUrl + frag) : currentUrl + frag) } catch {}
      view.setTitle({ url: currentUrl })
    }
    const base = movedPath || (location.protocol === 'file:' ? pageUrl : '')
    if (!base || !inside(base)) return
    movedPath = to + base.slice(from.length)
    if (movedPath === pageUrl) movedPath = '' // 改回原名（撤销）：地址栏里的路径又在了，不用跳
    else jumpToMovedPath()
  }
  // 整页跳到改名后的路径。编辑稿只在内存里：有未保存的编辑稿时先不跳，等编辑结束（finishEditing）再跳。
  // 跳之前让目录树重新读取：下一页的目录树来自标签页记忆，不重读会留着旧名字
  async function jumpToMovedPath() {
    if (hasDirtyDraft()) return
    await sidebar.refreshTree()
    if (movedPath && !hasDirtyDraft()) location.replace(movedPath + location.hash)
  }
  // 删除的是当前文件（或其所在目录）：回到上级目录页
  function onEntryDeleted(url) {
    if (movedPath && (movedPath === url || movedPath.startsWith(url.endsWith('/') ? url : url + '/'))) movedPath = '' // 要跳过去的路径没了
    if (currentUrl === url || currentUrl.startsWith(url.endsWith('/') ? url : url + '/')) return openUrl(url.endsWith('/') ? parentDir(url) : dirname(url))
  }

  // 正文与目录索引页里的链接：锚点改 #；md/txt、目录、file:// 下的文件和索引页里的任何文件页内打开，http(s) 正文里的其他链接按网页跳转
  view.doc.addEventListener('click', (ev) => {
    const a = ev.target.closest('a[href]')
    if (!a || a.target || ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.detail >= 2) return
    const href = a.getAttribute('href')
    if (!href) return
    if (href.startsWith('#')) { ev.preventDefault(); setHeading(decodeSafe(href.slice(1))); return }
    let url
    try { url = new URL(href, currentUrl || document.baseURI).href } catch { return }
    if (!/^(file|https?):/.test(url)) return
    const k = fileKind(url)
    const inPage = url.endsWith('/') || k === 'md' || (settings.renderTxt && k === 'txt') || location.protocol === 'file:' || !!a.closest('.mdn-folder')
    if (!inPage) return
    ev.preventDefault()
    openUrl(url)
  })

  let timer = null
  const apply = async (s) => {
    const reloadKeys = ['enabled', 'renderFolder', 'renderTxt']
    if (reloadKeys.some((k) => s[k] !== settings[k])) return location.reload()
    const wasTheme = settings.theme, wasMs = s.refreshMs, wasAuto = s.autoRefresh
    const relist = s.showAllFiles !== settings.showAllFiles
    settings = s
    view.applySettings(s)
    if (wasTheme !== s.theme) view.refreshTheme()
    if (wasAuto !== s.autoRefresh || wasMs !== s.refreshMs) startRefresh()
    if (relist) sidebar.refreshTree() // 「眼睛」与隐藏文件设置改变目录树的过滤
    if (shown === 'folder') await renderFolder()
    else if ((page?.kind === 'md' || page?.kind === 'txt') && !view.isEditing()) await view.rerender({ keepScroll: true })
  }
  chrome.storage.onChanged.addListener((chg, area) => { if (area === 'sync' && chg.settings) apply(chg.settings.newValue) })

  sidebar.init()
  if (route.url) await openUrl(withFrag(route.url, route), { push: false })
  else if (kind === 'folder') await renderFolder()
  else await showMarkdown(pageUrl)
  startRefresh()

  // 目录索引页
  async function renderFolder(target = folderUrl) {
    folderUrl = target
    page = { url: target, kind: 'folder', mode: '' }
    shown = 'folder'
    view.endEdit() // 删除的可能是正在编辑的文件：目录页不能带着编辑状态
    view.setReadNotice('')
    view.setEditable(null)
    view.doc.replaceChildren(Object.assign(document.createElement('p'), { className: 'mdn-tree-empty', textContent: t('ui_loading') }))
    const r = await bgList(target)
    const all = r.ok ? parseListing(r.html, target) : []
    const entries = all
      .filter((e) => settings.showAllFiles || !/^\./.test(e.name))
      .sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name, 'zh', { numeric: true })))
    const parent = parentDir(target)
    const rows = entries.map((e) => `<tr><td><a class="mdn-fname${e.isDir ? ' is-dir' : ''}${isMdFile(e) ? ' is-md' : ''}" href="${escapeHtml(e.url)}">${escapeHtml(e.name)}${e.isDir ? '/' : ''}</a></td><td class="mdn-fsize">${formatSize(e.size)}</td><td class="mdn-fdate">${formatTime(e.mtime)}</td></tr>`).join('')
    setHtml(view.doc, `<h1 class="mdn-folder-title">${escapeHtml(fileName(target.slice(0, -1)) || target)}</h1>` +
      (r.ok ? '' : `<p class="mdn-error">${escapeHtml(r.error)}</p>`) +
      `<table class="mdn-folder">${parent ? `<tr class="is-parent"><td><a href="${parent}">../</a></td><td></td><td></td></tr>` : ''}${rows || `<tr><td class="mdn-tree-empty">${t('ui_empty_dir')}</td></tr>`}</table>`)
    document.title = fileName(target.slice(0, -1)) || target
    view.setTitle({ url: target, meta: `${t('ui_type_folder')} · ${entries.length}`, modes: null, mode: '' })
    sidebar.setHeadings([], view.doc, view.main)
  }
  // 文件变化自动刷新；编辑中只盯磁盘是否变过（变过就提示，不重绘，保存时也会再比对一次）
  function startRefresh() {
    clearInterval(timer)
    timer = null
    if (!settings.autoRefresh) return
    timer = setInterval(async () => {
      if (shown !== 'doc' || !page) return
      const d = getDraft(currentUrl)
      if (d && view.isEditing()) {
        const r = await bgRead(currentUrl)
        if (r.ok && r.sha256 !== d.base && !d.conflict) { d.conflict = true; view.setEditState({ changedOnDisk: true }) }
        return
      }
      if (page.kind !== 'md' && page.kind !== 'txt') return
      const url = currentUrl
      const r = await bgRead(url)
      if (url !== currentUrl || !r.ok || r.text.replace(/\r\n?/g, '\n') === view.getSource()) return // 读取期间已切到别的文件，或磁盘上没有变化
      Object.assign(page, editInfo(r)) // 编辑基于磁盘上的现状：文本、哈希、能否编辑随重绘一起更新
      view.setEditable(editability())
      await view.render(r.text, { keepScroll: true, title: fileName(url), baseUrl: url })
    }, settings.refreshMs)
  }
}
boot().catch((e) => console.error('[MD Nav]', e))
