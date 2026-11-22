/**
 * 双实现对撞 —— TS 核心（WebCrypto）× Node 独立实现（node:crypto）。
 * 官方向量只能证明「标准情形对」，这条测试证明的是「任意密钥/任意 counter 都对」，
 * 能抓住只在特例下才暴露的差异（例如 offset 取 15 时越界、非 20 字节摘要、Base32 尾随位）。
 */
import { describe, expect, it } from 'vitest'

import { b32decode, b32encode, hotpRaw, totpRaw } from '../scripts/selftest.mjs'
import { decodeBase32, encodeBase32 } from '../src/core/base32.js'
import { hotp } from '../src/core/hotp.js'
import { totp } from '../src/core/totp.js'

const ALGOS = ['SHA1', 'SHA256', 'SHA512'] as const
const DIGITS = [6, 7, 8] as const

function randomKey(len: number): Uint8Array {
  const b = new Uint8Array(len)
  globalThis.crypto.getRandomValues(b)
  return b
}

describe('Base32 两套实现逐字节一致', () => {
  it('200 组随机长度（10–80 字节）往返', () => {
    for (let i = 0; i < 200; i++) {
      const bytes = randomKey(10 + Math.floor(Math.random() * 71))
      const ours = encodeBase32(bytes)
      const theirs = b32encode(bytes)
      expect(ours).toBe(theirs)
      const decoded = decodeBase32(ours)
      expect(decoded.ok).toBe(true)
      if (decoded.ok) expect(Array.from(decoded.bytes)).toEqual(Array.from(b32decode(ours)))
    }
  })
})

describe('HOTP/TOTP 两套实现逐字符一致', () => {
  it('随机密钥 × 随机 counter × 三种摘要 × 三种位数（300 组）', async () => {
    for (let i = 0; i < 300; i++) {
      const bytes = randomKey([20, 32, 64, 16, 24][Math.floor(Math.random() * 5)] as number)
      const counter = (BigInt(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER)) << BigInt(Math.floor(Math.random() * 20))) % (2n ** 62n)
      const algo = ALGOS[Math.floor(Math.random() * ALGOS.length)] as (typeof ALGOS)[number]
      const digits = DIGITS[Math.floor(Math.random() * DIGITS.length)] as (typeof DIGITS)[number]

      const ours = await hotp(bytes, counter, digits, algo)
      const theirs = hotpRaw(bytes, counter, digits, algo)
      expect(ours).toBe(theirs)
      expect(ours).toHaveLength(digits)
    }
  })

  it('时间通路一致（含 period=60 与自定义 epoch）', async () => {
    for (let i = 0; i < 60; i++) {
      const bytes = randomKey(20)
      // 只取 2023-11 之后、2100 年之前的时刻：早于 epoch 的 T 为负数，是「要报错」而不是「要算码」的输入
      const ms = 1_700_000_000_000 + Math.floor(Math.random() * 2_400_000_000_000)
      const period = [30, 60][i % 2] as number
      const epoch = i % 3 === 0 ? 1_700_000_000 : 0
      const algo = ALGOS[i % 3] as (typeof ALGOS)[number]
      const digits = DIGITS[i % 3] as (typeof DIGITS)[number]
      const ours = await totp(bytes, ms, { period, epoch, algo, digits })
      const theirs = totpRaw(bytes, ms, { period, epoch, algo, digits })
      expect(ours).toBe(theirs)
    }
  })

  it('早于 epoch 的时刻：两套实现都拒绝，绝不悄悄算出一枚码', async () => {
    const bytes = randomKey(20)
    await expect(totp(bytes, 1_000_000_000_000, { epoch: 1_700_000_000 })).rejects.toThrow(/负/)
    expect(() => totpRaw(bytes, 1_000_000_000_000, { epoch: 1_700_000_000 })).toThrow(/负/)
  })
})
