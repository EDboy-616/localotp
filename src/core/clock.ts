/**
 * 时钟子系统 —— 本项目与「随便一个 TOTP 网页」真正的分水岭。
 *
 * TOTP 每 30 秒换一格。本机时钟偏 ±15 秒就可能算出邻位码，偏超过 30 秒几乎必错，
 * 而用户此时看到的是「我密钥没抄错啊」—— 所以偏移必须做成**可测、可存、可显示、可手动降级**的东西。
 *
 *   trustedNowMs = Date.now() + offsetMs + driftPpm/1e6 × (now − measuredAt)
 *
 * `offsetMs/driftPpm/measuredAt/source` 不含任何密钥，因此可以明文持久化（vault 之外），
 * 断网冷启动也能立刻用上上次校准结果 —— 这是「离线可用」的关键。
 */

export type ClockSource = 'none' | 'sntp' | 'cache' | 'manual'

export interface ClockState {
  /** 本机时钟需要加上的毫秒数才是可信时间。 */
  offsetMs: number
  /** 漂移率，ppm = 1e-6 秒/秒；0 表示未测。 */
  driftPpm: number
  /** 上次校准时的 Date.now()；null = 从未校准。 */
  measuredAt: number | null
  source: ClockSource
  /** 该校准结果自身的置信半径（毫秒）。 */
  confidenceMs: number
  /** 展示用：上次校准成功的真实 Unix 毫秒时间（不受本机时钟影响）。 */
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

/** 状态分档阈值（毫秒）。30 秒是硬失败线：超过它必须叫用户手动微调。 */
export const CLOCK_THRESHOLDS = { ok: 5_000, warn: 30_000 } as const

export type SkewLevel = 'ok' | 'warn' | 'bad'

export function skewLevel(absOffsetMs: number): SkewLevel {
  const a = Math.abs(absOffsetMs)
  if (a <= CLOCK_THRESHOLDS.ok) return 'ok'
  if (a <= CLOCK_THRESHOLDS.warn) return 'warn'
  return 'bad'
}

/** 唯一时基入口。UI 里任何地方都不许直接调 Date.now() 来出码。 */
export function trustedNowMs(state: ClockState, wallNowMs: number = Date.now()): number {
  if (state.measuredAt === null || state.driftPpm === 0) return wallNowMs + state.offsetMs
  const since = wallNowMs - state.measuredAt
  return Math.round(wallNowMs + state.offsetMs + (since * state.driftPpm) / 1_000_000)
}

export interface SnipProbe {
  /** 服务器给出的真实时间（毫秒），应已含 RTT/2 中点修正。 */
  trueMs: number
  /** 采样瞬间的 Date.now()。 */
  wallMs: number
  /** 该次采样的置信半径（毫秒），例如 500 + rtt/2。 */
  confidenceMs: number
}

/** 用一次成功探测更新状态；有历史样本时顺带估一次漂移率（限幅 ±200ppm ≈ ±17 秒/天）。 */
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

/** 手动微调：整体平移偏移量，并把 measuredAt 归零到当前墙钟、清掉漂移估计。 */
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

/** 距上次校准过去多少小时（用于「陈旧」提示）。从未校准返回 null。 */
export function hoursSinceCalibration(state: ClockState, wallNowMs: number = Date.now()): number | null {
  if (state.measuredAt === null) return null
  return (wallNowMs - state.measuredAt) / 3_600_000
}

export interface ClockStatus {
  level: SkewLevel
  /** 本机 − 可信 ≈ 这个值（取反的 offset，符合「快 X 秒 / 慢 X 秒」的口语）。 */
  skewMs: number
  stale: boolean
  message: string
}

export const STALE_AFTER_HOURS = 24

/** 状态条要说的话。三档 + 陈旧 + 从未校准，全部在这里生成，UI 只负责渲染。 */
export function describeClock(state: ClockState, wallNowMs: number = Date.now()): ClockStatus {
  const skewMs = -state.offsetMs
  const level = state.source === 'none' ? 'ok' : skewLevel(state.offsetMs)
  const hours = hoursSinceCalibration(state, wallNowMs)
  const stale = hours === null || hours > STALE_AFTER_HOURS

  let message: string
  if (state.source === 'none') {
    message = '未校时：使用本机时钟'
  } else if (state.source === 'manual') {
    message = `手动偏移 ${formatSkew(-state.offsetMs)}`
  } else if (level === 'ok') {
    message = `时钟正常（偏差 ${formatSkew(skewMs)}）`
  } else if (level === 'warn') {
    message = `时钟偏差 ${formatSkew(skewMs)}：临近 30 秒边界时可能取到邻位码`
  } else {
    message = `时钟偏差 ${formatSkew(skewMs)}：已超过一格，出码很可能不被接受，请手动微调`
  }

  return { level, skewMs, stale, message }
}

/** "+3.2 秒" / "−45 秒" / "0 秒"。用 U+2212 减号，与 UI 字号对齐更好看。 */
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

/** 明文持久化（`clock.json`）—— 不含任何密钥，可安全落盘。 */
export function serializeClock(state: ClockState): string {
  return JSON.stringify({ format: 'localotp-clock', version: 1, ...state }, null, 2)
}

/** 量级闸门：真实时间戳/偏移哪怕 CMOS 归零回到 1970 也只有 ~1.8e12 ms；超线只可能是污染。 */
const MS_SANITY_LIMIT = 1e15

export function parseClock(raw: string): ClockState | null {
  try {
    const obj = JSON.parse(raw) as Partial<ClockState> & { version?: number }
    if (typeof obj !== 'object' || obj === null) return null
    if (obj.version !== 1) return null
    const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d)
    // source 缺失/非法 = 这条校准记录来历不明：整条按「从未校时」作废。旧实现回退成 'cache'，
    // 状态条会谎称「时钟正常」；也不能在「未校时」的口径下悄悄保留残留偏移。
    const source: ClockSource =
      obj.source === 'sntp' || obj.source === 'manual' || obj.source === 'cache' || obj.source === 'none'
        ? obj.source
        : 'none'
    const offsetMs = num(obj.offsetMs, 0)
    if (source === 'none' || Math.abs(offsetMs) > MS_SANITY_LIMIT) return { ...EMPTY_CLOCK }
    // 漂移率超出 ±200ppm（applyProbe 自己的限幅）必非本程序写入 → 丢弃该字段，毒值进不了算术。
    const rawDriftPpm = num(obj.driftPpm, 0)
    const driftPpm = Math.abs(rawDriftPpm) <= 200 ? rawDriftPpm : 0
    // 时间戳同样过量级闸门：超线当 null（漂移项随之失活，见 trustedNowMs）。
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
