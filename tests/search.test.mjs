import { test } from 'node:test'
import assert from 'node:assert/strict'
import { collectSearchFiles, searchHits } from '../src/shared/search.js'

test('搜索：恰好 1000 处不标为截断，更多时只计 1000 处，保留前两个摘要位置', () => {
  const text = 'Ab '.repeat(1000)
  assert.deepEqual(searchHits(text, 'ab'), { count: 1000, positions: [0, 3], truncated: false })
  assert.deepEqual(searchHits(text + 'AB', 'ab'), { count: 1000, positions: [0, 3], truncated: true })
  assert.deepEqual(searchHits('aaa', 'aa'), { count: 1, positions: [0], truncated: false })
})

test('搜索：子目录正好填满 2000 个名额时，只有剩余可搜索的条目才触发提示', async () => {
  const files = Array.from({ length: 2000 }, (_, i) => ({ url: i + '.md' }))
  const dir = { url: 'a/', isDir: true }
  const listed = []
  const scan = (last) => collectSearchFiles('/', async (url) => {
    listed.push(url)
    return url === '/' ? [dir, last] : files
  }, (e) => e.url.endsWith('.md'), () => false)

  assert.deepEqual(await scan({ url: 'icon.png' }), { files, truncated: false })
  assert.deepEqual(await scan({ url: 'more.md' }), { files, truncated: true })
  assert.deepEqual(await scan({ url: 'b/', isDir: true }), { files, truncated: true })
  assert.deepEqual(listed, ['/', 'a/', '/', 'a/', '/', 'a/'])
})
