// 文本解码：Windows 工具存的文本不都是 UTF-8（记事本的「ANSI」是 GBK，「Unicode」是带 BOM 的 UTF-16），一律按 UTF-8 解码会显示乱码。
// 判定顺序：BOM 定 UTF-16；合法 UTF-8 按 UTF-8；其余字节全部符合 GBK 才按 GBK。
// 别的情况（二进制、其他编码）保持原来按 UTF-8 解码的结果：looksBinary() 靠解不了的字符判二进制，结论不能变
const STREAM = { stream: true }
const UTF8 = new TextDecoder()
const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true })
const GBK = new TextDecoder('gbk')
const GBK_STRICT = new TextDecoder('gbk', { fatal: true })

// 读取上限可能把末尾的多字节字符截掉一半；stream 模式把残缺的末尾留待后续字节，不当作非法。
// 所以「严格解码报错、stream 模式不报错」= 这种编码的完整文本，只是末尾被截断
const cutAtEnd = (bytes, decoder) => { try { decoder.decode(bytes, STREAM); return true } catch { return false } }

export function decodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes)
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes)
  try { return UTF8_STRICT.decode(bytes) } catch {}
  if (cutAtEnd(bytes, UTF8_STRICT)) return UTF8.decode(bytes) // 照原样解码：截断处仍是 U+FFFD，与改动前一致
  try { return GBK_STRICT.decode(bytes) } catch {}
  if (cutAtEnd(bytes, GBK_STRICT)) return GBK.decode(bytes)
  return UTF8.decode(bytes)
}
