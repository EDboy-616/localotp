/**
 * TOTP（RFC 6238）。
 *
 *   T = floor((Current Unix time − T0) / X)
 *   TOTP = HOTP(K, T)，X 默认 30 秒，T0 默认 0。
 *
 * 本模块**不自己读时钟**：时间一律由参数传入（默认值 Date.now() 只出现在 UI 适配层）。
 * 唯一时基入口是 `../core/clock.ts` 的 trustedNowMs()，这样「显示的码」与「环形倒计时」
 * 不可能各拿一个时间源而在 30 秒边界上差一拍。
 */

import { hotp, normalizeAlgo, type HotpAlgo } from './hotp.js'

export interface TotpOptions {
  digits?: number
  algo?: HotpAlgo
  /** 时间步长，秒。 */
  period?: number
  /** epoch / T0，Unix 秒。 */
  epoch?: number
}

export const DEFAULT_PERIOD = 30
export const DEFAULT_EPOCH = 0
export const DEFAULT_DIGITS = 6

export function assertPeriod(period: number): void {
  if (!Number.isFinite(period) || !Number.isInteger(period) || period <= 0) {
    throw new RangeError(`period 必须是正整数秒（当前 ${period}）`)
  }
}

/** 时间步 T。用 BigInt 除法（向零截断）前先把分子规整为向下取整的整数秒。 */
export function timeStep(unixMs: number, period = DEFAULT_PERIOD, epoch = DEFAULT_EPOCH): bigint {
  assertPeriod(period)
  const seconds = Math.floor(unixMs / 1000) - epoch
  // 时钟被调到 1970 年前 / epoch 参数很大的极端情况下 seconds 可为负，
  // 此处向下取整到负数步长，由调用方（UI）负责显示时钟异常告警而不是静默出错码。
  return BigInt(Math.floor(seconds / period))
}

/** 已知 T 直接算码 —— RFC 6238 附录 B 的官方向量就是按 T 给出的。 */
export function totpAtStep(
  key: Uint8Array,
  step: bigint,
  digits = DEFAULT_DIGITS,
  algo: HotpAlgo = 'SHA1',
): Promise<string> {
  return hotp(key, step, digits, algo)
}

export async function totp(
  key: Uint8Array,
  unixMs: number,
  options: TotpOptions = {},
): Promise<string> {
  const period = options.period ?? DEFAULT_PERIOD
  const epoch = options.epoch ?? DEFAULT_EPOCH
  const algo = options.algo ? normalizeAlgo(options.algo) : 'SHA1'
  return totpAtStep(key, timeStep(unixMs, period, epoch), options.digits ?? DEFAULT_DIGITS, algo)
}

/**
 * 本步内已过的整秒数 0..period-1。epoch 之前的时间规整到正的等价步（双取模），
 * 调用方不必为负时钟特判。period 校验集中在这里，两个公开函数共用。
 */
function inStepSeconds(unixMs: number, period: number, epoch: number): number {
  assertPeriod(period)
  return ((Math.floor(unixMs / 1000) - epoch) % period + period) % period
}

/** 本步还剩多少秒（用于环形倒计时与「提前 5 秒不要复制」的判断）。 */
export function secondsRemaining(unixMs: number, period = DEFAULT_PERIOD, epoch = DEFAULT_EPOCH): number {
  return period - inStepSeconds(unixMs, period, epoch)
}

/** 本步已过比例 0..1（SVG 环形进度）。 */
export function periodProgress(unixMs: number, period = DEFAULT_PERIOD, epoch = DEFAULT_EPOCH): number {
  return inStepSeconds(unixMs, period, epoch) / period
}

/** 码的展示分组：6 位 → "123 456"；8 位 → "1234 5678"。只影响显示，不影响值。 */
export function groupCode(code: string): string {
  if (code.length === 6) return `${code.slice(0, 3)} ${code.slice(3)}`
  if (code.length === 8) return `${code.slice(0, 4)} ${code.slice(4)}`
  return code
}
