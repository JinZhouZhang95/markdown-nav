// 设置表单：popup 与选项页共用；改动直接写 storage.sync，内容脚本监听 storage.onChanged
import { DEFAULTS, SCHEMA, get, set, loadSettings } from './shared/settings.js'
import { t } from './shared/i18n.js'
import { decodeText } from './shared/decode.js'

const labelKey = (key) => 's_' + key.replace(/\./g, '_')

export async function mountSettingsForm(root, { withOpenFile = false } = {}) {
  let settings = await loadSettings()
  root.innerHTML = ''
  const save = async () => chrome.storage.sync.set({ settings })
  const persist = async () => { await save(); if (withOpenFile) repaintVisibility() }

  for (const item of SCHEMA) {
    if (item.section) { const h = document.createElement('h3'); h.textContent = t(item.section); root.append(h); continue }
    const row = document.createElement('label')
    row.className = 'mdn-set-row'
    const name = document.createElement('span')
    name.textContent = t(labelKey(item.key))
    let input
    if (item.type === 'bool') {
      input = document.createElement('input')
      input.type = 'checkbox'
      input.checked = !!get(settings, item.key)
      input.addEventListener('change', async () => { set(settings, item.key, input.checked); await persist() })
    } else if (item.type === 'select') {
      input = document.createElement('select')
      for (const [value, key] of item.options) { const o = document.createElement('option'); o.value = value; o.textContent = t(key); input.append(o) }
      input.value = String(get(settings, item.key))
      input.addEventListener('change', async () => { set(settings, item.key, input.value); await persist() })
    } else {
      input = document.createElement('input')
      input.type = 'number'
      for (const k of ['min', 'max', 'step']) if (item[k] != null) input[k] = item[k]
      input.value = get(settings, item.key)
      input.addEventListener('change', async () => {
        const v = Number(input.value)
        if (!Number.isFinite(v)) { input.value = get(settings, item.key); return }
        set(settings, item.key, Math.min(item.max, Math.max(item.min, v)))
        input.value = get(settings, item.key)
        await persist()
      })
    }
    row.append(name, input)
    root.append(row)
    row.dataset.key = item.key
  }

  // 条件显示：自定义宽度仅在 width=custom 时；刷新间隔仅在 autoRefresh 时
  function repaintVisibility() {
    root.querySelector('[data-key=customWidth]').hidden = settings.width !== 'custom'
    root.querySelector('[data-key=refreshMs]').hidden = !settings.autoRefresh
    root.querySelector('[data-key=sideWidth]').hidden = !settings.sidebar
  }
  repaintVisibility()

  const actions = document.createElement('div')
  actions.className = 'mdn-set-actions'
  if (withOpenFile) {
    const open = document.createElement('button')
    open.type = 'button'
    open.textContent = t('ui_open_file')
    const file = document.createElement('input')
    file.type = 'file'
    file.accept = '.md,.markdown,.mdown,.mkd,.mkdn,.txt,.text'
    file.hidden = true
    file.addEventListener('change', async () => {
      const f = file.files[0]
      if (!f) return
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
      await chrome.storage.local.set({ ['viewer:' + id]: { name: f.name, text: decodeText(new Uint8Array(await f.arrayBuffer())) } })
      chrome.tabs.create({ url: chrome.runtime.getURL('viewer/viewer.html?id=' + id) })
    })
    open.addEventListener('click', () => file.click())
    actions.append(open, file)
  }
  const reset = document.createElement('button')
  reset.type = 'button'
  reset.textContent = t('ui_reset')
  reset.addEventListener('click', async () => {
    if (!confirm(t('ui_reset_confirm'))) return
    settings = structuredClone(DEFAULTS)
    await save()
    mountSettingsForm(root, { withOpenFile })
  })
  actions.append(reset)
  root.append(actions)
}
