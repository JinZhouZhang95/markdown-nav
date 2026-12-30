// 复制到剪贴板：优先 Clipboard API，不可用时（file:// 页面无剪贴板权限等）退回 execCommand
export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true } catch {}
  const ta = document.createElement('textarea')
  ta.value = text
  document.body.append(ta)
  ta.select()
  let ok = false
  try { ok = document.execCommand('copy') } catch {}
  ta.remove()
  return ok
}
