// 扩展页：渲染“打开本地文件”传入的文本；支持拖放 .md 文件
import { loadSettings } from '../shared/settings.js'
import { createRenderer } from '../content/render.js'
import { createDocView } from '../content/view.js'
import { t } from '../shared/i18n.js'
import { decodeText } from '../shared/decode.js'

// 扩展页内直接用 <script> 加载扩展自带脚本（同源）
const once = (fn) => { let p; return () => (p ??= fn()) }
const scriptLoader = (file, globalName, css) => once(() => new Promise((res) => {
  if (globalThis[globalName]) return res(true)
  if (css) { const link = document.createElement('link'); link.rel = 'stylesheet'; link.href = chrome.runtime.getURL(css); document.head.append(link) }
  const s = document.createElement('script')
  s.src = chrome.runtime.getURL(file)
  s.onload = () => res(!!globalThis[globalName])
  s.onerror = () => res(false)
  document.head.append(s)
}))

async function main() {
  const params = new URLSearchParams(location.search)
  const key = 'viewer:' + params.get('id')
  let payload = null
  if (params.get('id')) {
    const store = await chrome.storage.local.get(key)
    payload = store[key] || null
    if (payload) chrome.storage.local.remove(key)
  }
  let settings = await loadSettings()
  const view = createDocView({
    renderer: createRenderer({ loadKatex: scriptLoader('vendor/katex/katex.min.js', 'katex', 'vendor/katex/katex.min.css') }),
    loadMermaid: scriptLoader('vendor/mermaid/mermaid.min.js', 'mermaid'),
  })
  document.body.replaceChildren(view.el)
  view.applySettings(settings)
  chrome.storage.onChanged.addListener(async (chg, area) => {
    if (area !== 'sync' || !chg.settings) return
    const wasTheme = settings.theme
    settings = chg.settings.newValue
    view.applySettings(settings)
    if (wasTheme !== settings.theme) view.refreshTheme()
    if (payload) await view.rerender({ keepScroll: true })
  })

  const open = async (file) => {
    payload = { name: file.name, text: decodeText(new Uint8Array(await file.arrayBuffer())) }
    await view.render(payload.text, { title: file.name })
  }
  addEventListener('dragover', (e) => e.preventDefault())
  addEventListener('drop', (e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) open(f).catch(console.error) })

  if (payload) await view.render(payload.text, { title: payload.name })
  else {
    const hint = document.createElement('div')
    hint.className = 'mdn-drop-hint'
    const h1 = document.createElement('h1')
    h1.textContent = 'MD Nav'
    const p = document.createElement('p')
    p.textContent = t('ui_drop_hint')
    hint.append(h1, p)
    view.doc.replaceChildren(hint)
    document.title = 'MD Nav'
  }
}
main().catch((e) => console.error('[MD Nav] viewer:', e))
