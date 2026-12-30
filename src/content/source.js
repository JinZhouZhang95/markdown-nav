// 源码视图高亮：扩展名是已注册语言则按语言高亮，否则小文件自动识别；过大的文件只转义不高亮（同 pi-web 的轻量回退）
import hljs from './languages.js'
import { escapeHtml } from '../shared/util.js'

const BY_LANG_MAX = 400 * 1024 // 字符
const AUTO_MAX = 50 * 1024

export const isKnownLang = (ext) => !!ext && !!hljs.getLanguage(ext)
// 标题栏显示的语言名（Python → python）；未注册的扩展名原样显示
export const langName = (ext) => (isKnownLang(ext) ? hljs.getLanguage(ext).name : ext || 'text').toLowerCase()

export function highlightSource(text, lang) {
  if (lang && isKnownLang(lang)) return text.length > BY_LANG_MAX ? escapeHtml(text) : hljs.highlight(text, { language: lang, ignoreIllegals: true }).value
  return text.length > AUTO_MAX ? escapeHtml(text) : hljs.highlightAuto(text).value
}
