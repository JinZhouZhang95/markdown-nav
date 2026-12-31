// 测试用的字节夹具。Node 只有 GBK 解码器、没有编码器：逐个双字节码位解码，反查出「字符 → 字节」
const GBK = new TextDecoder('gbk')
const GBK_OF = new Map()
for (let lead = 0x81; lead <= 0xfe; lead++) {
  for (let trail = 0x40; trail <= 0xfe; trail++) {
    const ch = GBK.decode(Uint8Array.of(lead, trail))
    if (ch.length === 1 && ch !== '\ufffd' && !GBK_OF.has(ch)) GBK_OF.set(ch, [lead, trail])
  }
}

// 文本 → GBK 字节（记事本的「ANSI」）；GBK 里没有的字符直接抛错，夹具不许悄悄编错
export function gbkBytes(text) {
  return Uint8Array.from([...text].flatMap((ch) => {
    const code = ch.charCodeAt(0)
    if (code < 0x80) return [code]
    const bytes = GBK_OF.get(ch)
    if (!bytes) throw new Error('Not in GBK: ' + ch)
    return bytes
  }))
}

// 文本 → 带 BOM 的 UTF-16 字节（记事本的「Unicode」，be = true 是「Unicode big endian」）；只含 BMP 字符
export function utf16Bytes(text, be = false) {
  const units = [...text].flatMap((ch) => { const code = ch.charCodeAt(0); return be ? [code >> 8, code & 0xff] : [code & 0xff, code >> 8] })
  return Uint8Array.from([...(be ? [0xfe, 0xff] : [0xff, 0xfe]), ...units])
}
