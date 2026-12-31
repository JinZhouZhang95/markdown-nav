// 侧栏：文件夹目录树（根目录固定、懒加载、状态按标签页记忆）+ 大纲 + 全文搜索
// 头部仿 pi-web 的「文件」区：左侧标签，右侧方形按键（新建文件夹 / 刷新 / 显示全部文件 / 搜索），下接根目录地址栏
// 树的行有 ⋯ 与右键菜单（复制绝对路径 / 重命名 / 新建文件夹 / 删除），同 pi-web 的文件树
import { bgList, bgRead } from '../shared/bg.js'
import { saveSettings } from '../shared/settings.js'
import { parseListing } from '../shared/listing.js'
import { collectSearchFiles, searchHits, SEARCH_FILE_LIMIT, MATCH_LIMIT } from '../shared/search.js'
import { buildToc } from '../shared/toc.js'
import { t } from '../shared/i18n.js'
import DOMPurify from 'dompurify'
import { PURIFY } from '../shared/sanitize.js'
import { icon } from './icons.js'
import { openMenu, openQuestion } from './menu.js'
import { canCreateFolder, createFolder, rootHandle, validFolderName, moveEntry, removeEntry } from './fs.js'
import { moveDraft, dropDrafts } from './drafts.js'
import { copyText } from '../shared/clipboard.js'
import { dirname, parentDir, fileName, escapeHtml, isMdUrl, isTxtUrl, decodeSafe, toDirUrl, displayPath } from '../shared/util.js'

const RESULT_LIMIT = 200
const FS_MSG = { mismatch: 'ui_new_folder_mismatch', denied: 'ui_new_folder_denied', unsupported: 'ui_new_folder_unsupported' }
// 所有侧栏 HTML 先经 DOMPurify 再挂到 DOM（不使用 innerHTML）
const setHtml = (el, html) => el.replaceChildren(DOMPurify.sanitize(html, { ...PURIFY, RETURN_DOM_FRAGMENT: true }))
const errMsg = (e) => (FS_MSG[e?.message] ? t(FS_MSG[e.message]) : String(e?.message || e))
// 条目所在目录：目录 URL 以 / 结尾，dirname 会返回自身，需用 parentDir
const parentOf = (u) => (u.endsWith('/') ? parentDir(u) : dirname(u))

