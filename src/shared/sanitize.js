// DOMPurify 配置：本地阅读器需要允许 file: 链接（默认规则会把它清掉）与 data: 图片（DOCX 内嵌）；KaTeX 输出需要 MathML 的 semantics/annotation
export const PURIFY = {
  ADD_TAGS: ['semantics', 'annotation', 'annotation-xml'],
  ADD_ATTR: ['encoding'],
  ALLOWED_URI_REGEXP: /^(?:(?:https?|file|data|mailto|tel|callto|sms|cid|xmpp|matrix):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
}
