// 渲染管线：FrontMatter → markdown-it（+ 插件、KaTeX、[[toc]]）→ 中和吞文标签 → DOMPurify
import MarkdownIt from 'markdown-it'
import footnote from 'markdown-it-footnote'
import deflist from 'markdown-it-deflist'
import abbr from 'markdown-it-abbr'
import mark from 'markdown-it-mark'
import ins from 'markdown-it-ins'
import sub from 'markdown-it-sub'
import sup from 'markdown-it-sup'
import taskLists from 'markdown-it-task-lists'
import multimd from 'markdown-it-multimd-table'
import { full as emoji } from 'markdown-it-emoji'
import DOMPurify from 'dompurify'
import GithubSlugger from 'github-slugger'
import hljs from './languages.js'
import { parseFrontmatter } from '../shared/frontmatter.js'
import { neutralize } from '../shared/neutralize.js'
import { buildToc } from '../shared/toc.js'
import { escapeHtml } from '../shared/util.js'
import { t } from '../shared/i18n.js'
import { PURIFY } from '../shared/sanitize.js'

export const hasMath = (s) => /\$\$[\s\S]*?\$\$/.test(s) || /\$[^\s$][^$\n]*?\$/.test(s)
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    const href = node.getAttribute('href') || ''
    if (/^https?:/i.test(href) && !href.startsWith(location.origin)) {
      node.setAttribute('target', '_blank')
      node.setAttribute('rel', 'noopener noreferrer')
    }
  }
})

// ---------- 数学公式规则 ----------
function katexHtml(tex, display) {
  if (!globalThis.katex) return `<span class="mdn-math-raw">${escapeHtml(tex)}</span>`
  try {
    return globalThis.katex.renderToString(tex, { displayMode: display, throwOnError: false, strict: false })
  } catch (e) {
    return `<span class="mdn-math-error" title="${escapeHtml(String(e.message || e))}">${escapeHtml(tex)}</span>`
  }
}

function mathInline(state, silent) {
  const src = state.src
  const start = state.pos
  if (src[start] !== '$' || (start > 0 && src[start - 1] === '\\') || src[start + 1] === '$') return false
  let end = src.indexOf('$', start + 1)
  while (end > 0 && src[end - 1] === '\\') end = src.indexOf('$', end + 1)
  if (end < 0) return false
  const tex = src.slice(start + 1, end)
  if (!tex || /^\s|\s$/.test(tex)) return false
  if (!silent) {
    const token = state.push('mdn_math_inline', '', 0)
    token.content = tex
  }
  state.pos = end + 1
  return true
}

function mathBlock(state, startLine, endLine, silent) {
  const lineOf = (n) => state.src.slice(state.bMarks[n] + state.tShift[n], state.eMarks[n])
  if (!/^\s*\$\$/.test(lineOf(startLine))) return false
  const push = (tex, lines) => {
    if (silent) return
    const token = state.push('mdn_math_block', 'div', 0)
    token.content = tex
    token.block = true
    token.map = [startLine, startLine + lines]
  }
  const same = /^\s*\$\$(.+?)\$\$\s*$/.exec(lineOf(startLine))
  if (same) {
    push(same[1], 1)
    state.line = startLine + 1
    return true
  }
  const lines = []
  for (let next = startLine + 1; next < endLine; next++) {
    const l = lineOf(next)
    const idx = l.indexOf('$$')
    if (idx >= 0) {
      lines.push(l.slice(0, idx))
      push(lines.join('\n'), next - startLine + 1)
      state.line = next + 1
      return true
    }
    lines.push(l)
  }
  return false
}

// ---------- 标题 id、[[toc]]、标题列表 ----------
const plainText = (inline) =>
  (inline?.children || []).filter((c) => ['text', 'code_inline', 'image', 'escape'].includes(c.type)).map((c) => c.content).join('')

function headingsAndToc(settings) {
  return (state) => {
    const slugger = new GithubSlugger()
    const headings = []
    const tocAt = []
    const tokens = state.tokens
    for (let i = 0; i < tokens.length; i++) {
      const tk = tokens[i]
      if (tk.type === 'heading_open') {
        const text = plainText(tokens[i + 1]).trim()
        const id = slugger.slug(text)
        tk.attrSet('id', id)
        headings.push({ level: +tk.tag.slice(1), id, text })
      } else if (tk.type === 'paragraph_open' && tokens[i + 1]?.type === 'inline' && /^\s*\[\[toc\]\]\s*$/i.test(tokens[i + 1].content)) {
        tocAt.push(i)
      }
    }
    if (tocAt.length && settings.plugins.toc) {
      const html = `<div class="mdn-toc"><div class="mdn-toc-title">${escapeHtml(t('ui_toc'))}</div>${buildToc(headings)}</div>`
      for (const i of tocAt.reverse()) {
        const tok = new state.Token('html_block', '', 0)
        tok.content = html
        tokens.splice(i, 3, tok)
      }
    }
    state.env.mdnHeadings = headings
  }
}

// ---------- 代码块 ----------
function fenceRenderer(settings) {
  return (tokens, idx) => {
    const tk = tokens[idx]
    const lang = ((tk.info || '').trim().split(/\s+/)[0] || '').toLowerCase()
    if (/^(mermaid|mmd)$/.test(lang) && settings.plugins.mermaid) {
      return `<pre class="mdn-mermaid-src"><code>${escapeHtml(tk.content)}</code></pre>\n`
    }
    let out = escapeHtml(tk.content)
    if (settings.plugins.syntax && lang && hljs.getLanguage(lang)) {
      out = hljs.highlight(tk.content, { language: lang, ignoreIllegals: true }).value
    }
    const cls = lang ? `hljs language-${escapeHtml(lang)}` : 'hljs'
    return `<pre class="mdn-code"${lang ? ` data-lang="${escapeHtml(lang)}"` : ''}><code class="${cls}">${out}</code></pre>\n`
  }
}

