// 文本就地编辑（同 pi-web ADR 0009，移植自其 lib/text-edit.ts 与 lib/text-editor.ts，MIT）：
// 只有能原样经 textarea 字符串往返的文件才可编辑——UTF-8（保留 BOM）、单一换行风格；保存时沿用磁盘上文件的 BOM 与换行
export const UTF8_BOM = new Uint8Array([0xef, 0xbb, 0xbf])
export class TextEditError extends Error {
  constructor(status, message) { super(message); this.status = status }
}

export const sha256Hex = async (bytes) => {
  const buf = await crypto.subtle.digest('SHA-256', bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
const hasUtf8Bom = (b) => b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf
const hasUtf16Bom = (b) => b.length >= 2 && ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff))

function countLineBreaks(bytes) {
  const counts = { crlf: 0, lf: 0, cr: 0 }
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]
    if (byte === 0x0d) {
      if (bytes[i + 1] === 0x0a) { counts.crlf++; i++ } else counts.cr++
    } else if (byte === 0x0a) counts.lf++
  }
  return counts
}

// 字节能否经编辑往返：合法 UTF-8，换行全为 LF 或全为 CRLF（单独的 CR 算混用）。返回阻断原因或 null
export function textEditBlock(bytes) {
  if (hasUtf16Bom(bytes)) return 'encoding'
  const body = hasUtf8Bom(bytes) ? bytes.subarray(3) : bytes
  try { new TextDecoder('utf-8', { fatal: true }).decode(body) } catch { return 'encoding' }
  const breaks = countLineBreaks(body)
  if (breaks.cr > 0 || (breaks.crlf > 0 && breaks.lf > 0)) return 'lineEndings'
  return null
}

// 保存时写入的字节：由磁盘上的当前字节 current 决定 BOM 与换行，编辑器不携带它们
export function encodeEditedText(text, current) {
  if (text.includes('\r')) throw new TextEditError(400, 'Text must use LF line breaks')
  if (textEditBlock(current)) throw new TextEditError(409, 'The file can no longer be edited here')
  const body = hasUtf8Bom(current) ? current.subarray(3) : current
  const encoded = new TextEncoder().encode(countLineBreaks(body).crlf > 0 ? text.replace(/\n/g, '\r\n') : text)
  if (!hasUtf8Bom(current)) return encoded
  const out = new Uint8Array(UTF8_BOM.length + encoded.length)
  out.set(UTF8_BOM); out.set(encoded, UTF8_BOM.length)
  return out
}

// 编辑器起始文本：去掉 BOM、换行统一为 LF（textarea 的值只用 LF）；保存时由磁盘文件写回 BOM 与换行
export const editableText = (text) => text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')

// Tab 插入的缩进：行首用 Tab 的行多于用空格的行则为 Tab，否则取最窄的 2 个以上连续空格（1 个空格多为对齐），都没有则 2 个空格
export function detectIndentUnit(text) {
  let tabLines = 0, spaceLines = 0, narrowest = Infinity
  for (const line of text.split('\n')) {
    if (line.startsWith('\t')) { tabLines++; continue }
    const spaces = line.length - line.trimStart().length
    if (spaces === 0 || spaces === line.length) continue
    const run = line.match(/^ +/)?.[0].length ?? 0
    if (run === 0) continue
    spaceLines++
    if (run >= 2) narrowest = Math.min(narrowest, run)
  }
  if (tabLines > spaceLines) return '\t'
  return ' '.repeat(Number.isFinite(narrowest) ? Math.min(narrowest, 8) : 2)
}

function outdentLine(line, unit) {
  if (line.startsWith(unit)) return line.slice(unit.length)
  if (line.startsWith('\t')) return line.slice(1)
  const width = unit === '\t' ? 4 : unit.length
  const run = line.match(/^ */)?.[0].length ?? 0
  return line.slice(Math.min(run, width))
}

// Tab（outdent=false）或 Shift+Tab 对 value 的这段选区要做的一处替换及替换后的选区；无需改动时返回 null。
// 单行内 Tab 把选区换成缩进单位；跨多行 Tab 与任意 Shift+Tab 逐行缩进/反缩进，空行不动
export function indentEdit(value, selectionStart, selectionEnd, unit, outdent) {
  const selected = value.slice(selectionStart, selectionEnd)
  if (!outdent && !selected.includes('\n')) {
    const caret = selectionStart + unit.length
    return { start: selectionStart, end: selectionEnd, text: unit, selectionStart: caret, selectionEnd: caret }
  }
  const blockStart = value.lastIndexOf('\n', selectionStart - 1) + 1
  // 结束于行首的选区不含那一行
  const lastIncluded = selectionEnd > selectionStart && value[selectionEnd - 1] === '\n' ? selectionEnd - 1 : selectionEnd
  const nextBreak = value.indexOf('\n', lastIncluded)
  const blockEnd = nextBreak === -1 ? value.length : nextBreak
  const lines = value.slice(blockStart, blockEnd).split('\n')
  const changed = lines.map((line) => (outdent ? outdentLine(line, unit) : line.length === 0 ? line : unit + line))
  const text = changed.join('\n')
  if (text === value.slice(blockStart, blockEnd)) return null
  // 选区保持在原位：首行的改动移动其起点（不越过行首），整体改动移动其终点
  const firstDelta = changed[0].length - lines[0].length
  const totalDelta = text.length - (blockEnd - blockStart)
  const nextStart = Math.max(blockStart, selectionStart + firstDelta)
  const nextEnd = selectionStart === selectionEnd ? nextStart : Math.max(nextStart, selectionEnd + totalDelta)
  return { start: blockStart, end: blockEnd, text, selectionStart: nextStart, selectionEnd: nextEnd }
}
