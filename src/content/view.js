// 文档视图：标题栏（仿 pi-web 文件查看器：路径 · 元信息 · 模式开关 · 图形按键，编辑时为「取消 | 保存」）+ 正文；
// 各类文件的页内展示（Markdown / 源码 / 沙箱预览 / 媒体 / 提示）与就地编辑器
import { saveSettings } from '../shared/settings.js'
import { t } from '../shared/i18n.js'
import { parseHash, escapeHtml, fileName, formatSize, isDark, relPath, displayPath } from '../shared/util.js'
import DOMPurify from 'dompurify'
import { PURIFY } from '../shared/sanitize.js'
import { icon } from './icons.js'
import { highlightSource, isKnownLang, langName } from './source.js'
import { createEditor } from './editor.js'
import { copyText } from '../shared/clipboard.js'

// HTML 先经 DOMPurify 再挂到 DOM（返回 fragment，不用 innerHTML）
export const setHtml = (el, html) => el.replaceChildren(DOMPurify.sanitize(html, { ...PURIFY, RETURN_DOM_FRAGMENT: true }))
// pi-web 的 HTML 预览沙箱：不给 allow-same-origin（预览页不能继承本页来源），其余与从磁盘打开时一致
const HTML_SANDBOX = 'allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads'
const MODE_LABEL = { render: 'ui_mode_render', source: 'ui_mode_source', preview: 'ui_mode_preview', cancel: 'ui_cancel_edit', save: 'ui_save' }
const NOT_EDITABLE = { size: 'ui_not_editable_size', encoding: 'ui_not_editable_encoding', lineEndings: 'ui_not_editable_line_endings', access: 'ui_not_editable_access' }
const sizeOf = (text) => formatSize(new TextEncoder().encode(text).length)
const linesOf = (text) => text.split('\n').length

