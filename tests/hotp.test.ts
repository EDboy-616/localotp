/**
 * HOTP 断言 —— 两处权威来源：
 * 1. RFC 4226 §5.4 的完整算例（HMAC-SHA1 结果 1f8698690e02ca16618550ef7f19da8e945b555a → 872921），
 *    本次从 rfc-editor.org 原文直接取得，用来单测动态截断 truncate()。
 * 2. RFC 4226 附录 D 的 10 条序列值（种子 ASCII "12345678901234567890"，6 位，counter 0..9）。
 *    原文正文超出抓取长度上限未能直读，此处数值经三个独立来源相互印证
 *    （rfc-editor 摘要、jimmy0w0 实现笔记、gist d1ec564f31764326c137）；
 *    由于 truncate() 已被 §5.4 权威算例钉死、且 RFC 6238 表 1 全 18 组走同一条 HOTP 通路，
 *    这两组一起覆盖足够；如发现分歧以 RFC 原文为准。
 */
import { describe, expect, it } from 'vitest'

import { counterToBytes, hotp, normalizeAlgo, truncate } from '../src/core/hotp.js'

/** RFC 4226/6238 测试种子：ASCII "12345678901234567890…"，长度 n。 */
export function rfcKey(n: number): Uint8Array {
  return new TextEncoder().encode('1234567890'.repeat(Math.ceil(n / 10)).slice(0, n))
}

const APP_D = [
  '755224',
  '287082',
  '359152',
  '969429',
  '338314',
  '254676',
  '287922',
  '162583',
  '399871',
  '520489',
]

describe('truncate（RFC 4226 §5.4 权威算例）', () => {
  it('offset 取末字节低 4 位，掩掉符号位后模 10^6 → 872921', () => {
    const hmac = Uint8Array.from(
      '1f8698690e02ca16618550ef7f19da8e945b555a'.match(/../g)!.map((h) => parseInt(h, 16)),
    )
    expect(hmac[hmac.length - 1]! & 0x0f).toBe(0x0a)
    expect(truncate(hmac, 6)).toBe('872921')
    // 同一串 HMAC 取 8 位：0x50ef7f19 = 1357872921，mod 1e8 = 57872921
    expect(truncate(hmac, 8)).toBe('57872921')
  })
})

describe('counterToBytes', () => {
  it('8 字节大端', () => {
    expect(Array.from(counterToBytes(0n))).toEqual([0, 0, 0, 0, 0, 0, 0, 0])
    expect(Array.from(counterToBytes(1n))).toEqual([0, 0, 0, 0, 0, 0, 0, 1])
    expect(Array.from(counterToBytes(0x27bc86aan))).toEqual([0, 0, 0, 0, 0x27, 0xbc, 0x86, 0xaa])
  })

  it('支持 2^31 之后与 64 位边界，拒绝负数与溢出', () => {
    expect(Array.from(counterToBytes(2n ** 31n))).toEqual([0, 0, 0, 0, 0x80, 0, 0, 0])
    expect(counterToBytes(2n ** 64n - 1n).length).toBe(8)
    expect(() => counterToBytes(-1n)).toThrow(RangeError)
    expect(() => counterToBytes(2n ** 64n)).toThrow(RangeError)
  })
})

describe('hotp（RFC 4226 附录 D）', () => {
  it('counter 0..9 逐条对上', async () => {
    const key = rfcKey(20)
    for (let c = 0; c < APP_D.length; c++) {
      await expect(hotp(key, BigInt(c), 6, 'SHA1')).resolves.toBe(APP_D[c])
    }
  })

  it('补零到指定位数', async () => {
    const code = await hotp(rfcKey(20), 0n, 8, 'SHA1')
    expect(code).toHaveLength(8)
  })

  it('拒绝越界位数（9 位会突破 31 位上界）', async () => {
    await expect(hotp(rfcKey(20), 0n, 9, 'SHA1')).rejects.toThrow(RangeError)
    await expect(hotp(rfcKey(20), 0n, 5, 'SHA1')).rejects.toThrow(RangeError)
  })

  it('空密钥直接报错，不静默算个码出来', async () => {
    await expect(hotp(new Uint8Array(0), 0n, 6, 'SHA1')).rejects.toThrow(RangeError)
  })
})

describe('normalizeAlgo', () => {
  it('接受常见写法', () => {
    expect(normalizeAlgo(undefined)).toBe('SHA1')
    expect(normalizeAlgo('')).toBe('SHA1')
    expect(normalizeAlgo('sha1')).toBe('SHA1')
    expect(normalizeAlgo('SHA-256')).toBe('SHA256')
    expect(normalizeAlgo('hmacsha512')).toBe('SHA512')
  })

  it('未知算法抛错（SHA320 等一律拒绝，不悄悄退回 SHA1）', () => {
    expect(() => normalizeAlgo('SHA320')).toThrow(RangeError)
    expect(() => normalizeAlgo('MD5')).toThrow(RangeError)
  })
})
