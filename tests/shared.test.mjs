import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseFrontmatter } from '../src/shared/frontmatter.js'
import { parseListing, parseChromiumListing, parseAnchorListing } from '../src/shared/listing.js'
import { neutralize } from '../src/shared/neutralize.js'
import { buildToc } from '../src/shared/toc.js'
import { dirname, parentDir, fileName, joinUrl, isMdUrl, toDirUrl, routeHash, parseHash, fileKind, extOf, looksBinary, relPath } from '../src/shared/util.js'

test('frontmatter: yaml 顶层键、行内数组、布尔', () => {
  const r = parseFrontmatter('---\ntitle: 测试文档\ntags: [a, "b c"]\ndraft: false\nnum: 3\n---\n# Body\n')
  assert.deepEqual(r.meta, { title: '测试文档', tags: ['a', 'b c'], draft: false, num: 3 })
  assert.equal(r.body, '# Body\n')
})

test('frontmatter: "- 列表"、TOML、无 frontmatter', () => {
  assert.deepEqual(parseFrontmatter('---\ntags:\n  - x\n  - y\n---\nb').meta, { tags: ['x', 'y'] })
  assert.deepEqual(parseFrontmatter('+++\ntitle = "T"\nweight = 2\n+++\nb').meta, { title: 'T', weight: 2 })
  const no = parseFrontmatter('# not fm\n---\ntitle: x\n')
  assert.equal(no.meta, null)
  assert.equal(no.body, '# not fm\n---\ntitle: x\n')
  assert.equal(parseFrontmatter('---\nunclosed\n').meta, null)
})

test('frontmatter: 开头的 --- 或 +++ 是分隔线时不当 FrontMatter', () => {
  const hr = '---\n\n第一段\n\n---\n\n第二段\n'
  assert.deepEqual(parseFrontmatter(hr), { meta: null, body: hr })
  const hrToml = '+++\n\n第一段\n\n+++\n\n第二段\n'
  assert.deepEqual(parseFrontmatter(hrToml), { meta: null, body: hrToml })
  assert.deepEqual(parseFrontmatter('---\n---\n正文'), { meta: null, body: '---\n---\n正文' })
})

test('frontmatter: 注释行之后的第一行是「键: 值」才算 FrontMatter', () => {
  assert.deepEqual(parseFrontmatter('---\n# 注释\ntitle: T\n---\n正文'), { meta: { title: 'T' }, body: '正文' })
})

test('listing: Chromium file:// addRow 格式', () => {
  const html = `<script>function addRow(name, url, isdir,\n    size, size_string, date_modified, date_modified_string) {\n}</script>
<script>addRow("node_modules","node_modules",1,0,"0 B",1798446865,"2026/12/28 16:34:25")
addRow("a.md","a.md",0,885,"885 B",1798446807,"2026/12/28 16:33:27")
addRow("中文 目录","中文 目录",1,0,"0 B",1,"x")
addRow("..","..",1,0,"",0,"")
</script>`
  const dir = 'file:///E:/docs/'
  const entries = parseListing(html, dir)
  assert.deepEqual(entries.map((e) => e.name), ['node_modules', 'a.md', '中文 目录'])
  assert.deepEqual(entries[0], { name: 'node_modules', url: 'file:///E:/docs/node_modules/', isDir: true, size: 0, mtime: 1798446865 })
  assert.equal(entries[1].isDir, false)
  assert.equal(entries[1].url, 'file:///E:/docs/a.md')
  assert.equal(entries[2].url, 'file:///E:/docs/' + encodeURIComponent('中文 目录') + '/')
})

// Edge 159 的 file:// 目录页：名字含中文、空格、% 等时 url 参数是已编码的形式（与 name 不同）；url 与 name 相同的是无需编码的原名
test('listing: Edge 159 对含中文、空格、% 的名字传入已编码的 url', () => {
  // 条目地址 = 目录地址 + encodeURIComponent(文件名)，目录再加 /
  const html = `<script>addRow("目录 空格","%E7%9B%AE%E5%BD%95%20%E7%A9%BA%E6%A0%BC",1,0,"0 B",1798625506,"2026/12/30 18:11:46")
addRow("Q&A","Q&A",1,0,"0 B",1798625506,"2026/12/30 18:11:46")
addRow("100%.txt","100%25.txt",0,1,"1 B",1798625506,"2026/12/30 18:11:46")
addRow("笔记 说明.txt","%E7%AC%94%E8%AE%B0%20%E8%AF%B4%E6%98%8E.txt",0,6,"6 B",1798625506,"2026/12/30 18:11:46")
addRow("表格.xlsx","%E8%A1%A8%E6%A0%BC.xlsx",0,1,"1 B",1798625506,"2026/12/30 18:11:46")
addRow("a&b.txt","a&b.txt",0,1,"1 B",1798625506,"2026/12/30 18:11:46")
addRow("it's.md","it's.md",0,1,"1 B",1798625506,"2026/12/30 18:11:46")
</script>`
  const dir = 'file:///E:/docs/'
  const entries = parseListing(html, dir)
  assert.deepEqual(entries.map((e) => e.name), ['目录 空格', 'Q&A', '100%.txt', '笔记 说明.txt', '表格.xlsx', 'a&b.txt', "it's.md"])
  for (const e of entries) assert.equal(e.url, dir + encodeURIComponent(e.name) + (e.isDir ? '/' : ''), e.name)
})

