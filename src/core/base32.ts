/**
 * Base32（RFC 4648）编解码 —— TOTP 种子的载体。
 *
 * 设计要点
 * - 只接受字母表 A–Z 与 2–7，**绝不可能出现 0 / 1 / 8 / 9**；人工抄录最常见的就是把
 *   O 看成 0、I/L 看成 1、B 看成 8，因此这里对这几个字符给「定向纠错提示」而不是泛泛报错。
 * - 解码时对分隔符宽容（空格、连字符、行内换行、尾部 `=` 一律忽略），与 Aegis /
 *   Google Authenticator 的实际行为一致；但字符集之外的字符严格拒绝。
 * - **本文件只做编码，不做密钥策略**：`decodeBase32` 是 RFC 4648 的纯解码器，任意长度都解
 *   （RFC 官方向量里就有 1 字节的 `MY`）。TOTP 的密钥长度下限属于「凭据录入口径」，
 *   放在 `decodeTotpSecret` 里（RFC 4231 要求 HMAC 密钥 MUST ≥128 位、RECOMMEND 160 位；
 *   为兼容现实里确有 80 位种子，本实现 80 位受理、160 位以下给警告）。
 */

export const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

// 无原型对象做查表：解码热路径里逐字符命中它，切掉原型链查找，
// 也杜绝「toString / constructor 之类键被当成合法字符值」的隐患（今天键全是单字符、
// 撞不上原型成员，但这行字不值钱，买下这个不变量）。
const LOOKUP: Record<string, number> = Object.create(null)
for (let i = 0; i < B32_ALPHABET.length; i++) {
  LOOKUP[B32_ALPHABET[i] as string] = i
}

/** 疑似形近字段的纠错表（只用于报错文案，不参与解码）。 */
const CONFUSABLES: Record<string, string> = {
  '0': 'O',
  '1': 'I 或 L',
  '8': 'B',
  '9': 'g',
}

export interface DecodeSuccess {
  ok: true
  bytes: Uint8Array
  /** 非致命提醒，例如短于 RFC 4231 推荐的 160 位。 */
  warnings: string[]
}

export interface DecodeFailure {
  ok: false
  error: string
  /** 给用户看的纠错建议（例如「0 应为 O」）。 */
  hint?: string
}

export type DecodeResult = DecodeSuccess | DecodeFailure

/** 规范化：去掉空白、连字符与尾部填充，转大写。不做合法性判断。 */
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
  // 剩余不足 8 位的尾随位按 RFC 4648 的填充语义丢弃，不校验其是否为 0（生态普遍宽容）。

  const bytes = Uint8Array.from(out)
  return { ok: true, bytes, warnings: [] }
}

/** RFC 4231：HMAC 密钥 MUST ≥128 位、RECOMMEND 160 位。本实现的受理下限（80 位）。 */
export const TOTP_SECRET_MIN_BYTES = 10
export const TOTP_SECRET_RECOMMENDED_BYTES = 20

/**
 * 解码「要拿来生成验证码」的种子：纯解码 + TOTP 密钥长度策略。
 * 80 位以下拒绝（多半是复制被截断或误粘恢复码），80–160 位受理但带警告。
 */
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

/** 编码；pad=false 时不输出 `=`（otpauth:// URI 的通行写法）。 */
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
