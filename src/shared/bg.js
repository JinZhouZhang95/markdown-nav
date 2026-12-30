// 与后台 Service Worker 通信的 Promise 封装
export function bg(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (res) => resolve(res || { ok: false, error: chrome.runtime.lastError?.message || 'no response' }))
    } catch (e) {
      resolve({ ok: false, error: String(e) })
    }
  })
}

export const bgRead = (url) => bg({ type: 'read', url })
export const bgBinary = (url) => bg({ type: 'binary', url }) // 最多 10 MB，返回 base64

// file:// 目录用 fetch 会永久挂起：改为隐藏 iframe 加载 Edge 的目录页，帧内 loader 把 HTML 经后台回传到这里
const waiting = new Map() // url -> { resolves: [], frame }
chrome.runtime.onMessage.addListener((msg) => {
  const w = waiting.get(msg?.url)
  if (msg?.type !== 'listing' || !w) return
  waiting.delete(msg.url)
  w.frame?.remove()
  for (const resolve of w.resolves) resolve({ ok: true, html: msg.html })
})
function listViaFrame(url) {
  return new Promise((resolve) => {
    const w = waiting.get(url) || { resolves: [], frame: null }
    w.resolves.push(resolve)
    if (!w.frame) {
      w.frame = document.createElement('iframe')
      w.frame.name = 'mdn-list-frame'
      w.frame.src = url
      w.frame.style.display = 'none'
      w.frame.setAttribute('aria-hidden', 'true')
      document.body.append(w.frame)
    }
    waiting.set(url, w)
    // 帧加载完仍没收到目录页（不存在/无权限）：快速失败，不等总超时
    w.frame.addEventListener('load', () => setTimeout(() => {
      const cur = waiting.get(url)
      if (cur?.resolves.includes(resolve)) settle({ ok: false, error: 'load failed' })
    }, 800))
    const settle = (res) => {
      const cur = waiting.get(url)
      if (!cur?.resolves.includes(resolve)) return
      cur.resolves = cur.resolves.filter((x) => x !== resolve)
      if (!cur.resolves.length) { waiting.delete(url); cur.frame?.remove() }
      resolve(res)
    }
    setTimeout(() => settle({ ok: false, error: 'timeout' }), 4000)
  })
}

export const bgList = (url) => (/^file:\/\/[^?#]*\/$/.test(url) ? listViaFrame(url) : bg({ type: 'list', url }))

// 把扩展自带的脚本注入当前页的隔离环境（KaTeX / Mermaid 按需加载）
export const bgInject = (files) => bg({ type: 'inject', files })