// onMode（可选）：(mode) => void，标题栏「渲染/源码/预览/取消/保存」切换，缺省切换源码视图设置；onEdit（可选）：点「编辑」；
// onEditAct（可选）：提示条上的 'reload' | 'copy'；sidebar（可选）：侧栏（提供根目录、大纲面板、搜索）
export function createDocView({ renderer, loadMermaid, sidebar = null, onEdit = null, onEditAct = null, onMode = (mode) => saveSettings({ raw: mode === 'source' }).catch(() => {}) }) {
  let settings
  let source = ''
  let titleInfo = { url: '', meta: '', modes: null, mode: '' }
  let editor = null // 编辑中的 textarea；非 null 即编辑中
  let editState = { dirty: false, saving: false, changedOnDisk: false, saveError: '', copied: false }
  const el = document.createElement('div')
  el.id = 'mdn'
  el.className = 'mdn'
  setHtml(el, `
    <div class="mdn-col">
      <header class="mdn-titlebar">
        <button type="button" class="mdn-tb-btn" data-act="sidebar" hidden>${icon('panel')}</button>
        <span class="mdn-tb-path"></span>
        <span class="mdn-tb-meta"></span>
        <span class="mdn-live"></span>
        <div class="mdn-tb-right">
          <button type="button" class="mdn-tb-btn" data-act="edit" hidden>${icon('pencil')}</button>
          <button type="button" class="mdn-tb-btn" data-act="wrap">${icon('wrap')}</button>
          <button type="button" class="mdn-tb-btn" data-act="outline" hidden>${icon('list')}</button>
          <div class="mdn-modes" hidden></div>
          <button type="button" class="mdn-tb-btn" data-act="theme">◐</button>
          <button type="button" class="mdn-tb-btn" data-act="top">${icon('top')}</button>
        </div>
      </header>
      <div class="mdn-editor-notice" role="status" hidden></div>
      <div class="mdn-read-notice" role="status" hidden></div>
      <main class="mdn-main"><article class="mdn-doc"></article></main>
    </div>`)
  const main = el.querySelector('.mdn-main'), doc = el.querySelector('.mdn-doc'), modesEl = el.querySelector('.mdn-modes'), noticeEl = el.querySelector('.mdn-editor-notice'), readNoticeEl = el.querySelector('.mdn-read-notice')
  const pathEl = el.querySelector('.mdn-tb-path'), metaEl = el.querySelector('.mdn-tb-meta'), liveEl = el.querySelector('.mdn-live')
  const btn = (act) => el.querySelector(`[data-act=${act}]`)
  const label = (act, key) => { btn(act).title = t(key); btn(act).setAttribute('aria-label', t(key)) }
  label('sidebar', 'ui_toggle_sidebar'); label('outline', 'ui_tab_outline'); label('wrap', 'ui_wrap'); label('theme', 'ui_theme'); label('top', 'ui_top'); label('edit', 'ui_edit')
  if (sidebar) {
    el.prepend(sidebar.el)
    btn('sidebar').hidden = false
    btn('outline').hidden = false
    main.addEventListener('scroll', sidebar.onScroll) // 大纲随正文滚动高亮当前节
  }

  // ---------- 标题栏 ----------
  function setTitle(info = {}) {
    titleInfo = { ...titleInfo, ...info }
    refreshTitle()
  }
  function refreshTitle() {
    const { url, meta, modes, mode } = titleInfo
    pathEl.textContent = relPath(url, sidebar?.getRoot() || '')
    pathEl.title = displayPath(url)
    metaEl.textContent = meta
    metaEl.title = meta
    if (editor) return renderEditModes()
    modesEl.hidden = !modes
    if (modes) setHtml(modesEl, modes.map((m) => `<button type="button" class="mdn-mode${m === mode ? ' is-on' : ''}" data-mode="${m}">${escapeHtml(t(MODE_LABEL[m]))}</button>`).join(''))
  }
  // 可编辑性：editable=false 时按键禁用，提示原因（size | encoding | lineEndings | access）
  function setEditable(info) {
    if (!info) { btn('edit').hidden = true; return }
    btn('edit').hidden = !!editor
    btn('edit').disabled = !info.editable
    btn('edit').title = t(info.editable ? 'ui_edit' : NOT_EDITABLE[info.reason])
  }
  // ---------- 就地编辑（同 pi-web）：textarea 盖在编辑稿上，标题栏换成「取消 | 保存」，磁盘上的文件变过则给提示条 ----------
  function showEditor({ url, draft, text, wrap = false, focus = false, meta = '' }) {
    editor = createEditor({ draft, text, wrap, label: t('ui_editor_label', fileName(url) || url), onSave: () => onMode?.('save') })
    doc.replaceChildren(editor.el)
    main.classList.add('is-editing')
    btn('edit').hidden = true
    btn('outline').hidden = true
    titleInfo = { url, meta: meta || titleInfo.meta, modes: ['cancel', 'save'], mode: '' }
    editState = { dirty: false, saving: false, changedOnDisk: false, saveError: '', copied: false }
    refreshTitle()
    renderNotice()
    if (focus) { editor.el.focus({ preventScroll: true }); editor.el.setSelectionRange(0, 0) }
    document.title = fileName(url) || url
    sidebar?.setHeadings([], doc, main)
  }
  function endEdit() {
    editor = null
    main.classList.remove('is-editing')
    noticeEl.hidden = true
    btn('outline').hidden = !sidebar
  }
  // 编辑中标题栏的「取消 | 保存」：保存中有「正在保存…」，磁盘文件变过时禁用；有未保存改动时高亮
  function renderEditModes() {
    const { dirty, saving, changedOnDisk } = editState
    modesEl.hidden = false
    setHtml(modesEl, `<button type="button" class="mdn-mode" data-mode="cancel">${escapeHtml(t('ui_cancel_edit'))}</button><button type="button" class="mdn-mode${dirty && !changedOnDisk ? ' is-accent' : ''}" data-mode="save"${saving || changedOnDisk ? ' disabled' : ''}>${escapeHtml(t(saving ? 'ui_saving' : 'ui_save'))}</button>`)
  }
  // 提示条：磁盘上的文件已修改（重新载入 / 复制文本），或保存失败
  function renderNotice() {
    const { changedOnDisk, saveError, copied } = editState
    noticeEl.hidden = !changedOnDisk && !saveError
    if (noticeEl.hidden) return
    if (changedOnDisk) {
      setHtml(noticeEl, `<span>${escapeHtml(t('ui_changed_on_disk'))}</span><div class="mdn-modes"><button type="button" class="mdn-mode" data-edit-act="reload">${escapeHtml(t('ui_reload_from_disk'))}</button><button type="button" class="mdn-mode" data-edit-act="copy">${escapeHtml(t(copied ? 'ui_copied' : 'ui_copy_text'))}</button></div>`)
    } else {
      setHtml(noticeEl, `<span>${escapeHtml(t('ui_save_failed', saveError))}</span>`)
    }
  }
  function setEditState(patch) {
    Object.assign(editState, patch)
    if (editor) { renderEditModes(); renderNotice() }
  }

  // 正文上方的提示行：文件超过读取上限被截断时，说明只显示了前一部分
  const readNotice = (text) => { readNoticeEl.hidden = !text; readNoticeEl.textContent = text }

  // ---------- 设置应用 ----------
  function applySettings(s) {
    settings = s
    const html = document.documentElement
    html.dataset.theme = s.theme
    html.style.colorScheme = isDark(s.theme) ? 'dark' : 'light'
    el.className = `mdn mdn-font-${s.font}` + (s.codeWrap ? ' mdn-wrap-code' : '') + (s.wideTable ? ' mdn-wide-table' : '')
    el.dataset.width = s.width
    el.dataset.live = s.autoRefresh ? 'on' : 'off'
    el.style.setProperty('--mdn-font-size', s.fontSize + 'px')
    el.style.setProperty('--mdn-max', s.customWidth + 'px')
    el.style.setProperty('--mdn-side-w', s.sideWidth + 'px')
    el.classList.toggle('mdn-no-side', !s.sidebar)
    btn('wrap').classList.toggle('is-on', s.codeWrap)
    editor?.setWrap(s.codeWrap)
    liveEl.title = t(s.autoRefresh ? 'ui_live' : 'ui_static')
    if (titleInfo.modes) refreshTitle()
  }

  // ---------- 渲染后处理 ----------
  function postprocess() {
    if (settings.plugins.alerts) convertAlerts(doc)
    for (const h of doc.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
      if (!h.id) continue
      const a = document.createElement('a')
      a.className = 'mdn-anchor'
      a.href = '#' + h.id
      a.textContent = '#'
      h.prepend(a)
    }
    for (const pre of doc.querySelectorAll('pre.mdn-code, pre.mdn-src')) {
      if (pre.querySelector(':scope > .mdn-copy')) continue
      const c = document.createElement('button')
      c.type = 'button'
      c.className = 'mdn-copy'
      c.textContent = t('ui_copy')
      c.addEventListener('click', async () => {
        const code = pre.querySelector('code')
        const ok = await copyText(code ? code.innerText : '')
        c.textContent = ok ? t('ui_copied') : t('ui_copy_failed')
        setTimeout(() => { c.textContent = t('ui_copy') }, 1500)
      })
      pre.prepend(c)
    }
    for (const table of doc.querySelectorAll('table')) {
      if (table.parentElement.classList.contains('mdn-table-wrap')) continue
      const wrap = document.createElement('div')
      wrap.className = 'mdn-table-wrap'
      table.replaceWith(wrap)
      wrap.append(table)
    }
  }

  function convertAlerts(root) {
    for (const bq of root.querySelectorAll('blockquote')) {
      const first = bq.querySelector(':scope > p')
      const lead = first?.firstChild
      if (!lead || lead.nodeType !== Node.TEXT_NODE) continue
      const m = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i.exec(lead.nodeValue.trimStart())
      if (!m) continue
      const type = m[1].toLowerCase()
      lead.nodeValue = lead.nodeValue.trimStart().slice(m[0].length)
      if (!first.textContent.trim()) first.remove()
      const div = document.createElement('div')
      div.className = `mdn-alert mdn-alert-${type}`
      const title = document.createElement('p')
      title.className = 'mdn-alert-title'
      title.textContent = t('alert_' + type)
      div.append(title, ...bq.childNodes)
      bq.replaceWith(div)
    }
  }

  function metaHtml(meta) {
    if (!meta || typeof meta !== 'object') return ''
    const rows = Object.entries(meta).filter(([, v]) => v !== '' && v != null).map(([k, v]) => {
      const val = Array.isArray(v) ? v.map((x) => `<span class="mdn-meta-tag">${escapeHtml(x)}</span>`).join('') : escapeHtml(String(v))
      return `<div class="mdn-meta-row"><span class="mdn-meta-key">${escapeHtml(k)}</span><span class="mdn-meta-val">${val}</span></div>`
    }).join('')
    return rows ? `<div class="mdn-meta">${rows}</div>` : ''
  }

  // ---------- Mermaid ----------
  let mermaidReady = null
  async function ensureMermaid() {
    if (!mermaidReady) {
      mermaidReady = loadMermaid().then((ok) => {
        if (ok) globalThis.mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: isDark(settings.theme) ? 'dark' : 'default' })
        return ok
      })
    }
    return mermaidReady
  }
  async function renderMermaid() {
    const srcs = doc.querySelectorAll('pre.mdn-mermaid-src')
    if (!srcs.length) return
    const ok = await ensureMermaid()
    const nodes = []
    for (const pre of srcs) {
      const div = document.createElement('div')
      div.className = 'mdn-mermaid'
      div.textContent = pre.querySelector('code')?.textContent || ''
      pre.replaceWith(div)
      nodes.push(div)
    }
    const fail = (msg) => {
      for (const n of nodes) {
        const pre = document.createElement('pre')
        pre.className = 'mdn-mermaid-error'
        pre.textContent = `${n.textContent}\n${msg}`
        n.replaceChildren(pre)
      }
    }
    if (!ok) return fail(t('ui_mermaid_failed'))
    try { await globalThis.mermaid.run({ nodes }) } catch (e) { fail(String(e.message || e)) }
  }

  // ---------- 渲染（Markdown / txt） ----------
  let renderId = 0
  let lastMeta = null
  let lastBase = '' // 最近一次渲染的文件 URL，重绘时沿用
  let lastTitle = '' // 最近一次渲染的标题，重绘时沿用
  // 把相对链接/图片改成绝对地址（页内切换后文档基址不会变，相对路径会解析到原文件目录）
  function absolutize(root, base) {
    if (!base) return
    for (const el of root.querySelectorAll('img[src], a[href], source[src], video[src], audio[src]')) {
      for (const attr of ['src', 'href']) {
        const v = el.getAttribute(attr)
        if (!v || /^(?:[a-z][a-z0-9+.-]*:|#|\/)/i.test(v)) continue
        try { el.setAttribute(attr, new URL(v, base).href) } catch {}
      }
    }
  }
  async function render(text, { keepScroll = false, title = '', baseUrl = '', truncated = false } = {}) {
    endEdit()
    const base = baseUrl || lastBase
    lastBase = base
    const id = ++renderId
    source = text.replace(/\r\n?/g, '\n')
    const y = main.scrollTop
    if (settings.raw) {
      const pre = document.createElement('pre')
      pre.className = 'mdn-raw'
      pre.textContent = source
      doc.replaceChildren(pre)
    } else {
      const r = await renderer.render(source, settings)
      if (id !== renderId) return
      lastMeta = r.meta
      setHtml(doc, metaHtml(r.meta) + r.html)
      absolutize(doc, base)
      postprocess()
      if (r.hasMermaid && settings.plugins.mermaid) renderMermaid().catch(() => {})
    }
    sidebar?.setHeadings(settings.raw ? [] : (await currentHeadings()), doc, main)
    lastTitle = title || lastTitle // file:// 页内切换后地址栏还是第一个文件，标题只能来自渲染它的那次调用
    document.title = lastMeta?.title || lastTitle || defaultTitle(base)
    setTitle({ url: base || title, meta: `${/\.txt$/i.test(base) ? 'text' : 'markdown'} · ${linesOf(source)} ${t('ui_lines')} · ${sizeOf(source)}`, modes: ['render', 'source'], mode: settings.raw ? 'source' : 'render' })
    if (keepScroll) main.scrollTop = y
    readNotice(truncated ? t('ui_truncated') : '')
    handleHash()
  }
  // 标题列表：从 DOM 重新收集（渲染后 id 已确定）
  async function currentHeadings() {
    return [...doc.querySelectorAll('h1,h2,h3,h4,h5,h6')].map((h) => ({ level: +h.tagName.slice(1), id: h.id, text: h.textContent.replace(/^#/, '').trim() }))
  }
  function scrollToHeading(id) {
    if (id) doc.querySelector(`[id="${CSS.escape(id)}"]`)?.scrollIntoView()
  }
  function handleHash() {
    const { heading, q } = parseHash(location.hash)
    if (q) return highlightTerm(q)
    scrollToHeading(heading)
  }
  function highlightTerm(term) {
    if (!term) return
    const needle = term.toLowerCase()
    const walker = document.createTreeWalker(doc, NodeFilter.SHOW_TEXT)
    const nodes = []
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.parentElement.closest('script,style')) continue
      if (n.nodeValue.toLowerCase().includes(needle)) nodes.push(n)
    }
    const re = new RegExp(`(${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi')
    for (const n of nodes.slice(0, 500)) {
      const frag = document.createDocumentFragment()
      for (const p of n.nodeValue.split(re)) {
        if (p && p.toLowerCase() === needle) { const mark = document.createElement('mark'); mark.textContent = p; frag.append(mark) }
        else frag.append(p)
      }
      n.replaceWith(frag)
    }
    doc.querySelector('mark')?.scrollIntoView({ block: 'center' })
  }

  // ---------- 其他类型的页内展示（同 pi-web 的文件查看器） ----------
  // 每种展示完成后统一：标题、清空大纲、写标题栏
  function finishPage({ url, meta, modes = null, mode = '', title = '', truncated = false }) {
    endEdit()
    document.title = title || defaultTitle(url)
    sidebar?.setHeadings([], doc, main)
    setTitle({ url, meta, modes, mode })
    readNotice(truncated ? t('ui_truncated') : '')
  }
  // 源码：highlight.js 高亮；lang 为扩展名（未注册则自动识别，过大的文件不高亮）
  function showSource(text, { url, lang = '', modes = null, mode = 'source', title = '', truncated = false } = {}) {
    source = text
    const pre = document.createElement('pre')
    pre.className = 'mdn-src'
    const code = document.createElement('code')
    code.className = isKnownLang(lang) ? `hljs language-${lang}` : 'hljs'
    setHtml(code, highlightSource(text, lang))
    pre.append(code)
    doc.replaceChildren(pre)
    postprocess()
    finishPage({ url, meta: `${langName(lang)} · ${linesOf(text)} ${t('ui_lines')} · ${sizeOf(text)}`, modes, mode, title, truncated })
  }
  // 框架：PDF 用浏览器阅读器（不加沙箱）；HTML 预览加沙箱
  function showFrame(url, { sandbox = false, meta = '', modes = null, mode = '', title = '' } = {}) {
    const f = document.createElement('iframe')
    f.className = 'mdn-frame'
    f.src = url
    f.title = title || fileName(url) || url
    if (sandbox) f.setAttribute('sandbox', HTML_SANDBOX)
    doc.replaceChildren(f)
    finishPage({ url, meta, modes, mode, title })
  }
  // 图片 / 音频 / 视频
  function showMedia(kind, url, { meta = '', title = '' } = {}) {
    const wrap = document.createElement('div')
    wrap.className = 'mdn-media'
    if (kind === 'image') {
      const img = new Image()
      img.alt = fileName(url) || url
      img.onload = () => { const m = `${meta} · ${img.naturalWidth} × ${img.naturalHeight}`; metaEl.textContent = m; titleInfo.meta = m }
      img.onerror = () => showNotice(t('ui_image_load_failed'), { url, href: url, label: t('ui_open'), meta })
      img.src = url
      wrap.append(img)
    } else {
      const m = document.createElement(kind)
      m.controls = true
      m.src = url
      wrap.append(m)
    }
    doc.replaceChildren(wrap)
    finishPage({ url, meta, title })
  }
  // 已渲染的 HTML（DOCX 转换结果）
  function showHtml(html, { url, meta = '', title = '' } = {}) {
    setHtml(doc, html)
    absolutize(doc, url)
    postprocess()
    finishPage({ url, meta, title })
  }
  // 提示（如二进制文件无法预览），可带一个打开链接
  function showNotice(text, { url = '', href = '', label = '', meta = '', title = '' } = {}) {
    const div = document.createElement('div')
    div.className = 'mdn-notice'
    const span = document.createElement('span')
    span.textContent = text
    div.append(span)
    if (href) {
      const a = document.createElement('a')
      a.className = 'mdn-notice-link'
      a.href = href
      a.target = '_blank'
      a.rel = 'noopener'
      a.textContent = label || t('ui_open')
      div.append(a)
    }
    doc.replaceChildren(div)
    finishPage({ url, meta, title })
  }

  // ---------- 标题栏按键 ----------
  const save = (patch) => saveSettings(patch).catch(() => {})
  el.querySelector('.mdn-titlebar').addEventListener('click', (ev) => {
    const mode = ev.target.closest('.mdn-mode')?.dataset.mode
    if (mode) return onMode(mode)
    const act = ev.target.closest('button')?.dataset.act
    if (!act) return
    if (act === 'sidebar') save({ sidebar: !settings.sidebar })
    else if (act === 'outline') sidebar?.showPanel('outline')
    else if (act === 'wrap') save({ codeWrap: !settings.codeWrap })
    else if (act === 'theme') save({ theme: { auto: 'light', light: 'dark', dark: 'auto' }[settings.theme] })
    else if (act === 'top') main.scrollTo({ top: 0, behavior: 'smooth' })
    else if (act === 'edit' && !btn('edit').disabled) onEdit?.()
  })
  noticeEl.addEventListener('click', (ev) => { const a = ev.target.closest('[data-edit-act]')?.dataset.editAct; if (a) onEditAct?.(a) })
  // 侧栏拖拽改宽
  const resize = sidebar?.el.querySelector('.mdn-resize')
  if (resize) resize.addEventListener('pointerdown', (ev) => {
    ev.preventDefault()
    const move = (e) => { el.style.setProperty('--mdn-side-w', Math.min(800, Math.max(180, e.clientX)) + 'px') }
    const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); save({ sideWidth: parseInt(el.style.getPropertyValue('--mdn-side-w')) }) }
    addEventListener('pointermove', move)
    addEventListener('pointerup', up)
  })
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== '/' || ev.ctrlKey || ev.metaKey || ev.altKey) return
    const ae = document.activeElement
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(ae?.tagName) && !ae.closest('[hidden]')) return // 已隐藏的输入框不算焦点（浏览器的焦点修正可能还没跑）
    ev.preventDefault()
    save({ sidebar: true })
    sidebar?.focusSearch()
  })

  return {
    el, main, doc, applySettings, render, highlightTerm, setTitle, refreshTitle, showSource, showFrame, showMedia, showHtml, showNotice, scrollToHeading,
    setEditable, showEditor, endEdit, setEditState, setReadNotice: readNotice, isEditing: () => !!editor,
    getSource: () => source, rerender: (opts) => render(source, opts),
    getSettings: () => settings, refreshTheme: () => { if (mermaidReady) mermaidReady.then(() => globalThis.mermaid?.initialize({ startOnLoad: false, securityLevel: 'strict', theme: isDark(settings.theme) ? 'dark' : 'default' })) },
  }
}

export const defaultTitle = (url) => fileName(url) || decodeURIComponent(url)
