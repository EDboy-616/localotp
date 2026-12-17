// RFC 4226/6238 HOTP/TOTP 核心：HMAC 动态截断；断言 digits 6–8。
export type HotpAlgo = 'SHA1' | 'SHA256' | 'SHA512'

export const HOTP_ALGOS: readonly HotpAlgo[] = ['SHA1', 'SHA256', 'SHA512']

const WEBCRYPTO_HASH: Record<HotpAlgo, string> = {
  SHA1: 'SHA-1',
  SHA256: 'SHA-256',
  SHA512: 'SHA-512',
}

export const MIN_DIGITS = 6
export const MAX_DIGITS = 8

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

  return truncate(signature, digits)
}
