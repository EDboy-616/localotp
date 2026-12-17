// RFC 4648 Base32：只收 A–Z/2–7，对 0/1/8/9 给纠错提示；TOTP 密钥下限 80 位。
export const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

const LOOKUP: Record<string, number> = Object.create(null)
for (let i = 0; i < B32_ALPHABET.length; i++) {
  LOOKUP[B32_ALPHABET[i] as string] = i
}

const CONFUSABLES: Record<string, string> = {
  '0': 'O',
  '1': 'I 或 L',
  '8': 'B',
  '9': 'g',
}

export interface DecodeSuccess {
  ok: true
  bytes: Uint8Array

  warnings: string[]
}

export interface DecodeFailure {
  ok: false
  error: string

  hint?: string
}

export type DecodeResult = DecodeSuccess | DecodeFailure

export function normalizeBase32(input: string): string {
  return input.replace(/[\s\-_]/g, '').replace(/=+$/, '').toUpperCase()
}

export function decodeBase32(input: string): DecodeResult {
  const s = normalizeBase32(input)

  if (s.length === 0) {
    return { ok: false, error: '密钥为空' }
  }

  const bad: string[] = []
  for (const ch of s) {
    if (LOOKUP[ch] === undefined && !bad.includes(ch)) bad.push(ch)
  }
  if (bad.length > 0) {
    const confusable = bad.filter((c) => CONFUSABLES[c] !== undefined)
    const hint =
      confusable.length > 0
        ? `Base32 只含 A–Z 与 2–7，不会出现 ${confusable.join('/')}。` +
          `疑似看错：${confusable.map((c) => `${c}→${CONFUSABLES[c]}`).join('，')}`
        : 'Base32 只含 A–Z 与 2–7'
    return { ok: false, error: `非法字符：${bad.join(' ')}`, hint }
  }

  const out: number[] = []
  let value = 0
  let bits = 0
  for (const ch of s) {
    value = (value << 5) | (LOOKUP[ch] as number)
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }

  const bytes = Uint8Array.from(out)
  return { ok: true, bytes, warnings: [] }
}

export const TOTP_SECRET_MIN_BYTES = 10
export const TOTP_SECRET_RECOMMENDED_BYTES = 20

export function decodeTotpSecret(input: string): DecodeResult {
  const decoded = decodeBase32(input)
  if (!decoded.ok) return decoded
  if (decoded.bytes.length < TOTP_SECRET_MIN_BYTES) {
    return {
      ok: false,
      error: `密钥太短：解码后仅 ${decoded.bytes.length} 字节（至少需要 ${TOTP_SECRET_MIN_BYTES} 字节 / 80 位）`,
      hint: '常见原因是复制时被截断，或把恢复码当成了密钥',
    }
  }
  const warnings = [...decoded.warnings]
  if (decoded.bytes.length < TOTP_SECRET_RECOMMENDED_BYTES) {
    warnings.push(`密钥 ${decoded.bytes.length * 8} 位，短于 RFC 4231 推荐的 160 位`)
  }
  return { ok: true, bytes: decoded.bytes, warnings }
}

export function encodeBase32(bytes: Uint8Array, pad = false): string {
  const at = (i: number): string => B32_ALPHABET.charAt(i)
  let out = ''
  let value = 0
  let bits = 0
  for (const b of bytes) {
    value = (value << 8) | b
    bits += 8
    while (bits >= 5) {
      out += at((value >>> (bits - 5)) & 0x1f)
      bits -= 5
    }
  }
  if (bits > 0) {
    out += at((value << (5 - bits)) & 0x1f)
  }
  if (pad) {
    while (out.length % 8 !== 0) out += '='
  }
  return out
}