// multimd-table 的 table 规则每被问一次“表格是否从这一行开始”，都要从这一行扫到这段连续竖线行的末尾才判否；
// markdown-it 的段落规则会对段落里的每一行问一次，竖线一多，耗时随行数平方增长（#30）。
// 一次失败的扫描里，起始行之后被当作数据行读过的行都不是分隔行，从其中任意一行开始同样扫到同一处失败：
// 所以失败后记下扫描停在哪一行，中间的询问直接判否
function memoTable(rule) {
  const memos = new WeakMap() // 块解析状态 → 最近一次失败扫描的 { from, upto, endLine, blkIndent, marks }
  return (state, line, endLine, silent) => {
    const memo = memos.get(state)
    // 引用块和列表项会临时改写行首位置和缩进：只有问的是同一环境里的同一段行，上次失败的结论才作数
    if (memo && memo.from < line && line < memo.upto && memo.endLine === endLine && memo.blkIndent === state.blkIndent && memo.marks[line - memo.from - 1] === state.bMarks[line]) return false
    const ok = rule(state, line, endLine, silent)
    // 没有竖线的行不会被当作数据行，不用重放：否则不含竖线的长段落每次询问都要白扫一遍
    if (!ok && state.src.slice(state.bMarks[line], state.eMarks[line]).includes('|')) {
      // 插件的第一遍扫描只建 token、不改 state：换一个会记账的 Token 再扫一遍，就知道它把哪些行当作数据行读过。
      // 起始行自己是数据行、读过的行逐行相连时，上面的推论才成立
      const rows = []
      const probe = Object.create(state)
      probe.Token = function (type, tag, nesting) { const tk = new state.Token(type, tag, nesting); if (type === 'tr_open') rows.push(tk); return tk }
      rule(probe, line, endLine, true)
      if (rows.length && rows.every((tk, i) => tk.map[0] === line + i)) {
        const upto = line + rows.length
        memos.set(state, { from: line, upto, endLine, blkIndent: state.blkIndent, marks: state.bMarks.slice(line + 1, upto) })
      }
    }
    return ok
  }
}

// 按"影响解析的设置"缓存 markdown-it 实例
function createMd(settings, withMath) {
  const p = settings.plugins
  const md = new MarkdownIt({ html: true, breaks: p.breaks, linkify: p.linkify, typographer: p.typographer })
  if (p.footnote) md.use(footnote)
  if (p.deflist) md.use(deflist)
  if (p.abbr) md.use(abbr)
  if (p.mark) md.use(mark)
  if (p.ins) md.use(ins)
  if (p.sub) md.use(sub)
  if (p.sup) md.use(sup)
  if (p.tasklists) md.use(taskLists, { enabled: true, label: true })
  if (p.emoji) md.use(emoji)
  // markdown-it 15 的 utils 被冻结且移除了 assign，multimd-table 还在用：通过原型链垫片调用
  const shim = Object.create(md)
  shim.utils = Object.assign(Object.create(null), md.utils, { assign: Object.assign })
  // 插件只经 md.block.ruler.at('table', …) 注册规则：从这里拿到规则函数，包一层再挂到真正的 md 上
  shim.block = { ruler: { at: (name, fn, opts) => md.block.ruler.at(name, name === 'table' ? memoTable(fn) : fn, opts) } }
  multimd(shim, { multiline: true, rowspan: true, headerless: true })
  md.core.ruler.after('inline', 'mdn_headings_toc', headingsAndToc(settings))
  md.renderer.rules.fence = fenceRenderer(settings)
  md.renderer.rules.code_block = (tokens, idx) => `<pre class="mdn-code"><code class="hljs">${escapeHtml(tokens[idx].content)}</code></pre>\n`
  if (withMath) {
    md.inline.ruler.after('escape', 'mdn_math_inline', mathInline)
    md.block.ruler.before('blockquote', 'mdn_math_block', mathBlock, { alt: ['paragraph', 'reference', 'blockquote', 'list'] })
    md.renderer.rules.mdn_math_inline = (tokens, idx) => katexHtml(tokens[idx].content, false)
    md.renderer.rules.mdn_math_block = (tokens, idx) => `<div class="mdn-math-block">${katexHtml(tokens[idx].content, true)}</div>\n`
  }
  return md
}

export function createRenderer({ loadKatex }) {
  let cache = { key: '', md: null }
  const getMd = (settings, withMath) => {
    const p = settings.plugins
    const key = JSON.stringify([withMath, p.breaks, p.linkify, p.typographer, p.footnote, p.deflist, p.abbr, p.mark, p.ins, p.sub, p.sup, p.tasklists, p.emoji, p.syntax, p.mermaid, p.toc])
    if (!cache.md || cache.key !== key) cache = { key, md: createMd(settings, withMath) }
    return cache.md
  }

  async function render(src, settings) {
    const { meta, body } = settings.plugins.frontmatter ? parseFrontmatter(src) : { meta: null, body: src }
    const withMath = settings.plugins.katex && hasMath(body) ? !!(await loadKatex()) : false
    const env = {}
    const html = DOMPurify.sanitize(neutralize(getMd(settings, withMath).render(body, env)), PURIFY)
    return { html, meta, headings: env.mdnHeadings || [], hasMermaid: /class="mdn-mermaid-src"/.test(html) }
  }

  return { render }
}
