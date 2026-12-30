// 构建：esbuild 打包 + 复制静态资源到 ext/（ext/ 即“加载解压缩的扩展”要选的目录）
import { build } from 'esbuild'
import { cpSync, rmSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname)
const out = join(root, 'ext')
const nm = join(root, 'node_modules')
const minify = process.env.MINIFY === '1'

rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })

await build({
  entryPoints: {
    loader: 'src/loader.js',
    content: 'src/content/index.js',
    background: 'src/background/index.js',
    viewer: 'src/viewer/index.js',
    settings: 'src/settings-entry.js',
  },
  outdir: join(out, 'dist'),
  outbase: 'src',
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['chrome110'],
  minify,
  legalComments: 'none',
  logLevel: 'warning',
})

const copy = (src, dest) => cpSync(join(root, src), join(out, dest), { recursive: true })
copy('src/manifest.json', 'manifest.json')
copy('src/content/content.css', 'dist/content.css')
copy('src/ui.css', 'dist/ui.css')
copy('src/pages/popup.html', 'popup/popup.html')
copy('src/pages/options.html', 'options/options.html')
copy('src/pages/viewer.html', 'viewer/viewer.html')
if (existsSync(join(root, 'icons'))) copy('icons', 'icons')
if (existsSync(join(root, '_locales'))) copy('_locales', '_locales')

// vendor：KaTeX、Mermaid、mammoth（DOCX 预览）均按需注入
cpSync(join(nm, 'katex/dist/katex.min.js'), join(out, 'vendor/katex/katex.min.js'))
cpSync(join(nm, 'katex/dist/katex.min.css'), join(out, 'vendor/katex/katex.min.css'))
cpSync(join(nm, 'katex/dist/fonts'), join(out, 'vendor/katex/fonts'), { recursive: true })
cpSync(join(nm, 'mermaid/dist/mermaid.min.js'), join(out, 'vendor/mermaid/mermaid.min.js'))
cpSync(join(nm, 'mammoth/mammoth.browser.min.js'), join(out, 'vendor/mammoth/mammoth.browser.min.js'))

// 第三方许可清单
const deps = Object.keys(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).dependencies)
const notices = deps.map((d) => { const p = JSON.parse(readFileSync(join(nm, d, 'package.json'), 'utf8')); return `${p.name} ${p.version} — ${typeof p.license === 'string' ? p.license : (p.license?.type || JSON.stringify(p.license))}` })
writeFileSync(join(out, 'THIRD-PARTY-NOTICES.txt'), 'MD Nav bundles the following open-source packages:\n\n' + notices.join('\n') + '\n')

const files = readdirSync(out, { recursive: true }).filter((f) => /\S/.test(f))
const kb = (p) => (statSync(join(out, p)).size / 1024).toFixed(0) + ' kB'
console.log('built ext/:', files.length, 'files;', ['dist/loader.js', 'dist/content.js', 'dist/background.js', 'dist/viewer.js', 'dist/settings.js', 'dist/content.css', 'vendor/katex/katex.min.js', 'vendor/mermaid/mermaid.min.js', 'vendor/mammoth/mammoth.browser.min.js'].map((f) => `${f} ${kb(f)}`).join(', '))