test('listing: 服务器 <a href> 列表', () => {
  const html = `<h1>Directory listing for /docs/</h1><hr><ul>
<li><a href="../">../</a></li>
<li><a href="?C=N;O=A">Name</a></li>
<li><a href="sub/">sub/</a></li>
<li><a href="b%20note.md">b note.md</a></li>
<li><a href="c.txt">c.txt</a></li></ul>`
  const entries = parseAnchorListing(html, 'http://h/docs/')
  assert.deepEqual(entries.map((e) => [e.name, e.isDir]), [['sub', true], ['b note.md', false], ['c.txt', false]])
  assert.equal(entries[1].url, 'http://h/docs/b%20note.md')
  assert.deepEqual(parseListing(html, 'http://h/docs/'), entries)
})

test('neutralize: 吞文标签被转义，正常 HTML 保留', () => {
  assert.equal(neutralize('<strong>principle-<title></strong> x'), '<strong>principle-&lt;title&gt;</strong> x')
  assert.equal(neutralize('<p>x <script>a</script> y</p>'), '<p>x &lt;script&gt;a&lt;/script&gt; y</p>')
  assert.equal(neutralize('before <!-- oops\nafter'), 'before &lt;!-- oops\nafter')
  assert.equal(neutralize('a <!-- c --> b'), 'a <!-- c --> b')
  assert.equal(neutralize('<textarea rows=3>abc'), '&lt;textarea rows=3&gt;abc')
  assert.equal(neutralize('<iframe src="x">\n'), '&lt;iframe src="x"&gt;\n')
  assert.equal(neutralize('<iframe src="x"></iframe> <title>T</title>\n'), '<iframe src="x"></iframe> <title>T</title>\n')
  assert.equal(neutralize('<details><summary>S</summary>body</details><br><kbd>Ctrl</kbd><img src="a.png">'), '<details><summary>S</summary>body</details><br><kbd>Ctrl</kbd><img src="a.png">')
  assert.equal(neutralize('<svg><style>a{color:red}</style></svg>'), '<svg><style>a{color:red}</style></svg>')
})

test('toc: 嵌套列表与跳级', () => {
  const html = buildToc([{ level: 1, id: 'a', text: 'A <b>' }, { level: 2, id: 'b', text: 'B' }, { level: 4, id: 'c', text: 'C' }])
  assert.equal(html, '<ul><li><a href="#a">A &lt;b&gt;</a><ul><li><a href="#b">B</a><ul><li><a href="#c">C</a></li></ul></li></ul></li></ul>')
  assert.equal(buildToc([]), '')
})

test('util: 目录与文件名', () => {
  assert.equal(dirname('file:///E:/a/b/c.md?x#y'), 'file:///E:/a/b/')
  assert.equal(parentDir('file:///E:/a/b/'), 'file:///E:/a/')
  assert.equal(parentDir('file:///E:/'), null)
  assert.equal(fileName('file:///E:/a/%E4%B8%AD.md'), '中.md')
  assert.equal(joinUrl('file:///E:/', 'a b.md'), 'file:///E:/a%20b.md')
  assert.equal(isMdUrl('http://h/x.markdown?y'), true)
  assert.equal(isMdUrl('http://h/x.txt'), false)
})