// store（可选）：{ load(): saved|null, save(state) }，用于切换文件时保留根目录与展开状态
// openFile / openFolder（可选）：(url) => Promise，页内切换；缺省时走链接默认跳转
// setHeading（可选）：(id) => void，点击大纲时更新地址栏 #；onRootChange（可选）：根目录变化后通知（标题栏相对路径要重算）
// onEntryMoved / onEntryDeleted（可选）：(from, to) / (url)，重命名或删除了目录树里的条目
export function createSidebar({ getSettings, current, root, store = null, openFile = null, openFolder = null, setHeading = null, onRootChange = null, onEntryMoved = null, onEntryDeleted = null }) {
  const el = document.createElement('aside')
  el.id = 'mdn-side'
  el.className = 'mdn-side'
  setHtml(el, `
    <div class="mdn-side-head">
      <div class="mdn-head-row">
        <div class="mdn-tabs">
          <button type="button" class="mdn-tab is-active" data-tab="folder"></button>
          <button type="button" class="mdn-tab" data-tab="outline"></button>
        </div>
        <div class="mdn-keys">
          <button type="button" class="mdn-tool" data-tool="newfolder">${icon('folderPlus', 13)}</button>
          <button type="button" class="mdn-tool" data-tool="refresh">${icon('refresh', 13)}</button>
          <button type="button" class="mdn-tool" data-tool="allfiles">${icon('eye', 13)}</button>
          <button type="button" class="mdn-tool" data-tool="search">${icon('search', 13)}</button>
        </div>
      </div>
      <div class="mdn-rootbar">
        <input type="text" class="mdn-root-input" spellcheck="false" autocomplete="off">
        <button type="button" class="mdn-tool" data-tool="up">${icon('up')}</button>
      </div>
      <div class="mdn-search-row" hidden>${icon('search', 12)}<input type="search" class="mdn-search" placeholder="" spellcheck="false"><button type="button" class="mdn-search-clear" hidden>${icon('close', 10)}</button></div>
      <div class="mdn-search-hint" role="status" hidden></div>
    </div>
    <div class="mdn-side-body">
      <div class="mdn-panel" data-panel="folder">
        <div class="mdn-tree-status" hidden></div>
        <ul class="mdn-tree"></ul>
      </div>
      <div class="mdn-panel" data-panel="outline" hidden><nav class="mdn-outline"></nav></div>
      <div class="mdn-panel" data-panel="results" hidden></div>
    </div>
    <div class="mdn-resize" title=""></div>`)
  const $ = (s) => el.querySelector(s)
  const tree = $('.mdn-tree'), status = $('.mdn-tree-status'), rootInput = $('.mdn-root-input')
  const tools = Object.fromEntries([...el.querySelectorAll('.mdn-tool')].map((b) => [b.dataset.tool, b]))
  const outline = $('.mdn-outline'), results = $('[data-panel=results]')
  const searchRow = $('.mdn-search-row'), search = $('.mdn-search'), searchClear = $('.mdn-search-clear')
  const searchHint = $('.mdn-search-hint')
  const tabs = [...el.querySelectorAll('.mdn-tab')], panels = [...el.querySelectorAll('.mdn-panel')]
  $('[data-tab=folder]').textContent = t('ui_tab_folder')
  $('[data-tab=outline]').textContent = t('ui_tab_outline')
  search.placeholder = t('ui_search_placeholder')
  searchHint.textContent = t('ui_search_short')
  tools.up.title = t('ui_up')
  tools.refresh.title = t('ui_refresh')
  tools.newfolder.title = t('ui_new_folder')
  tools.allfiles.title = t('ui_show_all_files')
  tools.search.title = t('ui_search')
  searchClear.title = t('ui_clear_search')
  rootInput.title = t('ui_root_input_hint')
  $('.mdn-resize').title = t('ui_resize')

  const saved = store?.load()
  const state = {
    root,
    current,
    expanded: new Set(saved?.root === root ? saved.expanded : []),
    children: new Map(Object.entries(saved?.root === root ? saved.children : {})),
    cache: new Map(), textCache: new Map(), tab: 'folder', lastTab: 'folder', headings: [], article: null, scroller: null, searchId: 0,
    searchOpen: false,
    creatingIn: null, newName: '', // 新建文件夹：在该目录（根或子目录）的列表顶显示内联输入框；重绘时保留已输入的名字
    renaming: null, // 重命名：该条目的名字换成内联输入框
  }
  const persist = () => store?.save({ root: state.root, expanded: [...state.expanded], children: Object.fromEntries(state.children) })
  // 条目只从已读取的目录列表里找：F5 后列表从标签页记忆还原，没有重新读取
  const entryOf = (url) => state.children.get(parentOf(url))?.find((e) => e.url === url)
  let rendering = false

  // ---------- 目录读取 ----------
  const isHidden = (name) => /^\./.test(name)
  const isMdLike = (e) => isMdUrl(e.url) || (getSettings().renderTxt && isTxtUrl(e.url))
  async function listDir(url) {
    if (!state.cache.has(url)) {
      const showAll = getSettings().showAllFiles
      state.cache.set(url, bgList(url).then((r) => {
        if (!r.ok) throw new Error(r.error || 'list failed')
        // 「眼睛」关着：只列目录与 Markdown/txt，隐藏项（. 开头）不列；开着：全部列出，隐藏项标记出来（显示时变淡）
        return parseListing(r.html, url)
          .filter((e) => (showAll || (!isHidden(e.name) && (e.isDir || isMdLike(e)))))
          .map((e) => (isHidden(e.name) ? { ...e, hidden: true } : e))
          .sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name, 'zh', { numeric: true })))
      }))
      state.cache.get(url).catch(() => state.cache.delete(url))
    }
    return state.cache.get(url)
  }
  async function readFile(url) {
    if (!state.textCache.has(url)) {
      state.textCache.set(url, bgRead(url).then((r) => {
        if (!r.ok) throw new Error(r.error || 'read failed')
        return r.text
      }))
      state.textCache.get(url).catch(() => state.textCache.delete(url))
    }
    return state.textCache.get(url)
  }
  // 状态行：消息，可带「撤销」（如重命名后）
  function showStatus(msg, { undo = null } = {}) {
    setHtml(status, `<span>${escapeHtml(msg)}</span>${msg && undo ? `<button type="button" class="mdn-status-undo">${escapeHtml(t('ui_undo'))}</button>` : ''}`)
    if (msg && undo) status.querySelector('.mdn-status-undo').addEventListener('click', () => { undo() })
    status.hidden = !msg
  }

  // ---------- 树渲染 ----------
  const dirMark = (open, kids) => {
    if (!open) return ''
    if (kids === undefined) return '<span class="mdn-spin">…</span>'
    if (kids === null) return '<span class="mdn-error" title="failed">✕</span>'
    return ''
  }
  const rowIcon = (e) => `<span class="mdn-row-icon">${icon(e.isDir ? 'folder' : 'file', 13)}</span>`
  const moreBtn = () => `<button type="button" class="mdn-node-tool mdn-more" tabindex="-1" title="${escapeHtml(t('ui_more'))}">${icon('more', 14)}</button>`
  const labelHtml = (e) => state.renaming === e.url
    ? `<input type="text" class="mdn-rename" spellcheck="false" value="${escapeHtml(state.newName || e.name)}"${e.isDir ? ' data-dir="1"' : ''}>`
    : `<a class="mdn-label" href="${escapeHtml(e.url)}"${e.hidden ? ` title="${escapeHtml(displayPath(e.url))}\n${escapeHtml(t('ui_hidden_reason'))}"` : ''}>${escapeHtml(e.name)}</a>`
  const newFolderRow = (dirUrl) => state.creatingIn === dirUrl ? `<li class="mdn-newfolder"><div class="mdn-row"><span class="mdn-twisty-spacer"></span><span class="mdn-row-icon">${icon('folder', 14)}</span><input type="text" class="mdn-newfolder-input" spellcheck="false" value="${escapeHtml(state.newName)}"></div></li>` : ''
  function nodeHtml(e) {
    if (e.isDir) {
      const open = state.expanded.has(e.url)
      const kids = open ? state.children.get(e.url) : undefined // undefined: 未加载/加载中，null: 读取失败
      return `<li class="mdn-node is-dir${open ? ' is-open' : ''}${e.hidden ? ' is-hidden' : ''}" data-url="${escapeHtml(e.url)}"><div class="mdn-row"><button type="button" class="mdn-twisty" tabindex="-1">${icon(open ? 'chevDown' : 'chevRight', 12)}</button>${rowIcon(e)}${labelHtml(e)}<button type="button" class="mdn-node-tool mdn-setroot" tabindex="-1" title="${escapeHtml(t('ui_set_root'))}">⌂</button>${moreBtn()}${dirMark(open, kids)}</div>${open && Array.isArray(kids) ? `<ul class="mdn-children">${newFolderRow(e.url)}${kids.map(nodeHtml).join('')}</ul>` : ''}</li>`
    }
    return `<li class="mdn-node is-file${e.url === state.current ? ' is-current' : ''}${e.hidden ? ' is-hidden' : ''}" data-url="${escapeHtml(e.url)}"><div class="mdn-row"><span class="mdn-twisty-spacer"></span>${rowIcon(e)}${labelHtml(e)}${moreBtn()}</div></li>`
  }
  function renderTree() {
    const kids = state.children.get(state.root)
    rendering = true // 重绘会移除正有焦点的输入框，浏览器此时发的 focusout 不是用户点到了别处：不当作提交
    try {
      setHtml(tree, newFolderRow(state.root) + (kids ? (kids.length ? kids.map(nodeHtml).join('') : `<li class="mdn-tree-empty">${t('ui_empty_dir')}</li>`) : `<li class="mdn-tree-empty">${kids === undefined ? t('ui_loading') : t('ui_list_failed')}</li>`))
      if (state.creatingIn != null && document.activeElement !== $('.mdn-newfolder-input')) { const i = $('.mdn-newfolder-input'); if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length) } }
      if (state.renaming && document.activeElement !== $('.mdn-rename')) { // 重命名：选中不含扩展名的名字（目录选全部），同 pi-web
        const i = $('.mdn-rename')
        if (i) { const dot = i.dataset.dir ? -1 : i.value.lastIndexOf('.'); i.focus(); i.setSelectionRange(0, dot > 0 ? dot : i.value.length) }
      }
    } finally { rendering = false }
    if (document.activeElement !== rootInput) rootInput.value = displayPath(state.root)
    tools.up.disabled = !parentDir(state.root)
    tools.allfiles.classList.toggle('is-on', !!getSettings().showAllFiles)
    tools.newfolder.disabled = !canCreateFolder(state.root)
    tools.newfolder.title = t(tools.newfolder.disabled ? 'ui_new_folder_unsupported' : 'ui_new_folder')
  }
  async function load(url, { quiet = false } = {}) {
    try {
      const kids = await listDir(url)
      state.children.set(url, kids)
    } catch (e) {
      state.children.set(url, null)
      if (!quiet) showStatus(`${t('ui_list_failed')}${e?.message && e.message !== 'timeout' ? '：' + e.message : ''}`)
    }
    persist()
    renderTree()
  }
  async function toggle(url) {
    if (state.expanded.has(url)) state.expanded.delete(url)
    else {
      state.expanded.add(url)
      if (!state.children.has(url)) { renderTree(); await load(url); return }
    }
    persist()
    renderTree()
  }
  tree.addEventListener('click', (ev) => {
    const li = ev.target.closest('.mdn-node')
    if (!li) return
    if (ev.target.closest('.mdn-more')) { ev.preventDefault(); ev.stopPropagation(); openEntryMenu(li.dataset.url, { rect: ev.target.closest('.mdn-more').getBoundingClientRect() }); return }
    if (ev.target.closest('.mdn-setroot')) { ev.preventDefault(); setRootNode(li.dataset.url); return }
    if (li.classList.contains('is-dir')) {
      if (ev.detail >= 2) { // 双击文件夹：页内打开目录索引页（无回调时走链接默认行为）
        if (openFolder) { ev.preventDefault(); openFolder(li.dataset.url) }
        return
      }
      ev.preventDefault() // 单击文件夹：展开/收起
      toggle(li.dataset.url)
      return
    }
    const a = ev.target.closest('a.mdn-label')
    if (a && openFile) { ev.preventDefault(); openFile(a.href) } // 页内切换文件
  })
  tree.addEventListener('contextmenu', (ev) => { // 右键：条目菜单（指针处）
    const li = ev.target.closest('.mdn-node')
    if (!li) return
    ev.preventDefault()
    openEntryMenu(li.dataset.url, { x: ev.clientX, y: ev.clientY })
  })
  // 内联输入框的内容随输入记下，重绘不丢
  tree.addEventListener('input', (ev) => {
    if (ev.target.classList.contains('mdn-newfolder-input')) state.newName = ev.target.value
    else if (ev.target.classList.contains('mdn-rename')) state.newName = ev.target.value
  })

  // ---------- 菜单：复制绝对路径 / 重命名 / 新建文件夹 / 删除（同 pi-web 的文件树菜单） ----------
  function openEntryMenu(url, anchor) {
    const e = entryOf(url)
    if (!e) return
    const items = [{ id: 'copy', label: t('ui_copy_path'), icon: icon('copy'), shortcut: 'C' }]
    if (canCreateFolder(state.root)) { // 没有磁盘写权限（http(s) 根目录）时只有复制路径
      items.push({ separator: true }, { id: 'rename', label: t('ui_rename'), icon: icon('pencil'), shortcut: 'R' })
      if (e.isDir) items.push({ id: 'newfolder', label: t('ui_new_folder'), icon: icon('folderPlus'), shortcut: 'N' })
      items.push({ separator: true }, { id: 'delete', label: `${t('ui_delete')}…`, icon: icon('trash'), shortcut: 'D', danger: true })
    }
    openMenu({ title: e.name, titleFull: displayPath(e.url), ariaLabel: t('ui_file_actions'), items, anchor }).then((sel) => { if (sel) entryAction(sel, e, anchor) })
  }
  async function entryAction(sel, e, anchor) {
    if (sel.id === 'copy') return showStatus(await copyText(displayPath(e.url)) ? t('ui_copied_path') : t('ui_copy_failed'))
    if (sel.id === 'rename') { state.creatingIn = null; state.renaming = e.url; state.newName = ''; return renderTree() }
    if (sel.id === 'newfolder') return startCreateFolder(e.url)
    if (sel.id !== 'delete') return
    // 删除不能撤销：菜单内确认（按住 Shift 点选跳过，同 pi-web）
    if (!sel.shiftKey && !(await openQuestion({ heading: t('ui_delete_heading', e.name), headingTitle: displayPath(e.url), notes: [t(e.isDir ? 'ui_delete_folder_note' : 'ui_delete_note')], confirmLabel: t('ui_delete'), cancelLabel: t('ui_cancel_edit'), anchor }))) return
    try { await removeEntry(state.root, e.url) } catch (err) { return showStatus(`${t('ui_move_failed')}：${errMsg(err)}`) }
    dropDrafts(e.url)
    state.cache.delete(parentOf(e.url))
    onEntryDeleted?.(e.url)
    await load(parentOf(e.url))
    showStatus(t('ui_deleted', e.name))
  }
  // 新建文件夹：授权（首次弹对话框选中根目录）→ 在 dirUrl 列表顶显示内联输入 → 回车创建，Esc 取消，失焦提交（同 pi-web）
  async function startCreateFolder(dirUrl) {
    showStatus('')
    try { await rootHandle(state.root, { pick: true }) } catch (err) {
      if (err?.message !== 'aborted') showStatus(errMsg(err))
      return
    }
    state.renaming = null
    state.creatingIn = dirUrl
    state.newName = ''
    if (dirUrl !== state.root && !state.expanded.has(dirUrl)) await toggle(dirUrl) // 先展开，输入行在该目录的子项里
    else renderTree()
  }
  function finishNewFolder(target, submit) {
    const name = target.value.trim(), dirUrl = state.creatingIn
    state.creatingIn = null
    state.newName = ''
    renderTree()
    if (!submit) return
    if (!validFolderName(name)) return name && showStatus(t('ui_name_invalid'))
    submitNewFolder(dirUrl, name)
  }
  async function submitNewFolder(dirUrl, name) {
    // 文件系统不分大小写，创建接口遇到同名不报错也不新建：先拦下并提示
    if (state.children.get(dirUrl)?.some((e) => e.name.toLowerCase() === name.toLowerCase())) return showStatus(t('ui_new_folder_exists'))
    showStatus('')
    try { await createFolder(state.root, dirUrl, name) } catch (e) { return showStatus(`${t('ui_new_folder_failed')}：${errMsg(e)}`) }
    state.cache.delete(dirUrl)
    await load(dirUrl)
  }
  tree.addEventListener('keydown', (ev) => {
    if (ev.target.classList.contains('mdn-newfolder-input')) {
      if (!state.creatingIn) return
      if (ev.key === 'Escape') { ev.preventDefault(); finishNewFolder(ev.target, false) }
      if (ev.key === 'Enter') { ev.preventDefault(); finishNewFolder(ev.target, true) }
    } else if (ev.target.classList.contains('mdn-rename')) {
      if (ev.key === 'Escape') { ev.preventDefault(); finishRename(ev.target, false) }
      if (ev.key === 'Enter') { ev.preventDefault(); finishRename(ev.target, true) }
    }
  })
  tree.addEventListener('focusout', (ev) => {
    if (rendering) return
    if (ev.target.classList.contains('mdn-newfolder-input') && state.creatingIn) finishNewFolder(ev.target, true)
    else if (ev.target.classList.contains('mdn-rename') && state.renaming) finishRename(ev.target, true)
  })
  // 同 pi-web：按新建文件夹键时清空搜索并回到文件夹面板，否则输入行落在看不见的面板里
  tools.newfolder.addEventListener('click', () => {
    if (state.creatingIn) return $('.mdn-newfolder-input')?.focus()
    search.value = ''; searchClear.hidden = true; state.searchId++
    setSearchOpen(false)
    showPanel('folder')
    return startCreateFolder(state.root)
  })

  // ---------- 重命名：改名后列表缓存、展开状态、编辑稿、当前文件都跟着改；状态行可撤销 ----------
  function finishRename(target, submit) {
    const url = state.renaming, oldName = entryOf(url)?.name || ''
    const name = target.value.trim()
    state.renaming = null
    state.newName = ''
    renderTree()
    if (!submit || !name || name === oldName) return
    if (!validFolderName(name)) return showStatus(t('ui_name_invalid'))
    return submitRename(url, name)
  }
  async function submitRename(url, name) {
    showStatus('')
    let to
    try { to = await moveEntry(state.root, url, name) } catch (e) { return showStatus(`${t('ui_move_failed')}：${errMsg(e)}`) }
    await afterMove(url, to)
    showStatus(t('ui_renamed_to', name), { undo: () => undoRename(url, to) })
  }
  async function undoRename(from, to) {
    try { await moveEntry(state.root, to, fileName(from) || decodeSafe(from.split('/').filter(Boolean).pop())) } catch (e) { return showStatus(`${t('ui_move_failed')}：${errMsg(e)}`) }
    await afterMove(to, from)
    showStatus('')
  }
  async function afterMove(from, to) {
    const inside = (u) => u === from || u.startsWith(from.endsWith('/') ? from : from + '/')
    const remap = (u) => (inside(u) ? to + u.slice(from.length) : u)
    state.expanded = new Set([...state.expanded].map(remap))
    state.children = new Map([...state.children].map(([u, k]) => [remap(u), k]))
    state.cache.delete(parentOf(to))
    moveDraft(from, to)
    onEntryMoved?.(from, to)
    await load(parentOf(to))
  }

  // ---------- 根目录 ----------
  function setRoot(url) {
    if (url === state.root) return Promise.resolve()
    state.root = url
    state.creatingIn = null
    state.renaming = null
    for (const u of [...state.expanded]) if (!u.startsWith(url)) state.expanded.delete(u)
    showStatus('')
    onRootChange?.()
    return init()
  }
  const setRootNode = (url) => setRoot(url)
  tools.up.addEventListener('click', () => { const p = parentDir(state.root); if (p) setRoot(p) })
  tools.refresh.addEventListener('click', () => { // 刷新后图标变 ✓ 2 秒（同 pi-web）
    setHtml(tools.refresh, icon('check'))
    setTimeout(() => setHtml(tools.refresh, icon('refresh')), 2000)
    state.cache.clear(); state.textCache.clear() // 目录和文件文本都重新读：文件内容变了，搜索才能跟上
    return init({ reload: true })
  })
  tools.allfiles.addEventListener('click', () => saveSettings({ showAllFiles: !getSettings().showAllFiles }).catch(() => {}))
  async function applyRootInput() {
    const url = toDirUrl(rootInput.value, state.root)
    if (!url) return showStatus(t('ui_root_invalid'))
    const r = await bgList(url)
    if (!r.ok) return showStatus(`${t('ui_root_invalid')}：${r.error || ''}`)
    rootInput.blur()
    await setRoot(url)
  }
  rootInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); applyRootInput() }
    if (ev.key === 'Escape') { rootInput.value = displayPath(state.root); rootInput.blur() }
  })

  // 根目录加载 + 展开到当前文件所在目录并高亮
  async function init({ reload = false } = {}) {
    renderTree()
    if (reload || !state.children.has(state.root)) await load(state.root)
    if (reload) for (const u of [...state.expanded]) if (u !== state.root) await load(u, { quiet: true })
    await reveal(state.current)
  }
  async function reveal(url) {
    state.current = url
    const dir = dirname(url)
    if (dir.startsWith(state.root)) {
      const parts = dir.slice(state.root.length).split('/').filter(Boolean)
      let u = state.root
      for (const p of parts) {
        u += p + '/' // 段已在目录 URL 里编码过：再编码一次就对不上目录树里的条目地址
        if (!state.expanded.has(u) || !state.children.has(u)) {
          state.expanded.add(u)
          if (!state.children.has(u)) await load(u)
        }
      }
    }
    persist()
    renderTree()
    tree.querySelector('.is-current')?.scrollIntoView({ block: 'nearest' })
  }
  function setCurrent(url) { return reveal(url) }

  // ---------- 面板切换（搜索为按键开关：打开显示搜索框，有关键词时结果区替换目录树区） ----------
  function showPanel(name) {
    state.tab = name
    if (name !== 'results') state.lastTab = name
    for (const p of panels) p.hidden = p.dataset.panel !== name
    for (const b of tabs) b.classList.toggle('is-active', b.dataset.tab === (name === 'results' ? 'folder' : name))
  }
  tabs.forEach((b) => b.addEventListener('click', () => showPanel(b.dataset.tab)))
  const updateSearchHint = () => { searchHint.hidden = !state.searchOpen || search.value.trim().length !== 1 }
  function setSearchOpen(open) {
    state.searchOpen = open
    searchRow.hidden = !open
    updateSearchHint()
    tools.search.classList.toggle('is-on', open)
    if (open) { if (search.value.trim().length >= 2) showPanel('results'); search.focus() }
    else if (state.tab === 'results') showPanel(state.lastTab)
  }
  tools.search.addEventListener('click', () => setSearchOpen(!state.searchOpen))
  searchClear.addEventListener('click', () => { search.value = ''; searchClear.hidden = true; onSearch(); search.focus() })
  const openSearch = () => setSearchOpen(true)

  // ---------- 大纲 ----------
  // 当前节 = 顶边落在正文区顶边以下 ACTIVE_LINE 像素内的最后一个标题（标题栏在正文区上方，位置相对正文区算）
  // 点击条目：滚到该标题并锁定高亮，到下一次滚动处理时解除——末尾的标题滚不到顶边，按位置算会选成前面的标题
  const ACTIVE_LINE = 16
  let scrollTimer = 0, pinned = null // pinned：点击后锁定的标题 id
  function setHeadings(headings, article, scroller) {
    Object.assign(state, { headings, article, scroller })
    pinned = null
    setHtml(outline, headings.length ? buildToc(headings) : `<div class="mdn-tree-empty">${t('ui_no_outline')}</div>`)
    outline.querySelectorAll('a').forEach((a) => a.addEventListener('click', (ev) => {
      ev.preventDefault()
      const id = decodeSafe(a.hash.slice(1))
      const h = article?.querySelector(`[id="${CSS.escape(id)}"]`)
      if (!h) return
      clearTimeout(scrollTimer); scrollTimer = 0 // 点击前正在节流的滚动不再处理：锁定交给点击引起的滚动来解除
      if (setHeading) setHeading(id) // 地址栏 # 并滚到标题；没有回调时直接滚
      else h.scrollIntoView()
      pinned = id
      updateActive()
    }))
    updateActive()
  }
  function updateActive() {
    const { article, headings, scroller } = state
    if (!article || !headings.length) return
    const top = scroller ? scroller.getBoundingClientRect().top : 0
    let active = headings[0]
    if (pinned) active = headings.find((h) => h.id === pinned) || active
    else {
      for (const h of headings) {
        const hel = article.querySelector(`[id="${CSS.escape(h.id)}"]`)
        if (!hel) continue
        if (hel.getBoundingClientRect().top - top > ACTIVE_LINE) break
        active = h
      }
    }
    outline.querySelectorAll('a.is-active').forEach((a) => a.classList.remove('is-active'))
    outline.querySelector(`a[href="#${CSS.escape(active.id)}"]`)?.classList.add('is-active')
  }
  // 滚动高亮：100ms 节流；点击后的第一次处理仍按锁定的标题，处理完解除锁定
  const onScroll = () => {
    if (scrollTimer) return
    scrollTimer = setTimeout(() => { scrollTimer = 0; updateActive(); pinned = null }, 100)
  }

  // ---------- 搜索 ----------
  const hitCount = (count, truncated) => truncated ? `${count}+` : String(count)
  const snippet = (text, at, q) => {
    const from = Math.max(0, at - 50), to = Math.min(text.length, at + q.length + 50)
    const s = text.slice(from, to).replace(/\s+/g, ' ')
    const at2 = s.toLowerCase().indexOf(q.toLowerCase())
    if (at2 < 0) return escapeHtml(s)
    return escapeHtml(s.slice(0, at2)) + '<mark>' + escapeHtml(s.slice(at2, at2 + q.length)) + '</mark>' + escapeHtml(s.slice(at2 + q.length))
  }
  let debounce = 0
  search.addEventListener('input', () => { searchClear.hidden = !search.value; clearTimeout(debounce); debounce = setTimeout(onSearch, 250) })
  search.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') { ev.preventDefault(); search.value = ''; searchClear.hidden = true; onSearch(); setSearchOpen(false) }
    if (ev.key === 'Enter') results.querySelector('a.mdn-result')?.click()
  })
  results.addEventListener('click', (ev) => {
    const a = ev.target.closest('a.mdn-result')
    if (a && openFile) { ev.preventDefault(); openFile(a.href) }
  })
  async function onSearch() {
    const q = search.value.trim()
    const id = ++state.searchId
    updateSearchHint()
    if (q.length < 2) { setHtml(results, ''); if (state.tab === 'results') showPanel(state.lastTab); return }
    if (state.searchOpen) showPanel('results')
    setHtml(results, `<div class="mdn-results-count">${t('ui_searching')}</div>`)
    const { files, truncated } = await collectSearchFiles(state.root, listDir, isMdLike, () => id !== state.searchId)
    if (id !== state.searchId) return
    const found = []
    let total = 0, hitsLimited = false
    for (let i = 0; i < files.length; i += 8) {
      const batch = await Promise.all(files.slice(i, i + 8).map(async (f) => { try { return { f, text: await readFile(f.url) } } catch { return null } }))
      if (id !== state.searchId) return
      for (const r of batch) {
        if (!r) continue
        const hits = searchHits(r.text, q)
        if (!hits.count) continue
        total += hits.count
        hitsLimited ||= hits.truncated
        found.push({ url: r.f.url, name: r.f.name, dir: decodeSafe(dirname(r.f.url)), count: hits.count, truncated: hits.truncated, snips: hits.positions.map((h) => snippet(r.text, h, q)) })
      }
      setHtml(results, `<div class="mdn-results-count">${t('ui_search_progress', String(found.length), String(Math.min(i + 8, files.length)), String(files.length))}</div>`)
    }
    if (id !== state.searchId) return
    found.sort((a, b) => b.count - a.count)
    const summary = [t('ui_search_done', String(found.length), hitCount(total, hitsLimited))]
    if (truncated) summary.push(t('ui_search_scan_limit', String(SEARCH_FILE_LIMIT)))
    if (hitsLimited) summary.push(t('ui_search_match_limit', String(MATCH_LIMIT)))
    if (found.length > RESULT_LIMIT) summary.push(t('ui_search_result_limit', String(RESULT_LIMIT)))
    setHtml(results, `<div class="mdn-results-count">${summary.map(escapeHtml).join('<br>')}</div>` +
      found.slice(0, RESULT_LIMIT).map((f) => `<a class="mdn-result" href="${escapeHtml(f.url)}#mdn-q=${encodeURIComponent(q)}"><div class="mdn-result-name">${escapeHtml(f.name)} <span class="mdn-result-count">${hitCount(f.count, f.truncated)}</span></div><div class="mdn-result-dir">${escapeHtml(f.dir)}</div>${f.snips.map((s) => `<div class="mdn-result-snip">${s}</div>`).join('')}</a>`).join(''))
  }

  return {
    el, setRoot, setCurrent, setHeadings, onScroll, init, listDir, reveal, openSearch, showPanel, showStatus,
    getRoot: () => state.root,
    refreshTree: () => { state.cache.clear(); return init({ reload: true }) },
    forgetText: (url) => state.textCache.delete(url),
    focusSearch: () => openSearch(),
  }
}
