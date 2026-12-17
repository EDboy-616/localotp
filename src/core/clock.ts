// 可信时间 = 墙钟 + offset + 漂移外推；SNTP 样本 4 元组校验；墙钟跳变时校准清零。
export type ClockSource = 'none' | 'sntp' | 'cache' | 'manual'

export interface ClockState {

  offsetMs: number

  driftPpm: number

  measuredAt: number | null
  source: ClockSource

  confidenceMs: number

  calibratedTrueMs: number | null
}

export const EMPTY_CLOCK: ClockState = {
  offsetMs: 0,
  driftPpm: 0,
  measuredAt: null,
  source: 'none',
  confidenceMs: 0,
  calibratedTrueMs: null,
}

export const CLOCK_THRESHOLDS = { ok: 5_000, warn: 30_000 } as const

export type SkewLevel = 'ok' | 'warn' | 'bad'

export function skewLevel(absOffsetMs: number): SkewLevel {
  const a = Math.abs(absOffsetMs)
  if (a <= CLOCK_THRESHOLDS.ok) return 'ok'
  if (a <= CLOCK_THRESHOLDS.warn) return 'warn'
  return 'bad'
}

export function trustedNowMs(state: ClockState, wallNowMs: number = Date.now()): number {
  if (state.measuredAt === null || state.driftPpm === 0) return wallNowMs + state.offsetMs
  const since = Math.max(0, Math.min(wallNowMs - state.measuredAt, STALE_AFTER_HOURS * 3_600_000))
  return Math.round(wallNowMs + state.offsetMs + (since * state.driftPpm) / 1_000_000)
}

export interface SnipProbe {

  trueMs: number

  wallMs: number

  confidenceMs: number
}

export function applyProbe(prev: ClockState, probe: SnipProbe): ClockState {
  const offsetMs = Math.round(probe.trueMs - probe.wallMs)
  let driftPpm = prev.driftPpm
  if (
    prev.measuredAt !== null &&
    prev.source === 'sntp' &&
    probe.wallMs > prev.measuredAt &&
    Math.abs(probe.wallMs - prev.measuredAt) > 60_000
  ) {
    const measured = ((offsetMs - prev.offsetMs) / (probe.wallMs - prev.measuredAt)) * 1_000_000
    if (Number.isFinite(measured)) driftPpm = Math.max(-200, Math.min(200, Math.round(measured)))
  }
  return {
    offsetMs,
    driftPpm,
    measuredAt: probe.wallMs,
    source: 'sntp',
    confidenceMs: Math.max(0, Math.round(probe.confidenceMs)),
    calibratedTrueMs: probe.trueMs,
  }
}

export function adjustManual(prev: ClockState, deltaMs: number, wallNowMs: number = Date.now()): ClockState {
  return {
    offsetMs: Math.round(prev.offsetMs + deltaMs),
    driftPpm: 0,
    measuredAt: wallNowMs,
    source: 'manual',
    confidenceMs: 1_000,
    calibratedTrueMs: wallNowMs + prev.offsetMs + deltaMs,
  }
}

export function hoursSinceCalibration(state: ClockState, wallNowMs: number = Date.now()): number | null {
  if (state.measuredAt === null) return null
  return (wallNowMs - state.measuredAt) / 3_600_000
}

export interface ClockStatus {
  level: SkewLevel

  skewMs: number
  stale: boolean
  message: string
}

export const STALE_AFTER_HOURS = 24

export function describeClock(state: ClockState, wallNowMs: number = Date.now()): ClockStatus {
  const skewMs = -state.offsetMs
  const level = state.source === 'sntp' || state.source === 'cache' ? skewLevel(state.confidenceMs) : 'ok'
  const hours = hoursSinceCalibration(state, wallNowMs)
  const stale = hours === null || hours < 0 || hours >= STALE_AFTER_HOURS

  let message: string
  if (state.source === 'none') {
    message = '未校时：使用本机时钟'
  } else if (state.source === 'manual') {
    message = `手动偏移 ${formatSkew(-state.offsetMs)}`
  } else if (stale) {
    message = '正在使用上次校准，建议重新对表'
  } else if (level !== 'ok') {
    message = '校准结果误差较大，建议重新对表'
  } else {
    message = '已校准'
  }

  return { level, skewMs, stale, message }
}

export function formatSkew(ms: number): string {
  const rounded = Math.round(ms / 100) / 10
  if (Math.abs(rounded) < 0.05) return '0 秒'
  const sign = rounded > 0 ? '+' : '\u2212'
  return `${sign}${Math.abs(rounded).toFixed(1)} 秒`
}

export function formatCalibratedAgo(state: ClockState, wallNowMs: number = Date.now()): string {
  const hours = hoursSinceCalibration(state, wallNowMs)
  if (hours === null) return '从未'
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} 分钟前`
  if (hours < 48) return `${Math.round(hours)} 小时前`
  return `${Math.round(hours / 24)} 天前`
}

export function serializeClock(state: ClockState): string {
  return JSON.stringify({ format: 'localotp-clock', version: 1, ...state }, null, 2)
}

const MS_SANITY_LIMIT = 1e15

export function parseClock(raw: string): ClockState | null {
  try {
    const obj = JSON.parse(raw) as Partial<ClockState> & { version?: number }
    if (typeof obj !== 'object' || obj === null) return null
    if (obj.version !== 1) return null
    const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d)

    const source: ClockSource =
      obj.source === 'sntp' || obj.source === 'manual' || obj.source === 'cache' || obj.source === 'none'
        ? obj.source
        : 'none'
    const offsetMs = num(obj.offsetMs, 0)
    if (source === 'none' || Math.abs(offsetMs) > MS_SANITY_LIMIT) return { ...EMPTY_CLOCK }

    const rawDriftPpm = num(obj.driftPpm, 0)
    const driftPpm = Math.abs(rawDriftPpm) <= 200 ? rawDriftPpm : 0

    const epochMs = (v: unknown): number | null => {
      if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > MS_SANITY_LIMIT) return null
      return v
    }
    return {
      offsetMs,
      driftPpm,
      measuredAt: epochMs(obj.measuredAt),
      source,
      confidenceMs: num(obj.confidenceMs, 0),
      calibratedTrueMs: epochMs(obj.calibratedTrueMs),
    }
  } catch {
    return null
  }
}
