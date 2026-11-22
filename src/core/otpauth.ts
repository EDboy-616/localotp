/**
 * Key Uri Format（`otpauth://`）解析与生成 —— Google Authenticator 事实标准。
 *
 *   otpauth://totp/ACME%20Co:john.doe@example.com?secret=JBSWY3DPEHPK3PXP&issuer=ACME+Co&algorithm=SHA1&digits=6&period=30
 *
 * 规则（与本项目的取舍）：
 * - label 形如 `[issuer:]accountName`；**查询参数里的 issuer 优先**于 label 前缀（两者冲突时
 *   以参数为准，并在 warnings 里记一笔，UI 会提示用户）。
 * - v1 只实现 `totp`。遇到 `hotp` / `steam` 直接返回明确错误，不猜语义（推迟到 v1.1）。
 * - 缺省：algorithm=SHA1、digits=6、period=30、epoch=0。
 * - `period<=0`、`digits` 越界、算法非 SHA1/256/512 → 拒绝（不静默改成默认值）。
 */

import { decodeTotpSecret, encodeBase32 } from './base32.js'
import { assertDigits, normalizeAlgo, type HotpAlgo } from './hotp.js'
import { DEFAULT_DIGITS, DEFAULT_EPOCH, DEFAULT_PERIOD } from './totp.js'

export interface ParsedTotpUri {
  type: 'totp'
  /** 服务方名字，可能缺省。 */
  issuer: string | undefined
  /** 账号标识（邮箱 / 用户名）。 */
  accountName: string
  /** 列表标题：issuer 与 accountName 的组合结果。 */
  displayName: string
  /** 规范化后的 Base32 密钥（大写、无填充）—— 落库用这个。 */
  secretBase32: string
  secret: Uint8Array
  algo: HotpAlgo
  digits: number
  period: number
  epoch: number
  warnings: string[]
}

export type ParseResult =
  | { ok: true; uri: ParsedTotpUri }
  | { ok: false; error: string; hint?: string }

function safeDecode(part: string): string {
  try {
    return decodeURIComponent(part.replace(/\+/g, ' ')).trim()
  } catch {
    return part.trim()
  }
}

function intParam(params: URLSearchParams, name: string): number | undefined {
  const raw = params.get(name)
  if (raw === null || raw.trim() === '') return undefined
  const n = Number(raw.trim())
  if (!Number.isFinite(n)) throw new RangeError(`${name} 不是数字：${raw}`)
  return Math.trunc(n)
}

