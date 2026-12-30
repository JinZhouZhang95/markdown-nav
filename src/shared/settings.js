// 设置：默认值、表单 schema（popup/选项页共用）、读写（storage.sync）
export const DEFAULTS = {
  enabled: true,
  theme: 'auto', // auto | light | dark
  raw: false,
  font: 'sans', // sans | serif | mono
  fontSize: 16,
  width: 'centered', // auto | centered | custom
  customWidth: 900,
  codeWrap: false,
  wideTable: true,
  sidebar: true,
  sideWidth: 300,
  showAllFiles: false, // 侧栏「眼睛」：显示全部文件（含非 Markdown 与 . 开头的隐藏文件；隐藏项变淡）
  autoRefresh: true,
  refreshMs: 2000,
  renderTxt: true,
  renderFolder: true,
  plugins: {
    syntax: true, mermaid: true, katex: true, emoji: true, toc: true, alerts: true, frontmatter: true,
    footnote: true, tasklists: true, deflist: true, abbr: true, ins: true, mark: true, sub: true, sup: true,
    linkify: true, typographer: false, breaks: false,
  },
}

// label 为 i18n key；options 为 [值, i18n key]
export const SCHEMA = [
  { section: 's_section_general' },
  { key: 'enabled', type: 'bool' },
  { key: 'theme', type: 'select', options: [['auto', 's_theme_auto'], ['light', 's_theme_light'], ['dark', 's_theme_dark']] },
  { key: 'font', type: 'select', options: [['sans', 's_font_sans'], ['serif', 's_font_serif'], ['mono', 's_font_mono']] },
  { key: 'fontSize', type: 'number', min: 10, max: 40 },
  { key: 'width', type: 'select', options: [['auto', 's_width_auto'], ['centered', 's_width_centered'], ['custom', 's_width_custom']] },
  { key: 'customWidth', type: 'number', min: 320, max: 10000 },
  { key: 'codeWrap', type: 'bool' },
  { key: 'wideTable', type: 'bool' },
  { key: 'sidebar', type: 'bool' },
  { key: 'sideWidth', type: 'number', min: 180, max: 800 },
  { key: 'autoRefresh', type: 'bool' },
  { key: 'refreshMs', type: 'number', min: 500, max: 60000, step: 500 },
  { key: 'renderTxt', type: 'bool' },
  { key: 'renderFolder', type: 'bool' },
  { section: 's_section_plugins' },
  { key: 'plugins.syntax', type: 'bool' },
  { key: 'plugins.mermaid', type: 'bool' },
  { key: 'plugins.katex', type: 'bool' },
  { key: 'plugins.emoji', type: 'bool' },
  { key: 'plugins.toc', type: 'bool' },
  { key: 'plugins.alerts', type: 'bool' },
  { key: 'plugins.frontmatter', type: 'bool' },
  { key: 'plugins.footnote', type: 'bool' },
  { key: 'plugins.tasklists', type: 'bool' },
  { key: 'plugins.deflist', type: 'bool' },
  { key: 'plugins.abbr', type: 'bool' },
  { key: 'plugins.ins', type: 'bool' },
  { key: 'plugins.mark', type: 'bool' },
  { key: 'plugins.sub', type: 'bool' },
  { key: 'plugins.sup', type: 'bool' },
  { key: 'plugins.linkify', type: 'bool' },
  { key: 'plugins.typographer', type: 'bool' },
  { key: 'plugins.breaks', type: 'bool' },
]

export function get(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj)
}
export function set(obj, path, value) {
  const ks = path.split('.')
  const last = ks.pop()
  const target = ks.reduce((o, k) => (o[k] ??= {}), obj)
  target[last] = value
}

function merge(base, patch) {
  const out = Array.isArray(base) ? [...base] : { ...base }
  for (const [k, v] of Object.entries(patch || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && typeof base?.[k] === 'object' ? merge(base[k], v) : v
  }
  return out
}

export async function loadSettings() {
  const { settings } = await chrome.storage.sync.get('settings')
  return merge(DEFAULTS, settings)
}

export async function saveSettings(patch) {
  const cur = await loadSettings()
  const next = merge(cur, patch)
  await chrome.storage.sync.set({ settings: next })
  return next
}
