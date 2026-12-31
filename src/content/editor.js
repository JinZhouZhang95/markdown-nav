// 文本编辑器（同 pi-web 的 FileTextEditor，ADR 0009）：一个非受控 textarea 承载编辑稿，输入不触发重绘；
// Tab 按文件自身的缩进单位缩进 / 反缩进，Esc 放开 Tab 让键盘焦点可以移走（不丢弃编辑稿）；Ctrl/Cmd+S 保存
import { detectIndentUnit, indentEdit } from '../shared/text-edit.js'
import { setDraftText } from './drafts.js'

// 用浏览器的编辑命令做替换（textarea 自身的撤销能收回），命令被拒时退回 setRangeText
function applyTextareaEdit(ta, draft, edit) {
  ta.setSelectionRange(edit.start, edit.end)
  const inserted = edit.text === '' ? document.execCommand('delete') : document.execCommand('insertText', false, edit.text)
  if (!inserted) {
    ta.setRangeText(edit.text, edit.start, edit.end, 'end')
    setDraftText(draft, ta.value)
  }
  ta.setSelectionRange(edit.selectionStart, edit.selectionEnd)
}

export function createEditor({ draft, text, wrap, label, onSave }) {
  const ta = document.createElement('textarea')
  ta.className = 'mdn-editor' + (wrap ? ' is-wrapped' : '')
  ta.setAttribute('wrap', wrap ? 'soft' : 'off')
  ta.setAttribute('aria-label', label)
  ta.spellcheck = false
  ta.setAttribute('autocapitalize', 'off')
  ta.setAttribute('autocorrect', 'off')
  ta.setAttribute('autocomplete', 'off')
  ta.value = text
  const unit = detectIndentUnit(text)
  let tabReleased = false
  ta.addEventListener('focus', () => { tabReleased = false })
  ta.addEventListener('input', () => setDraftText(draft, ta.value))
  ta.addEventListener('keydown', (ev) => {
    if (ev.isComposing) return
    if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && !ev.shiftKey && ev.key.toLowerCase() === 's') { ev.preventDefault(); onSave(); return }
    if (ev.key === 'Escape') { tabReleased = true; ev.preventDefault(); return }
    if (ev.key !== 'Tab' || ev.metaKey || ev.ctrlKey || ev.altKey || tabReleased) return
    ev.preventDefault()
    const edit = indentEdit(ta.value, ta.selectionStart, ta.selectionEnd, unit, ev.shiftKey)
    if (edit) applyTextareaEdit(ta, draft, edit)
  })
  return {
    el: ta,
    setWrap(w) { ta.classList.toggle('is-wrapped', w); ta.setAttribute('wrap', w ? 'soft' : 'off') },
  }
}
