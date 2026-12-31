export const SEARCH_FILE_LIMIT = 2000
export const MATCH_LIMIT = 1000

// 摘要只用前两个位置。最后一次 indexOf 已经知道还有没有下一处匹配。
export function searchHits(text, q) {
  const hay = text.toLowerCase(), needle = q.toLowerCase()
  const positions = []
  let count = 0, i = needle ? hay.indexOf(needle) : -1
  while (i >= 0 && count < MATCH_LIMIT) {
    if (count < 2) positions.push(i)
    count++
    i = hay.indexOf(needle, i + needle.length)
  }
  return { count, positions, truncated: i >= 0 }
}

export async function collectSearchFiles(root, listDir, isMdLike, cancelled) {
  const files = []
  async function visit(url) {
    let entries
    try { entries = await listDir(url) } catch { return false }
    for (const e of entries) {
      if (cancelled()) return false
      if (!e.isDir && !isMdLike(e)) continue
      // 恰好收满时，只有还剩候选文件或未检查的目录才提示，不再打开新目录。
      if (files.length >= SEARCH_FILE_LIMIT) return true
      if (e.isDir) {
        if (await visit(e.url)) return true
      } else files.push(e)
    }
    return false
  }
  const truncated = await visit(root)
  return { files, truncated }
}
