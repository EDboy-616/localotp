/**
 * HOTP（RFC 4226）—— TOTP 的底层原语。
 *
 * 关键口径（写成这样是为了和整个生态逐字节一致，任何一处改动都会导致对不上码）：
 * 1. 计数器 C 必须是 **8 字节大端**消息（RFC 4226 §5.2「hashed high-order byte first」，
 *    RFC 6238 附录 A 参考实现亦为 8 字节）。有些库用 4 字节，互不兼容。
 * 2. 动态截断取 HMAC 结果**最后一字节**的低 4 位作为 offset（对 SHA-256/512 同样成立：
 *    RFC 6238 的伪代码写作 offset = HS[19] & 0xf 是因为它只举了 SHA-1；
 *    通用写法是 offset = HS[len-1] & 0xf，RFC 4231/6238 生态实现均如此）。
 * 3. 首字节 & 0x7f 去掉符号位 → 31 位无符号大端整数 → mod 10^Digit → **左侧补零**。
 * 4. digits 上限 8：31 位上界为 2147483647，9 位会溢出并引入偏差（DESIGN.md 原写 ≤9，此处收紧）。
 */

export type HotpAlgo = 'SHA1' | 'SHA256' | 'SHA512'

export const HOTP_ALGOS: readonly HotpAlgo[] = ['SHA1', 'SHA256', 'SHA512']

const WEBCRYPTO_HASH: Record<HotpAlgo, string> = {
  SHA1: 'SHA-1',
  SHA256: 'SHA-256',
  SHA512: 'SHA-512',
}

export const MIN_DIGITS = 6
export const MAX_DIGITS = 8

/** 归一化算法名：接受 sha1 / SHA-256 / SHA512 等常见写法；未知则抛错（不静默回退 SHA1）。 */
export function normalizeAlgo(raw: string | undefined | null): HotpAlgo {
  if (raw === undefined || raw === null || raw === '') return 'SHA1'
  const compact = String(raw).toUpperCase().replace(/[-_\s]/g, '')
  switch (compact) {
    case 'SHA1':
    case 'HMACSHA1':
      return 'SHA1'
    case 'SHA256':
    case 'HMACSHA256':
      return 'SHA256'
    case 'SHA512':
    case 'HMACSHA512':
      return 'SHA512'
    default:
      throw new RangeError(`不支持的算法：${raw}（仅 SHA1 / SHA256 / SHA512）`)
  }
}

export function assertDigits(digits: number): void {
  if (!Number.isInteger(digits) || digits < MIN_DIGITS || digits > MAX_DIGITS) {
    throw new RangeError(`位数必须是 ${MIN_DIGITS}–${MAX_DIGITS} 的整数（当前 ${digits}）`)
  }
}

/** 8 字节大端计数器（RFC 4226 的 C）。用 BigInt 以支持 2038 年之后的 T 值。 */
export function counterToBytes(counter: bigint): Uint8Array {
  if (counter < 0n) throw new RangeError('counter 不能为负')
  if (counter >> 64n !== 0n) throw new RangeError('counter 超出 64 位')
  const buf = new Uint8Array(8)
  let c = counter
  for (let i = 7; i >= 0; i--) {
    buf[i] = Number(c & 0xffn)
    c >>= 8n
  }
  return buf
}

/** 动态截断 + 取模 + 补零。纯函数，便于单测；输入为完整 HMAC 结果。 */
export function truncate(hmac: Uint8Array, digits: number): string {
  assertDigits(digits)
  const offset = (hmac[hmac.length - 1] as number) & 0x0f
  const b0 = (hmac[offset] as number) & 0x7f
  const b1 = hmac[offset + 1] as number
  const b2 = hmac[offset + 2] as number
  const b3 = hmac[offset + 3] as number
  const binCode = (((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0) & 0x7fffffff
  return String(binCode % 10 ** digits).padStart(digits, '0')
}

/**
 * HOTP(K, C)。
 * @param key 共享密钥（Base32 解码后的原始字节）
 * @param counter 移动因子，8 字节大端编码后参与 HMAC
 */
export async function hotp(
  key: Uint8Array,
  counter: bigint,
  digits = 6,
  algo: HotpAlgo = 'SHA1',
): Promise<string> {
  assertDigits(digits)
  if (key.length === 0) throw new RangeError('密钥为空')

  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new Error('当前环境缺少 WebCrypto（subtle）')

  const material = await subtle.importKey(
    'raw',
    key as unknown as BufferSource,
    { name: 'HMAC', hash: WEBCRYPTO_HASH[algo] },
    false,
    ['sign'],
  )
  const signature = new Uint8Array(await subtle.sign('HMAC', material, counterToBytes(counter) as unknown as BufferSource))
  // 注意：CryptoKey 无法被显式清零（WebCrypto 限制），故密钥只在解锁后的内存中存在，
  // 锁定时由调用方丢弃引用；README 会如实声明这一边界。
  return truncate(signature, digits)
}
