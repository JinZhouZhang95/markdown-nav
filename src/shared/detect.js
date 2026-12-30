// 判断当前页面类型：folder（目录索引页）| markdown | txt | other
import { isMdUrl, isTxtUrl } from './util.js'

// http(s) 目录索引页：Chromium/Python 的 "Index of" 标题或 #tbody，Apache 的排序链接
const isHttpListing = () =>
  location.pathname.endsWith('/') && document.contentType === 'text/html' &&
  (/^(Index of|Directory listing for)/.test(document.title) || !!document.getElementById('tbody') || !!document.querySelector('a[href="?C=N;O=A"]'))

export function detectKind() {
  const url = location.href
  if (location.protocol === 'file:') {
    const p = location.pathname
    if (p.endsWith('/') || p === '') return 'folder'
    if (isMdUrl(url)) return 'markdown'
    if (isTxtUrl(url)) return 'txt'
    return 'other'
  }
  if (location.protocol !== 'http:' && location.protocol !== 'https:') return 'other'
  if (isHttpListing()) return 'folder'
  const ct = document.contentType || ''
  if (!/^text\/(?:plain|markdown|x-markdown)\b/.test(ct)) return 'other'
  if (isMdUrl(url) || /markdown/.test(ct)) return 'markdown'
  if (isTxtUrl(url)) return 'txt'
  return 'other'
}
