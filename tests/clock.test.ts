import { describe, expect, it } from 'vitest'

import {
  adjustManual,
  applyProbe,
  CLOCK_THRESHOLDS,
  describeClock,
  EMPTY_CLOCK,
  STALE_AFTER_HOURS,
  formatCalibratedAgo,
  formatSkew,
  hoursSinceCalibration,
  parseClock,
  serializeClock,
  skewLevel,
  trustedNowMs,
} from '../src/core/clock.js'

const T0 = 1_700_000_000_000

describe('trustedNowMs', () => {
  it('无偏移时就是墙钟', () => {
    expect(trustedNowMs(EMPTY_CLOCK, T0)).toBe(T0)
  })

  it('offsetMs 直接平移', () => {
    const s = { ...EMPTY_CLOCK, offsetMs: 12_345, source: 'manual' as const, measuredAt: T0 }
    expect(trustedNowMs(s, T0 + 1000)).toBe(T0 + 1000 + 12_345)
  })

  it('漂移按距上次校准的时长线性累加', () => {
    const s = { ...EMPTY_CLOCK, offsetMs: 0, driftPpm: 100, measuredAt: T0, source: 'sntp' as const, confidenceMs: 50, calibratedTrueMs: T0 }
    // 100 ppm × 10_000_000 ms(≈2.78h) = 1000 ms
    expect(trustedNowMs(s, T0 + 10_000_000)).toBe(T0 + 10_000_000 + 1000)
  })

  it('漂移只累计到 24 小时，此后继续出码并保持累积的修正', () => {
    const state = { ...EMPTY_CLOCK, offsetMs: 500, driftPpm: 100, measuredAt: T0, source: 'sntp' as const }
    const expiry = T0 + STALE_AFTER_HOURS * 3_600_000
    expect(trustedNowMs(state, expiry - 1)).toBe(expiry - 1 + 500 + 8640)
    expect(trustedNowMs(state, expiry + 3_600_000)).toBe(expiry + 3_600_000 + 500 + 8640)
    expect(describeClock(state, expiry).stale).toBe(true)
  })

  it('时钟回拨到测量之前时既不反推漂移，也不当作刚完成校准', () => {
    const state = { ...EMPTY_CLOCK, offsetMs: 500, driftPpm: 100, measuredAt: T0, source: 'sntp' as const }
    const wall = T0 - 3_600_000
    expect(trustedNowMs(state, wall)).toBe(wall + 500)
    expect(describeClock(state, wall).stale).toBe(true)
  })

  it('measuredAt 为 null 时不叠加漂移', () => {
    const s = { ...EMPTY_CLOCK, offsetMs: 500, driftPpm: 200, measuredAt: null }
    expect(trustedNowMs(s, T0)).toBe(T0 + 500)
  })
})

describe('skewLevel 三档', () => {
  it('阈值边界（5 秒 / 30 秒）', () => {
    expect(skewLevel(0)).toBe('ok')
    expect(skewLevel(CLOCK_THRESHOLDS.ok)).toBe('ok')
    expect(skewLevel(CLOCK_THRESHOLDS.ok + 1)).toBe('warn')
    expect(skewLevel(CLOCK_THRESHOLDS.warn)).toBe('warn')
    expect(skewLevel(CLOCK_THRESHOLDS.warn + 1)).toBe('bad')
    expect(skewLevel(-60_000)).toBe('bad')
  })

  it('30 秒正是 TOTP 的一格：超过它必须报 bad', () => {
    expect(CLOCK_THRESHOLDS.warn).toBe(30_000)
  })
})

