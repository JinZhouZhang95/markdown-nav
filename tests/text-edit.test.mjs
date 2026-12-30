import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { encodeEditedText, sha256Hex, textEditBlock, editableText, detectIndentUnit, indentEdit } from '../src/shared/text-edit.js'

const bytes = (s) => new TextEncoder().encode(s)

test('textEditBlock: UTF-8 且单一换行风格可编辑', () => {
  assert.equal(textEditBlock(bytes('')), null)
  assert.equal(textEditBlock(bytes('a\nb\n')), null)
  assert.equal(textEditBlock(bytes('a\r\nb\r\n')), null)
  assert.equal(textEditBlock(bytes('\uFEFFkey: 值\n')), null)
})

test('textEditBlock: 无法往返的文本不可编辑', () => {
  assert.equal(textEditBlock(Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x0a])), 'encoding')
  assert.equal(textEditBlock(Uint8Array.from([0xff, 0xfe, 0x61, 0x00])), 'encoding')
  assert.equal(textEditBlock(bytes('a\r\nb\n')), 'lineEndings')
  assert.equal(textEditBlock(bytes('a\rb')), 'lineEndings')
})

test('sha256Hex: 与 Node crypto 结果一致', async () => {
  assert.equal(await sha256Hex(new Uint8Array([])), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  const s = ['标题一', ''].join(String.fromCharCode(10))
  assert.equal(await sha256Hex(bytes(s)), createHash('sha256').update(s).digest('hex'))
})

test('encodeEditedText: 保存沿用文件的 BOM 与换行', () => {
  const dec = (u8) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(u8) // 保留 BOM 字符以便比对
  assert.equal(dec(encodeEditedText('x\ny\n', bytes('a\nb\n'))), 'x\ny\n')
  assert.equal(dec(encodeEditedText('x\ny', bytes('a\r\nb'))), 'x\r\ny')
  assert.equal(dec(encodeEditedText('x\n', bytes('\uFEFFa\n'))), '\uFEFFx\n')
  assert.equal(dec(encodeEditedText('x\ny', bytes('a'))), 'x\ny') // 没有换行的文件：LF
})

test('encodeEditedText: 文本含 CR 或文件已不可编辑时拒绝', () => {
  assert.throws(() => encodeEditedText('x\r\n', bytes('a\n')), (e) => e.status === 400)
  assert.throws(() => encodeEditedText('x\n', bytes('a\r\nb\n')), (e) => e.status === 409)
})

const apply = (value, edit) => value.slice(0, edit.start) + edit.text + value.slice(edit.end)

test('editableText: 去 BOM、换行统一为 LF', () => {
  assert.equal(editableText('\uFEFFa\r\nb\r\n'), 'a\nb\n')
  assert.equal(editableText('a\nb'), 'a\nb')
})

test('detectIndentUnit: 缩进单位随文件', () => {
  assert.equal(detectIndentUnit('a:\n  b: 1\n    c: 2\n'), '  ')
  assert.equal(detectIndentUnit('def f():\n    return 1\n'), '    ')
  assert.equal(detectIndentUnit('all:\n\tmake x\n\tmake y\n'), '\t')
  assert.equal(detectIndentUnit('/**\n * doc\n */\nfunction f() {\n    return 1;\n}\n'), '    ') // 1 个空格是对齐
  assert.equal(detectIndentUnit('plain\ntext\n'), '  ')
})

test('indentEdit: 单行内 Tab 把选区换成缩进单位', () => {
  const edit = indentEdit('ab', 1, 1, '  ', false)
  assert.equal(apply('ab', edit), 'a  b')
  assert.deepEqual([edit.selectionStart, edit.selectionEnd], [3, 3])
  assert.equal(apply('abc', indentEdit('abc', 1, 2, '\t', false)), 'a\tc')
})

test('indentEdit: 跨行 Tab 逐行缩进，空行不动；止于行首的选区不含该行', () => {
  const value = 'a\n\nb\nc'
  const edit = indentEdit(value, 0, 4, '  ', false)
  assert.equal(apply(value, edit), '  a\n\n  b\nc')
  assert.deepEqual([edit.selectionStart, edit.selectionEnd], [2, 8])
  const v2 = 'a\nb\nc'
  assert.equal(apply(v2, indentEdit(v2, 0, 4, '  ', false)), '  a\n  b\nc')
})

test('indentEdit: Shift+Tab 反缩进光标行或选中行', () => {
  const value = '    a\n  b\nc'
  const one = indentEdit(value, 5, 5, '  ', true)
  assert.equal(apply(value, one), '  a\n  b\nc')
  assert.deepEqual([one.selectionStart, one.selectionEnd], [3, 3])
  assert.equal(apply(value, indentEdit(value, 0, value.length, '  ', true)), '  a\nb\nc')
  assert.equal(apply('\tx', indentEdit('\tx', 1, 1, '  ', true)), 'x')
  assert.equal(indentEdit('x\ny', 0, 3, '  ', true), null)
})
