// 目录列表解析：Chromium file:// 的 addRow(...) 格式，或任意服务器的 <a href> 列表
export function parseListing(html, dirUrl) {
  if (/addRow\(/.test(html)) return parseChromiumListing(html, dirUrl)
  return parseAnchorListing(html, dirUrl)
}

// 解析 addRow 的 JS 字面量参数（JSON 风格字符串、数字）
function parseArgs(src, start) {
  const args = []
  let i = start
  const n = src.length
  while (i < n) {
    while (i < n && /[\s,]/.test(src[i])) i++
    if (src[i] === ')') return { args, end: i + 1 }
    if (src[i] === '"') {
      let j = i + 1
      let s = ''
      while (j < n && src[j] !== '"') {
        if (src[j] === '\\') {
          const c = src[j + 1]
          const map = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' }
          if (c === 'u') { s += String.fromCharCode(parseInt(src.slice(j + 2, j + 6), 16)); j += 6; continue }
          s += map[c] ?? c
          j += 2
        } else { s += src[j]; j++ }
      }
      args.push(s)
      i = j + 1
    } else {
      let j = i
      while (j < n && src[j] !== ',' && src[j] !== ')') j++
      const raw = src.slice(i, j).trim()
      args.push(/^-?\d+$/.test(raw) ? Number(raw) : raw)
      i = j
    }
  }
  return { args, end: i }
}

export function parseChromiumListing(html, dirUrl) {
  const out = []
  const re = /addRow\(/g
  let m
  while ((m = re.exec(html))) {
    // 跳过函数定义行 addRow(name, url, isdir,
    const after = html.slice(m.index + 7, m.index + 14)
    if (/^\s*name\b/.test(after)) continue
    const { args } = parseArgs(html, m.index + 'addRow('.length)
    if (args.length < 3) continue
    const [name, url, isdir] = args
    if (typeof name !== 'string' || name === '.' || name === '..') continue
    const isDir = isdir === 1 || isdir === true
    // url 与 name 不同时是 Edge 已编码的形式（中文、空格、% 等名字）：再编码一次会得到打不开的地址
    const file = url === name ? name : decodeURIComponent(String(url))
    out.push({
      name,
      url: dirUrl + encodeURIComponent(file) + (isDir ? '/' : ''),
      isDir,
      size: Number(args[3]) || 0,
      mtime: Number(args[5]) || 0,
    })
  }
  return out
}

export function parseAnchorListing(html, dirUrl) {
  const out = []
  const re = /<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
  let m
  while ((m = re.exec(html))) {
    const href = m[1]
    if (!href || href.startsWith('?') || href.startsWith('#') || /^\.\.?(\/|$)/.test(href)) continue
    let u
    try { u = new URL(href, dirUrl) } catch { continue }
    if (!u.href.startsWith(dirUrl)) continue
    const name = decodeURIComponent(u.pathname.slice(u.pathname.lastIndexOf('/') + 1)) || decodeURIComponent(href)
    if (!name) continue
    const isDir = /[/?]$/.test(u.pathname) || /\/\s*$/.test(m[2].replace(/<[^>]+>/g, '')) || /class="[^"]*\bdir\b/i.test(m[0])
    out.push({ name: isDir ? name.replace(/\/$/, '') : name, url: u.href, isDir, size: 0, mtime: 0 })
  }
  return out
}