describe('describeClock 的文案', () => {
  it('从未校准 → 提示使用本机时钟', () => {
    const d = describeClock(EMPTY_CLOCK, T0)
    expect(d.level).toBe('ok')
    expect(d.stale).toBe(true)
    expect(d.message).toContain('未校时')
  })

  it('应用可信的 45 秒修正后显示已校准', () => {
    const s = { ...EMPTY_CLOCK, offsetMs: -45_000, source: 'sntp' as const, measuredAt: T0, confidenceMs: 50, calibratedTrueMs: T0, driftPpm: 0 }
    const d = describeClock(s, T0)
    expect(d.level).toBe('ok')
    expect(d.skewMs).toBe(45_000)
    expect(d.message).toBe('已校准')
  })

  it('校准样本自身误差较大时提示重新对表', () => {
    const s = { ...EMPTY_CLOCK, offsetMs: 50, source: 'sntp' as const, measuredAt: T0, confidenceMs: 10_000, calibratedTrueMs: T0, driftPpm: 0 }
    const d = describeClock(s, T0)
    expect(d.level).toBe('warn')
    expect(d.message).toContain('校准结果误差较大')
  })

  it('校准于 3 天前 → stale', () => {
    const s = { ...EMPTY_CLOCK, offsetMs: 100, source: 'sntp' as const, measuredAt: T0 - 72 * 3_600_000, confidenceMs: 50, calibratedTrueMs: T0 - 72 * 3_600_000 }
    expect(hoursSinceCalibration(s, T0)).toBeCloseTo(72)
    expect(describeClock(s, T0).stale).toBe(true)
  })
})

describe('applyProbe / adjustManual', () => {
  it('探测把 offset 设为 trueMs − wallMs', () => {
    const s = applyProbe(EMPTY_CLOCK, { trueMs: T0 + 5000, wallMs: T0, confidenceMs: 600 })
    expect(s.offsetMs).toBe(5000)
    expect(s.source).toBe('sntp')
    expect(s.measuredAt).toBe(T0)
    expect(s.confidenceMs).toBe(600)
  })

  it('置信半径不会被写成负数', () => {
    const s = applyProbe(EMPTY_CLOCK, { trueMs: T0, wallMs: T0, confidenceMs: -5 })
    expect(s.confidenceMs).toBe(0)
  })

  it('两次探测之间超过 1 分钟才估漂移', () => {
    const first = applyProbe(EMPTY_CLOCK, { trueMs: T0, wallMs: T0, confidenceMs: 500 })
    // 1 小时后本机慢了 180 ms → 180ms / 3.6e6ms = 50 ppm
    const second = applyProbe(first, { trueMs: T0 + 3_600_180, wallMs: T0 + 3_600_000, confidenceMs: 500 })
    expect(second.offsetMs).toBe(180)
    expect(second.driftPpm).toBeCloseTo(50, 1)
  })

  it('漂移估计限幅 ±200ppm（≈17 秒/天），不接受离谱值', () => {
    const first = applyProbe(EMPTY_CLOCK, { trueMs: T0, wallMs: T0, confidenceMs: 500 })
    const crazy = applyProbe(first, { trueMs: T0 + 3_700_000, wallMs: T0 + 3_600_000, confidenceMs: 500 })
    expect(crazy.offsetMs).toBe(100_000)
    expect(crazy.driftPpm).toBe(200)
  })

  it('间隔太短（<1 分钟）不重估漂移，避免噪声', () => {
    const first = applyProbe(EMPTY_CLOCK, { trueMs: T0, wallMs: T0, confidenceMs: 500 })
    const second = applyProbe(first, { trueMs: T0 + 30_000, wallMs: T0 + 10_000, confidenceMs: 500 })
    expect(second.driftPpm).toBe(0)
    expect(second.offsetMs).toBe(20_000)
  })

  it('手动微调会清掉漂移估计并改 source', () => {
    const prev = { ...EMPTY_CLOCK, offsetMs: 3000, driftPpm: 50, source: 'sntp' as const, measuredAt: T0, confidenceMs: 100, calibratedTrueMs: T0 }
    const next = adjustManual(prev, -5000, T0 + 1000)
    expect(next.offsetMs).toBe(-2000)
    expect(next.driftPpm).toBe(0)
    expect(next.source).toBe('manual')
    expect(describeClock(next, T0 + 1000).message).toContain('手动偏移')
  })
})

describe('格式化', () => {
  it('formatSkew 一位小数、正负号、零', () => {
    expect(formatSkew(0)).toBe('0 秒')
    expect(formatSkew(3_240)).toBe('+3.2 秒')
    expect(formatSkew(-45_000)).toBe('\u221245.0 秒')
    expect(formatSkew(49)).toBe('0 秒')
  })

  it('formatCalibratedAgo 分/时/天三档', () => {
    const mk = (agoMs: number) => ({ ...EMPTY_CLOCK, measuredAt: T0 - agoMs })
    expect(formatCalibratedAgo(mk(30_000), T0)).toBe('1 分钟前')
    expect(formatCalibratedAgo(mk(5 * 3_600_000), T0)).toBe('5 小时前')
    expect(formatCalibratedAgo(mk(72 * 3_600_000), T0)).toBe('3 天前')
    expect(formatCalibratedAgo(EMPTY_CLOCK, T0)).toBe('从未')
  })
})

