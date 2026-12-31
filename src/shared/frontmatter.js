// FrontMatter：只做够用的解析（顶层 key: value、行内数组、"- 列表"、TOML 的 key = value、JSON）
export function parseFrontmatter(src) {
  const m = /^(---|\+\+\+|\{)\r?\n([\s\S]*?)\r?\n(---|\+\+\+|\})\r?\n/.exec(src)
  if (!m) return { meta: null, body: src }
  const [, open, raw, close] = m
  if ((open === '---' && close !== '---') || (open === '+++' && close !== '+++') || (open === '{' && close !== '}')) return { meta: null, body: src }
  // 块里第一条非空、非注释的行必须是「键: 值」（TOML 为「键 = 值」），否则开头的 --- 只是分隔线
  const first = raw.split(/\r?\n/).find((l) => l.trim() && !l.trimStart().startsWith('#'))
  if (open !== '{' && !(first && (open === '+++' ? /^[^\s#=]+\s*=/.test(first) : /^\S[^:]*:/.test(first)))) return { meta: null, body: src }
  let meta = null
  if (open === '{') {
    try { meta = JSON.parse('{' + raw + '}') } catch { meta = null }
  } else {
    meta = open === '+++' ? parseLines(raw, '=') : parseLines(raw, ':')
  }
  return { meta, body: src.slice(m[0].length) }
}

const unquote = (v) => {
  v = v.trim()
  if (/^".*"$/.test(v) || /^'.*'$/.test(v)) v = v.slice(1, -1)
  if (/^\[.*\]$/.test(v)) return v.slice(1, -1).split(',').map(unquote).filter(Boolean)
  if (/^(true|false)$/i.test(v)) return v.toLowerCase() === 'true'
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v)
  return v
}

function parseLines(raw, sep) {
  const meta = {}
  let lastKey = null
  for (const line of raw.split(/\r?\n/)) {
    const list = /^\s+-\s+(.*)$/.exec(line)
    if (list && lastKey) {
      const arr = (meta[lastKey] = Array.isArray(meta[lastKey]) ? meta[lastKey] : [])
      arr.push(unquote(list[1]))
      continue
    }
    const re = sep === '=' ? /^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/ : /^([^\s:#][^:]*?)\s*:\s*(.*)$/
    const kv = re.exec(line)
    if (!kv) continue
    meta[kv[1]] = unquote(kv[2])
    lastKey = kv[1]
  }
  return meta
}
