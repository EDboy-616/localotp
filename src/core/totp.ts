import { hotp, normalizeAlgo, type HotpAlgo } from './hotp.js'

export interface TotpOptions {
  digits?: number
  algo?: HotpAlgo

  period?: number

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

export function timeStep(unixMs: number, period = DEFAULT_PERIOD, epoch = DEFAULT_EPOCH): bigint {
  assertPeriod(period)
  const seconds = Math.floor(unixMs / 1000) - epoch

  return BigInt(Math.floor(seconds / period))
}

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

function inStepSeconds(unixMs: number, period: number, epoch: number): number {
  assertPeriod(period)
  return ((Math.floor(unixMs / 1000) - epoch) % period + period) % period
}

export function secondsRemaining(unixMs: number, period = DEFAULT_PERIOD, epoch = DEFAULT_EPOCH): number {
  return period - inStepSeconds(unixMs, period, epoch)
}

export function periodProgress(unixMs: number, period = DEFAULT_PERIOD, epoch = DEFAULT_EPOCH): number {
  return inStepSeconds(unixMs, period, epoch) / period
}

export function groupCode(code: string): string {
  if (code.length === 6) return `${code.slice(0, 3)} ${code.slice(3)}`
  if (code.length === 8) return `${code.slice(0, 4)} ${code.slice(4)}`
  return code
}