describe('clock.json 持久化（明文，不含密钥）', () => {
  it('往返一致', () => {
    const s = applyProbe(EMPTY_CLOCK, { trueMs: T0 + 9_000, wallMs: T0, confidenceMs: 700 })
    const withDrift = { ...s, driftPpm: 12 }
    const parsed = parseClock(serializeClock(withDrift))
    expect(parsed).toEqual(withDrift)
  })

  it('损坏 / 版本不符 / 字段跑偏 → 返回 null（调用方回落 EMPTY_CLOCK）', () => {
    expect(parseClock('{')).toBeNull()
    expect(parseClock('null')).toBeNull()
    expect(parseClock('[]')).toBeNull()
    expect(parseClock(JSON.stringify({ version: 2, offsetMs: 1 }))).toBeNull()
  })

  it('数值字段被写成字符串时按默认值处理；source 缺失/非法 → 整条按从未校时作废', () => {
    // 字段类型跑偏但 source 合法：逐字段回落默认
    const parsed = parseClock(JSON.stringify({ version: 1, offsetMs: '123', measuredAt: 5, source: 'sntp' }))
    expect(parsed).not.toBeNull()
    expect(parsed!.offsetMs).toBe(0)
    expect(parsed!.measuredAt).toBe(5)
    expect(parsed!.source).toBe('sntp')
    // source 缺失/非法：校准记录来历不明 → 整条作废（诚实口径「未校时」，残留偏移不得生效）
    expect(parseClock(JSON.stringify({ version: 1, offsetMs: '123', measuredAt: 5, source: 'weird' }))).toEqual(EMPTY_CLOCK)
    expect(parseClock(JSON.stringify({ version: 1, offsetMs: 5000 }))).toEqual(EMPTY_CLOCK)
  })

  it('序列化结果里绝不含 Base32 密钥形态的长串', () => {
    const raw = serializeClock(applyProbe(EMPTY_CLOCK, { trueMs: T0, wallMs: T0, confidenceMs: 0 }))
    expect(raw).not.toMatch(/[A-Z2-7]{16,}/)
    expect(JSON.parse(raw).format).toBe('localotp-clock')
  })
})

describe('被污染的 clock.json（回归：2026-11-22 三维自检）', () => {
  it('offsetMs=±1e308 整条作废，毒偏移进不了出码链路', () => {
    expect(parseClock('{"version":1,"source":"sntp","offsetMs":1e308}')).toEqual(EMPTY_CLOCK)
    expect(parseClock('{"version":1,"source":"sntp","offsetMs":-1e308,"measuredAt":5}')).toEqual(EMPTY_CLOCK)
  })

  it('真实量级的偏移原样保留（坏 CMOS 回到 1970 也就 ~1.8e12 ms）', () => {
    const parsed = parseClock('{"version":1,"source":"sntp","offsetMs":1800000000000,"measuredAt":1795300000000}')
    expect(parsed!.offsetMs).toBe(1_800_000_000_000)
    expect(parsed!.measuredAt).toBe(1_795_300_000_000)
  })

  it('driftPpm 超出 ±200 → 丢弃该字段（0 = 不估漂移）；范围内原样', () => {
    expect(parseClock('{"version":1,"source":"sntp","offsetMs":0,"driftPpm":1e308}')!.driftPpm).toBe(0)
    expect(parseClock('{"version":1,"source":"sntp","offsetMs":0,"driftPpm":-1e308}')!.driftPpm).toBe(0)
    expect(parseClock('{"version":1,"source":"sntp","offsetMs":0,"driftPpm":150}')!.driftPpm).toBe(150)
  })

  it('时间戳字段超量级 → 按 null 处理，漂移项随之失活', () => {
    const parsed = parseClock(
      '{"version":1,"source":"sntp","offsetMs":10,"driftPpm":100,"measuredAt":1e308,"calibratedTrueMs":1e308}',
    )
    expect(parsed!.measuredAt).toBeNull()
    expect(parsed!.calibratedTrueMs).toBeNull()
    expect(trustedNowMs(parsed!, T0)).toBe(T0 + 10)
  })
})
