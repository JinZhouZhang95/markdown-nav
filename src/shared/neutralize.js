// 把会"吞掉后文"的裸 HTML 标签转义成文本（在 DOMPurify 之前执行，保住后文）
export function neutralize(html) {
  return html
    .replace(/<(\/?)(script|plaintext)\b([^>]*)>/gi, '&lt;$1$2$3&gt;')
    .replace(/<(title|textarea|iframe|template|noscript|noembed|noframes|xmp|style)\b([^>]*)>(?![\s\S]*?<\/\1\s*>)/gi, '&lt;$1$2&gt;')
    .replace(/<!--(?![\s\S]*?-->)/g, '&lt;!--')
}