test('toDirUrl: Windows 路径 / UNC / URL / 相对路径 / 非法', () => {
  assert.equal(toDirUrl('E:\\docs\\我的 文件', 'file:///x/'), 'file:///E:/docs/%E6%88%91%E7%9A%84%20%E6%96%87%E4%BB%B6/')
  assert.equal(toDirUrl('e:/a/b/', 'file:///x/'), 'file:///e:/a/b/')
  assert.equal(toDirUrl('\\\\srv\\share\\dir', 'file:///x/'), 'file://srv/share/dir/')
  assert.equal(toDirUrl('file:///E:/x', 'file:///x/'), 'file:///E:/x/')
  assert.equal(toDirUrl('http://h/x?y=1', 'file:///x/'), 'http://h/x/')
  assert.equal(toDirUrl('../sibling', 'file:///E:/a/b/'), 'file:///E:/a/sibling/')
  assert.equal(toDirUrl('', 'file:///E:/a/'), 'file:///E:/a/')
  assert.equal(toDirUrl('http://', 'file:///E:/a/'), null)
})

test('parseHash: 标题锚点 / 搜索高亮 / file:// hash 路由', () => {
  assert.deepEqual(parseHash(''), { url: '', heading: '', q: '' })
  assert.deepEqual(parseHash('#intro'), { url: '', heading: 'intro', q: '' })
  assert.deepEqual(parseHash('#mdn-q=needle%20word'), { url: '', heading: '', q: 'needle word' })
  assert.deepEqual(parseHash('#mdn=file:///E:/docs/b.md'), { url: 'file:///E:/docs/b.md', heading: '', q: '' })
  assert.deepEqual(parseHash('#mdn=file:///E:/docs/b.md#intro'), { url: 'file:///E:/docs/b.md', heading: 'intro', q: '' })
  assert.deepEqual(parseHash('#mdn=file:///E:/docs/b.md#mdn-q=x'), { url: 'file:///E:/docs/b.md', heading: '', q: 'x' })
  assert.deepEqual(parseHash('#mdn=file:///E:/%E4%B8%AD.md#%E6%A0%87%E9%A2%98'), { url: 'file:///E:/%E4%B8%AD.md', heading: '标题', q: '' })
})

test('routeHash: 文件 URL（可带 # 锚点）→ #mdn= 路由', () => {
  assert.equal(routeHash('file:///E:/docs/a.md'), '#mdn=file:///E:/docs/a.md')
  assert.equal(routeHash('file:///E:/docs/a.md#intro'), '#mdn=file:///E:/docs/a.md#intro')
  assert.equal(routeHash('file:///E:/docs/a.md#mdn-q=abc'), '#mdn=file:///E:/docs/a.md#mdn-q=abc')
  assert.deepEqual(parseHash(routeHash('file:///E:/docs/a.md#intro')), { url: 'file:///E:/docs/a.md', heading: 'intro', q: '' })
})

test('fileKind / extOf: 按 URL 判定预览类型', () => {
  assert.equal(fileKind('file:///E:/a.markdown'), 'md')
  assert.equal(fileKind('http://h/x.txt'), 'txt')
  assert.equal(fileKind('file:///E:/p.PNG'), 'image')
  assert.equal(fileKind('file:///E:/a.mp3'), 'audio')
  assert.equal(fileKind('file:///E:/a.webm'), 'video')
  assert.equal(fileKind('file:///E:/a.pdf'), 'pdf')
  assert.equal(fileKind('file:///E:/a.docx'), 'docx')
  assert.equal(fileKind('file:///E:/a.htm?x#y'), 'html')
  assert.equal(fileKind('file:///E:/a.py'), 'text')
  assert.equal(fileKind('file:///E/noext'), 'text')
  assert.equal(extOf('file:///E:/a/b.PY?x'), 'py')
  assert.equal(extOf('file:///E/noext'), '')
})

test('looksBinary: NUL 或大量无法解码的字符', () => {
  assert.equal(looksBinary('# hello\nworld'), false)
  assert.equal(looksBinary(''), false)
  assert.equal(looksBinary('abc\u0000def'), true)
  assert.equal(looksBinary('ab'.repeat(100) + '\ufffd'.repeat(50)), true)
  assert.equal(looksBinary('中文文本'.repeat(100) + '\ufffd'), false)
})

test('relPath: 相对根目录；根外给完整路径', () => {
  assert.equal(relPath('file:///E:/docs/sub/b.md', 'file:///E:/docs/'), 'sub/b.md')
  assert.equal(relPath('file:///E:/docs/%E4%B8%AD.md', 'file:///E:/docs/'), '中.md')
  assert.equal(relPath('file:///E:/docs/', 'file:///E:/docs/'), 'docs')
  assert.equal(relPath('http://h/x/a.md', 'file:///E:/docs/'), 'http://h/x/a.md')
  assert.equal(relPath('file:///E:/other/a.md', 'file:///E:/docs/'), 'E:\\other\\a.md')
})
