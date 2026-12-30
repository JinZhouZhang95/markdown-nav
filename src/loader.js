// 轻量 loader：每个页面（含子帧）都会注入，只判断“是不是要接管的页面”，是则请求后台注入主包
import { detectKind } from './shared/detect.js'

;(async () => {
  try {
    if (window.name === 'mdn-list-frame') {
      // 隐藏目录帧：file:// 目录无法 fetch（请求会挂起），这里把 Edge 自己渲染的目录页 HTML 回传，后台转交请求方
      if (document.readyState !== 'complete') await new Promise((r) => addEventListener('load', r, { once: true }))
      await chrome.runtime.sendMessage({ type: 'listing', url: location.href, html: document.documentElement.outerHTML })
      return
    }
    if (window.top !== window) return
    const kind = detectKind()
    if (kind === 'other') return
    const { settings = {} } = await chrome.storage.sync.get('settings')
    if (kind === 'txt' && settings.renderTxt === false) return
    if (kind === 'folder' ? settings.renderFolder === false : settings.enabled === false) return
    const res = await chrome.runtime.sendMessage({ type: 'boot' })
    if (res && res.ok === false) console.error('[MD Nav] 注入主包失败:', res.error)
  } catch (e) {
    console.error('[MD Nav] loader:', e)
  }
})()
