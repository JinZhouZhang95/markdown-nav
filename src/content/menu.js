// 弹出菜单（同 pi-web 的 SidebarMenu）：行上的 ⋯ 或右键菜单；删除的确认在菜单内换成一段问答。
// 挂在 document.body 上，固定定位，放不下时向左 / 向上让，像原生右键菜单；Esc 或点外面关闭
import DOMPurify from 'dompurify'
import { PURIFY } from '../shared/sanitize.js'
import { escapeHtml } from '../shared/util.js'

const setHtml = (el, html) => el.replaceChildren(DOMPurify.sanitize(html, { ...PURIFY, RETURN_DOM_FRAGMENT: true }))
let current = null // { el, close, resolve }

function place(el, { x, y, rect }) {
  el.style.left = '0px'; el.style.top = '0px'
  const w = el.offsetWidth, h = el.offsetHeight
  const gap = 4
  let left, top
  if (rect) { // 按钮下方，右缘对齐按钮右缘；下方放不下且上方放得下则放上方
    left = rect.right - w
    top = rect.bottom + gap
    if (top + h > innerHeight - 8 && rect.top - gap - h >= 8) top = rect.top - gap - h
  } else { // 指针处；越界则收回视口内
    left = x; top = y
    if (left + w > innerWidth - 8) left = Math.max(8, innerWidth - 8 - w)
    if (top + h > innerHeight - 8) top = Math.max(8, innerHeight - 8 - h)
  }
  el.style.left = Math.max(8, left) + 'px'
  el.style.top = top + 'px'
}

function mount(html, anchor, focusSel, onKey) {
  current?.close(null)
  const el = document.createElement('div')
  el.className = 'mdn-menu'
  el.setAttribute('role', 'dialog')
  setHtml(el, html)
  document.body.append(el)
  place(el, anchor)
  const api = { el, resolve: null, close: null }
  const onDown = (ev) => { if (!el.contains(ev.target)) api.close(null) }
  const onKeydown = (ev) => {
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); api.close(null); return }
    if (!el.contains(ev.target)) return
    if (ev.key === 'Enter') { ev.preventDefault(); onKey?.(ev); return }
    onKey?.(ev)
  }
  document.addEventListener('mousedown', onDown, true)
  document.addEventListener('keydown', onKeydown, true)
  api.close = (value) => {
    if (current !== api) return
    current = null
    document.removeEventListener('mousedown', onDown, true)
    document.removeEventListener('keydown', onKeydown, true)
    el.remove()
    api.resolve(value)
  }
  current = api
  el.querySelector(focusSel)?.focus()
  return api
}

export const closeMenu = () => current?.close(null)

// items：{ id, label, icon, shortcut, danger } 或 { separator: true }；标题为条目名。
// anchor：{ x, y }（指针处）或 { rect }（按钮下方）。返回 { id, shiftKey }，关闭返回 null
export function openMenu({ title = '', titleFull = '', ariaLabel = '', items, anchor }) {
  return new Promise((resolve) => {
    const rows = items.map((it) => it.separator
      ? '<div class="mdn-menu-separator" role="separator"></div>'
      : `<div class="mdn-menu-row"><button type="button" class="mdn-menu-item${it.danger ? ' is-danger' : ''}" role="menuitem" data-id="${escapeHtml(it.id)}"><span class="mdn-menu-icon">${it.icon || ''}</span><span class="mdn-menu-label">${escapeHtml(it.label)}</span>${it.shortcut ? `<kbd class="mdn-menu-shortcut">${escapeHtml(it.shortcut)}</kbd>` : ''}</button></div>`).join('')
    const html = (title ? `<div class="mdn-menu-title"${titleFull ? ` title="${escapeHtml(titleFull)}"` : ''}>${escapeHtml(title)}</div>` : '') + `<div role="menu" aria-label="${escapeHtml(ariaLabel)}">${rows}</div>`
    const pick = (ev, b) => api.close({ id: b.dataset.id, shiftKey: ev.shiftKey })
    const api = mount(html, anchor, '.mdn-menu-item', (ev) => {
      const byKey = ev.key.length === 1 ? items.find((it) => !it.separator && it.shortcut?.toLowerCase() === ev.key.toLowerCase()) : null // 快捷字母
      const b = byKey ? api.el.querySelector(`.mdn-menu-item[data-id="${byKey.id}"]`) : ev.target.closest?.('.mdn-menu-item')
      if (b) { ev.preventDefault(); pick(ev, b) }
    })
    api.resolve = resolve
    api.el.addEventListener('click', (ev) => { const b = ev.target.closest('.mdn-menu-item'); if (b) pick(ev, b) })
  })
}

// 问答（删除确认）：标题 + 说明 + 「确认（红）| 取消」。返回 true / false
export function openQuestion({ heading = '', headingTitle = '', notes = [], confirmLabel = '', cancelLabel = '', anchor }) {
  return new Promise((resolve) => {
    const html = `<div class="mdn-menu-question"><div class="mdn-menu-title"${headingTitle ? ` title="${escapeHtml(headingTitle)}"` : ''}>${escapeHtml(heading)}</div>${notes.map((n) => `<p class="mdn-menu-question-text">${escapeHtml(n)}</p>`).join('')}<div class="mdn-menu-question-buttons"><button type="button" class="mdn-menu-question-confirm">${escapeHtml(confirmLabel)}</button><button type="button" class="mdn-menu-question-cancel">${escapeHtml(cancelLabel)}</button></div></div>`
    const api = mount(html, anchor, '.mdn-menu-question-cancel', (ev) => {
      if (ev.target.closest('.mdn-menu-question-confirm')) api.close(true)
      else if (ev.target.closest('.mdn-menu-question-cancel')) api.close(false)
    })
    api.resolve = (v) => resolve(!!v)
    api.el.addEventListener('click', (ev) => {
      if (ev.target.closest('.mdn-menu-question-confirm')) api.close(true)
      else if (ev.target.closest('.mdn-menu-question-cancel')) api.close(false)
    })
  })
}
