/**
 * TOTP 断言 —— RFC 6238 附录 B 表 1（原文直取，18 组全断言）。
 * T0 = 0，X = 30 秒，8 位码；三种摘要算法 × 六个时间戳。
 *
 * | Unix 时间     | T (hex)     | SHA-1    | SHA-256  | SHA-512  |
 * |---------------|-------------|----------|----------|----------|
 * | 59            | 0x00000001  | 94287082 | 46119246 | 90693936 |
 * | 1111111109    | 0x023523EC  | 07081804 | 68084774 | 25091201 |
 * | 1111111111    | 0x023523ED  | 14050471 | 67062674 | 99943326 |
 * | 1234567890    | 0x0273EF07  | 89005924 | 91819424 | 93441116 |
 * | 2000000000    | 0x03F940AA  | 69279037 | 90698825 | 38618901 |
 * | 20000000000   | 0x27BC86AA  | 65353130 | 77737706 | 47863826 |
 */
import { describe, expect, it } from 'vitest'

import { rfcKey } from './hotp.test.js'
import { DEFAULT_PERIOD, groupCode, periodProgress, secondsRemaining, timeStep, totp } from '../src/core/totp.js'

interface Vector {
  unixSec: number
  step: bigint
  sha1: string
  sha256: string
  sha512: string
}

const VECTORS: Vector[] = [
  { unixSec: 59, step: 0x1n, sha1: '94287082', sha256: '46119246', sha512: '90693936' },
  { unixSec: 1_111_111_109, step: 0x23523ecn, sha1: '07081804', sha256: '68084774', sha512: '25091201' },
  { unixSec: 1_111_111_111, step: 0x23523edn, sha1: '14050471', sha256: '67062674', sha512: '99943326' },
  { unixSec: 1_234_567_890, step: 0x273ef07n, sha1: '89005924', sha256: '91819424', sha512: '93441116' },
  { unixSec: 2_000_000_000, step: 0x3f940aan, sha1: '69279037', sha256: '90698825', sha512: '38618901' },
  { unixSec: 20_000_000_000, step: 0x27bc86aan, sha1: '65353130', sha256: '77737706', sha512: '47863826' },
]

const KEYS = { SHA1: rfcKey(20), SHA256: rfcKey(32), SHA512: rfcKey(64) } as const

describe('RFC 6238 附录 B 表 1 —— T 的推算', () => {
  it('每个官方时间戳都落到官方给的 T 上', () => {
    for (const v of VECTORS) {
      expect(timeStep(v.unixSec * 1000)).toBe(v.step)
    }
  })

  it('T0（epoch）与自定义 period 也按 floor((now−T0)/X) 计算', () => {
    expect(timeStep(60_000, 30, 30)).toBe(1n)
    expect(timeStep(60_000, 60, 0)).toBe(1n)
    expect(timeStep(59_999, 30, 0)).toBe(1n) // 59.999s → 1 格（同 59）
    expect(timeStep(60_000, 30, 0)).toBe(2n)
  })
})

describe('RFC 6238 附录 B 表 1 —— 18 组码值', () => {
  for (const v of VECTORS) {
    for (const algo of ['SHA1', 'SHA256', 'SHA512'] as const) {
      it(`${v.unixSec}s / ${algo}`, async () => {
        const code = await totp(KEYS[algo], v.unixSec * 1000, { digits: 8, algo, period: DEFAULT_PERIOD })
        expect(code).toBe(v[algo.toLowerCase() as 'sha1' | 'sha256' | 'sha512'])
      })
    }
  }

  it('官方向量的 Base32 写法与 ASCII 种子等价', async () => {
    // SHA-1 种子 = "12345678901234567890" → Base32 GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
    const { decodeBase32 } = await import('../src/core/base32.js')
    const decoded = decodeBase32('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')
    expect(decoded.ok).toBe(true)
    if (!decoded.ok) return
    expect(Array.from(decoded.bytes)).toEqual(Array.from(KEYS.SHA1))
    await expect(totp(decoded.bytes, 59_000, { digits: 8 })).resolves.toBe('94287082')
  })

  it('同一时刻用不同本地时区和夏令时表示，验证码与倒计时一致', async () => {
    const shanghai = Date.parse('2026-07-01T20:00:29+08:00')
    const newYorkSummer = Date.parse('2026-07-01T08:00:29-04:00')
    expect(timeStep(shanghai)).toBe(timeStep(newYorkSummer))
    expect(secondsRemaining(shanghai)).toBe(1)
    expect(secondsRemaining(newYorkSummer)).toBe(1)
    expect(await totp(KEYS.SHA1, shanghai)).toBe(await totp(KEYS.SHA1, newYorkSummer))
  })

  it('2038 年之后（T > 2^31）仍正确：把 T 推到 2^32 再拉回，两次结果一致且确定', async () => {
    const far = await totp(KEYS.SHA1, Number(2n ** 32n * 30n) * 1000, { digits: 8 })
    expect(far).toMatch(/^\d{8}$/)
    const same = await totp(KEYS.SHA1, Number(2n ** 32n * 30n) * 1000 + 12_000, { digits: 8 })
    expect(same).toBe(far) // 同一格内不受毫秒抖动影响
  })
})

describe('周期内的辅助函数', () => {
  it('secondsRemaining / periodProgress 在边界上正确回卷', () => {
    expect(secondsRemaining(0)).toBe(30)
    expect(secondsRemaining(29_000)).toBe(1)
    expect(secondsRemaining(30_000)).toBe(30)
    expect(secondsRemaining(59_000)).toBe(1)
    expect(periodProgress(15_000)).toBeCloseTo(0.5)
    expect(periodProgress(30_000)).toBeCloseTo(0)
  })

  it('period=60 时按 60 秒走', () => {
    expect(secondsRemaining(45_000, 60)).toBe(15)
    expect(timeStep(45_000, 60)).toBe(0n)
    expect(timeStep(60_000, 60)).toBe(1n)
  })

  it('拒绝非法 period', () => {
    expect(() => timeStep(1000, 0)).toThrow(RangeError)
    expect(() => secondsRemaining(1000, -30)).toThrow(RangeError)
    expect(() => periodProgress(1000, 2.5)).toThrow(RangeError)
  })

  it('groupCode 只改显示不改值', () => {
    expect(groupCode('123456')).toBe('123 456')
    expect(groupCode('12345678')).toBe('1234 5678')
    expect(groupCode('1234')).toBe('1234')
  })
})
