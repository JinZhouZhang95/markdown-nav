// 通用工具：URL/文件名处理、扩展名判断
export const MD_RE = /\.(?:md|markdown|mdown|mkd|mkdn|mdx|mdc)$/i
export const TXT_RE = /\.txt$/i

export function isMdUrl(url) {
  try { return MD_RE.test(new URL(url).pathname) } catch { return false }
}
export function isTxtUrl(url) {
  try { return TXT_RE.test(new URL(url).pathname) } catch { return false }
}

export function decodeSafe(s) {
  try { return decodeURIComponent(s) } catch { return s }
}

// 文件名（已解码）；目录 URL 返回 ''
export function fileName(url) {
  try {
    const p = new URL(url).pathname
    return decodeSafe(p.slice(p.lastIndexOf('/') + 1))
  } catch { return '' }
}

// 所在目录 URL（以 / 结尾，去掉 query/hash）
export function dirname(url) {
  const u = new URL(url)
  u.search = ''
  u.hash = ''
  if (!u.pathname.endsWith('/')) u.pathname = u.pathname.slice(0, u.pathname.lastIndexOf('/') + 1)
  return u.href
}

// 上级目录 URL；已在根目录（盘符根或站点根）时返回 null
export function parentDir(dirUrl) {
  const u = new URL(dirUrl)
  const segs = u.pathname.split('/').filter(Boolean)
  if (segs.length <= (u.protocol === 'file:' ? 1 : 0)) return null
  segs.pop()
  u.pathname = '/' + segs.join('/') + (segs.length ? '/' : '')
  u.search = ''
  u.hash = ''
  return u.href
}

export function joinUrl(dirUrl, name) {
  return dirUrl + encodeURIComponent(name)
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
}

export function formatSize(n) {
  if (!n) return ''
  const units = ['B', 'kB', 'MB', 'GB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return (i ? v.toFixed(1) : v) + ' ' + units[i]
}

export function formatTime(sec) {
  if (!sec) return ''
  const d = new Date(sec * 1000)
  const z = (x) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`
}

export function isDark(theme) {
  return theme === 'dark' || (theme === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches)
}

// 用户输入 → 目录 URL：支持 file:///… 、http(s)://…、Windows 路径（含 UNC）、相对当前根目录的路径；无效返回 null
export function toDirUrl(input, base) {
  const s = input.trim()
  try {
    if (/^(file|https?):\/\//i.test(s)) {
      const u = new URL(s)
      if (!u.pathname.endsWith('/')) u.pathname += '/'
      u.search = ''
      u.hash = ''
      return u.href
    }
    if (/^[a-zA-Z]:[\\/]/.test(s) || /^\\\\/.test(s)) {
      const unc = /^\\\\/.test(s)
      const parts = s.split(/[\\/]/).filter(Boolean).map((p, i) => (!unc && i === 0 && /^[a-zA-Z]:$/.test(p) ? p.toUpperCase() : encodeURIComponent(p))) // 盘符冒号不编码；盘符统一成大写：Edge 打开 file:// 地址时把盘符规范成大写，目录页按帧地址回报，根目录要和它对得上
      return (unc ? 'file://' : 'file:///') + parts.join('/') + '/'
    }
    const u = new URL(s, base)
    if (!u.pathname.endsWith('/')) u.pathname += '/'
    u.search = ''
    u.hash = ''
    return u.href
  } catch {
    return null
  }
}

// file:// 页面不允许改地址栏路径，只能改 # 之后：用 hash 记录页内切换后的当前文件，形式 #mdn=<文件 URL>[#<标题 id> | #mdn-q=<关键词>]
export function routeHash(url) {
  const [base, frag] = String(url).split('#')
  return '#mdn=' + base + (frag ? '#' + frag : '')
}

// 解析 location.hash：{ url: hash 路由的文件（无则 ''）, heading: 标题 id, q: 搜索高亮词 }
export function parseHash(hash) {
  const h = String(hash || '')
  const m = /^#mdn=([^#]+)(?:#(.*))?/.exec(h)
  const rest = m ? m[2] || '' : h.replace(/^#/, '')
  const q = /^mdn-q=(.+)$/.exec(rest)
  return { url: m ? m[1] : '', heading: q ? '' : decodeSafe(rest), q: q ? decodeSafe(q[1]) : '' } // url 保持已编码形式，与 new URL().href 可直接比较
}

// 文件类型（决定页内预览方式，同 pi-web）：md | txt | image | audio | video | pdf | docx | html | text
const KIND_RE = {
  image: /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i,
  audio: /\.(?:mp3|wav|ogg|oga|opus|m4a|aac|flac|weba)$/i,
  video: /\.(?:mp4|m4v|webm|mov|ogv)$/i,
  pdf: /\.pdf$/i,
  docx: /\.docx$/i,
  html: /\.(?:html?|xhtml)$/i,
}
export function fileKind(url) {
  if (isMdUrl(url)) return 'md'
  if (isTxtUrl(url)) return 'txt'
  for (const [k, re] of Object.entries(KIND_RE)) if (re.test(url.split(/[?#]/)[0])) return k
  return 'text'
}

// 按扩展名取小写后缀（无扩展名返回 ''）
export function extOf(url) {
  const name = fileName(url).toLowerCase()
  const i = name.lastIndexOf('.')
  return i > 0 ? name.slice(i + 1) : ''
}

// 二进制判断：前 8 KB 含 NUL，或无法解码的字符占比过高
export function looksBinary(text) {
  const s = text.slice(0, 8192)
  if (!s.length) return false
  if (s.includes('\u0000')) return true
  let bad = 0
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 0xfffd) bad++
  return bad / s.length > 0.1
}

// 相对根目录的显示路径（根目录本身显示其文件夹名）；根外文件返回完整路径
export function relPath(url, root) {
  if (!root || !url.startsWith(root)) return displayPath(url)
  const rel = decodeSafe(url.slice(root.length))
  return rel || decodeSafe(root.replace(/\/$/, '').split('/').pop() || '/')
}

// 目录 URL 是否在根目录下（本地目录用）：文件系统不区分大小写，地址栏里的路径与根目录输入框里的大小写可以不同，却是同一个目录
export function inRoot(url, root) {
  return url.toLowerCase().startsWith(root.toLowerCase())
}

// 目录 URL → 显示用路径：file:///E:/x/y/ → E:\x\y\，UNC → \\server\share\，其他原样
export function displayPath(url) {
  try {
    const u = new URL(url)
    if (u.protocol !== 'file:') return u.href
    const p = decodeSafe(u.pathname).replace(/\//g, '\\')
    return u.host ? `\\\\${u.host}${p}` : p.replace(/^\\([a-zA-Z]:)/, '$1')
  } catch {
    return url
  }
}