export function parseOtpauthUri(input: string): ParseResult {
  const trimmed = input.trim()
  if (!/^otpauth:\/\//i.test(trimmed)) {
    return { ok: false, error: '不是 otpauth:// 链接', hint: '纯密钥请直接粘贴密钥本身' }
  }

  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return { ok: false, error: 'otpauth 链接无法解析' }
  }

  const kind = url.host.toLowerCase() || url.pathname.split('/')[0]?.toLowerCase() || ''
  if (kind !== 'totp') {
    if (kind === 'hotp') return { ok: false, error: '暂不支持 HOTP（计数器型）', hint: '已列入 v1.1' }
    if (kind === 'steam') return { ok: false, error: '暂不支持 Steam 格式', hint: '已列入 v1.1' }
    return { ok: false, error: `未知的 otpauth 类型：${kind || '(空)'}` }
  }

  const warnings: string[] = []

  // label：去掉开头的 '/'，多段路径（个别站点会写成 /issuer/account）用 '/' 拼回后按 ':' 切。
  const label = safeDecode(url.pathname.replace(/^\/+/, '').replace(/\//g, ':'))
  let issuerFromLabel: string | undefined
  let accountName = label
  const colon = label.indexOf(':')
  if (colon >= 0) {
    issuerFromLabel = label.slice(0, colon).trim() || undefined
    accountName = label.slice(colon + 1).trim()
  }

  const params = url.searchParams
  const issuerFromParam = (params.get('issuer') ?? '').trim() || undefined
  if (issuerFromLabel && issuerFromParam && issuerFromLabel !== issuerFromParam) {
    warnings.push(`label 里的 issuer「${issuerFromLabel}」与参数 issuer「${issuerFromParam}」不一致，已取参数值`)
  }
  const issuer = issuerFromParam ?? issuerFromLabel

  const secretRaw = (params.get('secret') ?? '').trim()
  if (!secretRaw) return { ok: false, error: '缺少 secret 参数' }
  const decoded = decodeTotpSecret(secretRaw)
  if (!decoded.ok) return { ok: false, error: `密钥无效：${decoded.error}`, hint: decoded.hint }
  if (decoded.warnings.length) warnings.push(...decoded.warnings)

  let algo: HotpAlgo
  let digits: number
  let period: number
  let epoch: number
  try {
    algo = normalizeAlgo(params.get('algorithm') ?? undefined)
    digits = intParam(params, 'digits') ?? DEFAULT_DIGITS
    assertDigits(digits)
    period = intParam(params, 'period') ?? intParam(params, 'step') ?? DEFAULT_PERIOD
    if (!Number.isInteger(period) || period <= 0) throw new RangeError(`period 必须是正整数秒（当前 ${period}）`)
    epoch = intParam(params, 'epoch') ?? DEFAULT_EPOCH
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }

  const displayName = issuer ? (accountName ? `${issuer} (${accountName})` : issuer) : accountName || '(未命名)'

  return {
    ok: true,
    uri: {
      type: 'totp',
      issuer,
      accountName,
      displayName,
      secretBase32: encodeBase32(decoded.bytes),
      secret: decoded.bytes,
      algo,
      digits,
      period,
      epoch,
      warnings,
    },
  }
}

/**
 * 输入框智能识别：`otpauth://…` 走 URI 解析；否则按「纯 Base32 密钥」处理。
 * 返回的 warnings 会显示在表单里（含 0/1/8/9 混淆纠错提示）。
 */
export function parseCredentialInput(
  input: string,
  fallback: { issuer?: string; accountName?: string } = {},
): ParseResult {
  const trimmed = input.trim()
  if (!trimmed) return { ok: false, error: '请填写密钥或 otpauth 链接' }

  if (/^otpauth:\/\//i.test(trimmed)) {
    const result = parseOtpauthUri(trimmed)
    if (result.ok && !result.uri.issuer && fallback.issuer) {
      result.uri.issuer = fallback.issuer
      result.uri.displayName = fallback.accountName
        ? `${fallback.issuer} (${fallback.accountName})`
        : fallback.issuer
    }
    return result
  }

  // 多行/多枚粘贴：只接受单枚，避免用户误把一批种子一次塞进一条。
  const lines = trimmed.split(/[\r\n]+/).filter((l) => l.trim() !== '')
  if (lines.length > 1) {
    return { ok: false, error: `一次只能录入一枚密钥（检测到 ${lines.length} 行）` }
  }

  const decoded = decodeTotpSecret(trimmed)
  if (!decoded.ok) return { ok: false, error: decoded.error, hint: decoded.hint }

  const issuer = (fallback.issuer ?? '').trim() || undefined
  const accountName = (fallback.accountName ?? '').trim()
  return {
    ok: true,
    uri: {
      type: 'totp',
      issuer,
      accountName,
      displayName: issuer ? (accountName ? `${issuer} (${accountName})` : issuer) : accountName || '(未命名)',
      secretBase32: encodeBase32(decoded.bytes),
      secret: decoded.bytes,
      algo: 'SHA1',
      digits: DEFAULT_DIGITS,
      period: DEFAULT_PERIOD,
      epoch: DEFAULT_EPOCH,
      warnings: decoded.warnings,
    },
  }
}

/** 由条目生成 `otpauth://`（v1.1 的导出/迁移功能复用；先保证往返一致可测）。 */
export function buildOtpauthUri(entry: {
  issuer?: string | undefined
  accountName: string
  secretBase32: string
  algo?: HotpAlgo
  digits?: number
  period?: number
  epoch?: number
  label?: string | undefined
}): string {
  const issuer = entry.issuer?.trim()
  const account = entry.accountName.trim()
  const labelPath = issuer && account ? `${issuer}:${account}` : account || issuer || 'account'
  const params = new URLSearchParams({ secret: entry.secretBase32 })
  if (issuer) params.set('issuer', issuer)
  if (entry.algo && entry.algo !== 'SHA1') params.set('algorithm', entry.algo)
  if (entry.digits !== undefined && entry.digits !== DEFAULT_DIGITS) params.set('digits', String(entry.digits))
  if (entry.period !== undefined && entry.period !== DEFAULT_PERIOD) params.set('period', String(entry.period))
  if (entry.epoch !== undefined && entry.epoch !== DEFAULT_EPOCH) params.set('epoch', String(entry.epoch))
  return `otpauth://totp/${encodeURIComponent(labelPath)}?${params.toString()}`
}
