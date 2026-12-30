// 文件查看器的未保存编辑稿（同 pi-web 的 file-drafts）：按文件 URL 一份，页面生命周期内保留，
// 页内切到别的文件再回来仍在；整页刷新时 beforeunload 先询问，然后丢弃（不持久化）
const drafts = new Map() // url -> { text, original, base, returnMode, revision, conflict }
let revision = 0

export const getDraft = (url) => drafts.get(url)
export const isDirty = (d) => !!d && d.text !== d.original
export const hasDirtyDraft = () => [...drafts.values()].some(isDirty)

// 开始（或从磁盘现状重新开始）编辑
export function startDraft(url, { text, base, returnMode }) {
  const d = { text, original: text, base, returnMode, revision: ++revision, conflict: false }
  drafts.set(url, d)
  return d
}
export const endDraft = (url) => drafts.delete(url)

// 输入时直接改文本（不产生通知）；仅在页面内有效
export function setDraftText(url, text) {
  const d = drafts.get(url)
  if (d && d.text !== text) d.text = text
}

// 保存 / 重新载入的回答只属于它出发时的那份编辑稿（revision）：期间已取消或重开的，不动
export const draftAt = (url, rev) => (drafts.get(url)?.revision === rev ? drafts.get(url) : undefined)

// 保存写入了 original、文件现在的哈希为 base，而编辑稿已有新输入：从保存的文本继续编辑
export function rebaseDraft(url, rev, original, base) {
  const d = draftAt(url, rev)
  if (d) Object.assign(d, { original, base, conflict: false })
}
export function markConflict(url, rev) {
  const d = draftAt(url, rev)
  if (d) d.conflict = true
}
// 重命名后编辑稿跟着走；删除的条目（目录含其下所有文件）的编辑稿一并丢弃
export function moveDraft(from, to) {
  const d = drafts.get(from)
  if (!d) return
  drafts.delete(from)
  drafts.set(to, d)
}
export function dropDrafts(inside) {
  for (const url of [...drafts.keys()]) if (url === inside || url.startsWith(inside.endsWith('/') ? inside : inside + '/')) drafts.delete(url)
}

addEventListener('beforeunload', (ev) => {
  if (!hasDirtyDraft()) return
  ev.preventDefault()
  ev.returnValue = '' // 旧版 Chrome 只在 returnValue 被设置时询问
})
