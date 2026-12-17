const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

const REVERSE = new Map<string, number>()
for (let i = 0; i < ALPHABET.length; i++) {
  REVERSE.set(ALPHABET[i] as string, i)
}

export function encodeBase64Standard(bytes: Uint8Array): string {
  let out = ''
  let i = 0
  for (; i + 3 <= bytes.length; i += 3) {
    const b0 = bytes[i] as number
    const b1 = bytes[i + 1] as number
    const b2 = bytes[i + 2] as number
    const n = (b0 << 16) | (b1 << 8) | b2
    out +=
      ALPHABET.charAt((n >>> 18) & 63) +
      ALPHABET.charAt((n >>> 12) & 63) +
      ALPHABET.charAt((n >>> 6) & 63) +
      ALPHABET.charAt(n & 63)
  }
  const rest = bytes.length - i
  if (rest === 1) {
    const n = (bytes[i] as number) << 16
    out += ALPHABET.charAt((n >>> 18) & 63) + ALPHABET.charAt((n >>> 12) & 63) + '=='
  } else if (rest === 2) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8)
    out +=
      ALPHABET.charAt((n >>> 18) & 63) + ALPHABET.charAt((n >>> 12) & 63) + ALPHABET.charAt((n >>> 6) & 63) + '='
  }
  return out
}

export type Base64DecodeResult = { ok: true; bytes: Uint8Array } | { ok: false; error: string }

export function decodeBase64Standard(input: string): Base64DecodeResult {
  const s = input
  if (s.length % 4 !== 0) {
    return { ok: false, error: `Base64 长度 ${s.length} 不是 4 的倍数（padding 缺失或内容被截断）` }
  }
  let padAt = s.length
  for (let i = 0; i < s.length; i++) {
    if (s.charAt(i) === '=') {
      padAt = i
      break
    }
  }
  const padCount = s.length - padAt
  if (padCount > 2) {
    return { ok: false, error: `Base64 的 '=' padding 最多 2 个（位置 ${padAt} 起有 ${padCount} 个）` }
  }
  if (padAt === 0 && s.length > 0) {
    return { ok: false, error: 'Base64 全是 padding、没有数据' }
  }
  for (let i = padAt; i < s.length; i++) {
    if (s.charAt(i) !== '=') {
      return { ok: false, error: `Base64 padding '=' 之后又出现数据字符（位置 ${i}）` }
    }
  }
  const out: number[] = []
  let bits = 0
  let value = 0
  for (let i = 0; i < padAt; i++) {
    const v = REVERSE.get(s.charAt(i))
    if (v === undefined) {
      return { ok: false, error: `Base64 含标准字母表（A–Z a–z 0–9 + /）之外的字符，位置 ${i}` }
    }
    value = (value << 6) | v
    bits += 6
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return { ok: true, bytes: Uint8Array.from(out) }
}
