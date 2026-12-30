// 大纲：由标题列表生成嵌套 <ul>（纯函数，便于测试）；跳级标题挂到最近的更高级标题下
import { escapeHtml } from './util.js'

export function buildToc(headings) {
  if (!headings.length) return ''
  const root = { level: 0, children: [] }
  const stack = [root]
  for (const h of headings) {
    const node = { level: h.level, id: h.id, text: h.text, children: [] }
    while (stack.length > 1 && stack[stack.length - 1].level >= h.level) stack.pop()
    stack[stack.length - 1].children.push(node)
    stack.push(node)
  }
  const render = (n) => (n.children.length ? '<ul>' + n.children.map((c) => `<li><a href="#${escapeHtml(c.id)}">${escapeHtml(c.text)}</a>${render(c)}</li>`).join('') + '</ul>' : '')
  return render(root)
}
