/**
 * Base64（RFC 4648 §4 标准字母表）编解码 —— 手写查表实现。
 *
 * 为什么不用 atob/btoa（也不 import node:buffer）：core 层零平台/全局 API 是硬约束
 * （src/core 不许 import 任何平台 API），而且这里需要**严格**的解码口径（字母表 +
 * 长度 %4 + padding 只能缀尾），系统 atob/btoa 的宽容度不可控、报错也不可控。
 *
 * 口径：
 * - 标准字母表 A–Z a–z 0–9 + /，`=` padding 按需出现（0/1/2 个、只缀尾、总长 %4==0）。
 *   Google Authenticator 迁移导出的 data 参数实测一律是标准字母表（非 URL-safe），
 *   6 条公开向量的 padding 分别为 0/1/2 个（见 tests/migration.test.ts 的向量注释）。
 * - RFC 4648 §5 的 URL-safe 变体（-_）**不在**口径内：出现即报错，不猜。
 * - 尾部不足 8 位的余位不校验是否为 0（生态普遍宽容，与 base32.ts 同口径）。
 * - 解码报错只报位置与原因，**不回显输入内容**（输入可能是携带种子的 data 参数）。
 */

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

/** 严格解码：先校验（字母表 + 长度 %4 + padding 位置）再解码，对应 scito extract_otp_secrets.py 的 b64decode(validate=True) 口径。 */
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
