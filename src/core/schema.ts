// 校验口径：条目坏→整库拒绝（不静默丢种子）；便利字段坏→就地降级留 notice；恢复码缺席保持缺席。
import { decodeTotpSecret } from './base32.js'
import { assertDigits, HOTP_ALGOS, normalizeAlgo, type HotpAlgo } from './hotp.js'
import { DEFAULT_DIGITS, DEFAULT_EPOCH, DEFAULT_PERIOD } from './totp.js'

export const VAULT_FORMAT = 'localotp'
export const VAULT_VERSION = 1

export interface TotpEntry {
  id: string
  kind: 'totp'
  issuer: string
  accountName: string

  secretBase32: string
  algo: HotpAlgo
  digits: number

  period: number
  epoch: number
  note: string
  pinned: boolean
  createdAt: number
  updatedAt: number

  lastUsedAt: number | null

  unnamedNumber?: number

  recoveryHintAckedAt: number | null

  recoveryCodes?: string
}

export interface VaultSettings {

  autoLockSeconds: number
  lockOnBlur: boolean
  sntpEnabled: boolean
  sntpServers: string[]
  theme: 'system' | 'light' | 'dark'

  clipboardClearMs: number

  trayEnabled: boolean

  closeToTray: boolean

  autostartEnabled: boolean

  hotkeyEnabled: boolean

  hotkeyAccelerator: string
}

export const DEFAULT_HOTKEY_ACCELERATOR = 'Ctrl+Alt+O'

export interface AccountDraft {
  issuer: string
  accountName: string
  secret: string
  recoveryCodes: string
}

export interface VaultPayload {
  format: typeof VAULT_FORMAT
  version: typeof VAULT_VERSION
  entries: TotpEntry[]
  accountDraft?: AccountDraft
  settings: VaultSettings
  createdAt: number
  updatedAt: number
}

export const DEFAULT_SETTINGS: VaultSettings = {
  autoLockSeconds: 0,
  lockOnBlur: false,
  sntpEnabled: true,
  sntpServers: ['pool.ntp.org', 'ntp.aliyun.com', 'cn.pool.ntp.org'],

  theme: 'light',
  clipboardClearMs: 0,

  trayEnabled: true,
  closeToTray: false,
  autostartEnabled: false,
  hotkeyEnabled: false,
  hotkeyAccelerator: DEFAULT_HOTKEY_ACCELERATOR,
}

const LEGACY_SETTINGS = {
  autoLockSeconds: 60,
  lockOnBlur: true,
  clipboardClearMs: 15_000,
}

export function normalizeSettings(s: VaultSettings): VaultSettings {
  if (s.trayEnabled) return s
  return { ...s, closeToTray: false }
}

export function createEmptyPayload(now = Date.now()): VaultPayload {
  return {
    format: VAULT_FORMAT,
    version: VAULT_VERSION,
    entries: [],
    settings: { ...DEFAULT_SETTINGS, sntpServers: [...DEFAULT_SETTINGS.sntpServers] },
    createdAt: now,
    updatedAt: now,
  }
}

export function newEntryId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `e_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

export interface EntryDraft {
  issuer?: string
  accountName?: string
  secretBase32: string
  algo?: HotpAlgo
  digits?: number
  period?: number
  epoch?: number
  note?: string

  recoveryHintAckedAt?: number | null

  recoveryCodes?: string
}

export function normalizeRecoveryCodes(value: string): string {
  return value.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '').join('\n')
}

export function recoveryCodeCount(entry: Pick<TotpEntry, 'recoveryCodes'>): number {
  const value = (entry.recoveryCodes ?? '').trim()
  return value === '' ? 0 : value.split(/\r?\n/).length
}

export function makeEntry(draft: EntryDraft, now = Date.now()): TotpEntry {
  const algo = draft.algo ?? 'SHA1'
  const digits = draft.digits ?? DEFAULT_DIGITS
  assertDigits(digits)
  if (!Number.isInteger(draft.period ?? DEFAULT_PERIOD) || (draft.period ?? DEFAULT_PERIOD) <= 0) {
    throw new RangeError('period 必须是正整数秒')
  }
  const recoveryCodes = draft.recoveryCodes === undefined ? undefined : normalizeRecoveryCodes(draft.recoveryCodes)
  return {
    id: newEntryId(),
    kind: 'totp',
    issuer: (draft.issuer ?? '').trim(),
    accountName: (draft.accountName ?? '').trim(),
    secretBase32: draft.secretBase32.toUpperCase(),
    algo,
    digits,
    period: draft.period ?? DEFAULT_PERIOD,
    epoch: draft.epoch ?? DEFAULT_EPOCH,
    note: (draft.note ?? '').trim(),
    pinned: false,
    createdAt: now,
    updatedAt: now,
    lastUsedAt: null,
    recoveryHintAckedAt: draft.recoveryHintAckedAt ?? null,

    ...(recoveryCodes === undefined || recoveryCodes === '' ? {} : { recoveryCodes }),
  }
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d)
const bool = (v: unknown, d: boolean): boolean => (typeof v === 'boolean' ? v : d)

export type ValidateResult = { ok: true; payload: VaultPayload; notices?: string[] } | { ok: false; errors: string[] }

const DRAFT_DISCARDED_NOTICE = '上次没填完的录入草稿不是本应用写的格式，已丢弃；账号、恢复码与设置都照常打开。'

export function validatePayload(input: unknown): ValidateResult {
  const errors: string[] = []
  if (typeof input !== 'object' || input === null) return { ok: false, errors: ['负载不是对象'] }
  const obj = input as Record<string, unknown>

  if (obj.format !== VAULT_FORMAT) errors.push(`format 异常：${String(obj.format)}`)
  if (obj.version !== VAULT_VERSION) errors.push(`暂不支持的版本：${String(obj.version)}`)
  if (!Array.isArray(obj.entries)) errors.push('entries 不是数组')

  const rawEntries = Array.isArray(obj.entries) ? obj.entries : []
  const entries: TotpEntry[] = []
  const seenIds = new Map<string, number>()
  rawEntries.forEach((raw, i) => {
    if (typeof raw !== 'object' || raw === null) {
      errors.push(`第 ${i + 1} 条不是对象`)
      return
    }
    const e = raw as Record<string, unknown>
    const secret = str(e.secretBase32).toUpperCase()
    const decoded = decodeTotpSecret(secret)
    if (!decoded.ok) {
      errors.push(`第 ${i + 1} 条密钥无效：${decoded.error}`)
      return
    }
    let algo: HotpAlgo
    try {
      algo = normalizeAlgo(str(e.algo))
    } catch (err) {
      errors.push(`第 ${i + 1} 条：${err instanceof Error ? err.message : String(err)}`)
      return
    }
    const digits = num(e.digits, DEFAULT_DIGITS)
    try {
      assertDigits(digits)
    } catch {
      errors.push(`第 ${i + 1} 条位数非法：${digits}`)
      return
    }
    const period = num(e.period, DEFAULT_PERIOD)
    if (!Number.isInteger(period) || period <= 0) {
      errors.push(`第 ${i + 1} 条 period 非法：${period}`)
      return
    }
    if (!HOTP_ALGOS.includes(algo)) {
      errors.push(`第 ${i + 1} 条算法不支持：${algo}`)
      return
    }
    const id = str(e.id)

    const firstAt = id === '' ? undefined : seenIds.get(id)
    if (firstAt !== undefined) {
      errors.push(`第 ${i + 1} 条 id「${id}」与第 ${firstAt + 1} 条重复`)
      return
    }
    if (id !== '') seenIds.set(id, i)
    if (e.recoveryCodes !== undefined && typeof e.recoveryCodes !== 'string') {
      errors.push(`第 ${i + 1} 条恢复码类型异常：应为字符串`)
      return
    }
    const normalizedRecoveryCodes =
      e.recoveryCodes === undefined ? undefined : normalizeRecoveryCodes(e.recoveryCodes as string)
    const validated: TotpEntry = {
      id: id || newEntryId(),
      kind: 'totp',
      issuer: str(e.issuer),
      accountName: str(e.accountName),
      secretBase32: secret,
      algo,
      digits,
      period,
      epoch: num(e.epoch, 0),
      note: str(e.note),
      pinned: bool(e.pinned, false),
      createdAt: num(e.createdAt, Date.now()),
      updatedAt: num(e.updatedAt, Date.now()),
      lastUsedAt: typeof e.lastUsedAt === 'number' && Number.isFinite(e.lastUsedAt) ? e.lastUsedAt : null,

      recoveryHintAckedAt:
        typeof e.recoveryHintAckedAt === 'number' && Number.isFinite(e.recoveryHintAckedAt) ? e.recoveryHintAckedAt : null,
    }

    if (normalizedRecoveryCodes !== undefined) validated.recoveryCodes = normalizedRecoveryCodes
    if (typeof e.unnamedNumber === 'number' && Number.isSafeInteger(e.unnamedNumber) && e.unnamedNumber > 0) {
      validated.unnamedNumber = e.unnamedNumber
    }
    entries.push(validated)
  })

  const s = (typeof obj.settings === 'object' && obj.settings !== null ? obj.settings : {}) as Record<string, unknown>
  const servers = Array.isArray(s.sntpServers)
    ? s.sntpServers.map((v) => str(v).trim()).filter((v) => v !== '')
    : [...DEFAULT_SETTINGS.sntpServers]
  const themeRaw = str(s.theme)
  const accelerator = str(s.hotkeyAccelerator).trim()
  const settings: VaultSettings = normalizeSettings({
    autoLockSeconds: Math.max(0, Math.round(num(s.autoLockSeconds, LEGACY_SETTINGS.autoLockSeconds))),
    lockOnBlur: bool(s.lockOnBlur, LEGACY_SETTINGS.lockOnBlur),
    sntpEnabled: bool(s.sntpEnabled, DEFAULT_SETTINGS.sntpEnabled),
    sntpServers: servers.length > 0 ? servers : [...DEFAULT_SETTINGS.sntpServers],

    theme: themeRaw === 'light' || themeRaw === 'dark' || themeRaw === 'system' ? themeRaw : 'light',
    clipboardClearMs: Math.max(0, Math.round(num(s.clipboardClearMs, LEGACY_SETTINGS.clipboardClearMs))),
    trayEnabled: bool(s.trayEnabled, DEFAULT_SETTINGS.trayEnabled),
    closeToTray: bool(s.closeToTray, DEFAULT_SETTINGS.closeToTray),
    autostartEnabled: bool(s.autostartEnabled, DEFAULT_SETTINGS.autostartEnabled),
    hotkeyEnabled: bool(s.hotkeyEnabled, DEFAULT_SETTINGS.hotkeyEnabled),
    hotkeyAccelerator: accelerator === '' ? DEFAULT_HOTKEY_ACCELERATOR : accelerator,
  })

  const notices: string[] = []
  let accountDraft: AccountDraft | undefined

  if (obj.accountDraft !== undefined && obj.accountDraft !== null) {
    const draft = obj.accountDraft as Partial<AccountDraft>
    if (typeof draft === 'object' && typeof draft.issuer === 'string' && typeof draft.accountName === 'string' &&
        typeof draft.secret === 'string' && typeof draft.recoveryCodes === 'string') {
      accountDraft = { issuer: draft.issuer, accountName: draft.accountName, secret: draft.secret, recoveryCodes: draft.recoveryCodes }
    } else {
      notices.push(DRAFT_DISCARDED_NOTICE)
    }
  }
  if (errors.length > 0) return { ok: false, errors }

  return {
    ok: true,
    payload: {
      format: VAULT_FORMAT,
      version: VAULT_VERSION,
      entries: numberUnnamedEntries(entries),
      ...(accountDraft && { accountDraft }),
      settings,
      createdAt: num(obj.createdAt, Date.now()),
      updatedAt: num(obj.updatedAt, Date.now()),
    },

    ...(notices.length > 0 && { notices }),
  }
}

function isUnnamed(entry: TotpEntry): boolean {
  return !entry.issuer.trim() && !entry.accountName.trim()
}

export function hasMultipleUnnamed(entries: readonly TotpEntry[]): boolean {
  return entries.filter(isUnnamed).length > 1
}

export function numberUnnamedEntries(entries: readonly TotpEntry[]): TotpEntry[] {
  const used = new Set<number>()
  const assigned = new Set<string>()
  const multiple = hasMultipleUnnamed(entries)
  let next = 1
  for (const { id, unnamedNumber } of entries) {
    if (unnamedNumber === undefined || used.has(unnamedNumber)) continue
    used.add(unnamedNumber)
    assigned.add(id)
  }
  return entries.map((entry) => {
    if (assigned.has(entry.id)) return entry
    if (multiple && isUnnamed(entry)) {
      while (used.has(next)) next++
      return { ...entry, unnamedNumber: next++ }
    }
    if (entry.unnamedNumber === undefined) return entry
    const unnumbered = { ...entry }
    delete unnumbered.unnamedNumber
    return unnumbered
  })
}

export function sortEntries(
  entries: readonly TotpEntry[],
  displayName = (entry: TotpEntry) => entry.issuer.trim() || entry.accountName.trim(),
): TotpEntry[] {
  return [...entries].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    const aName = displayName(a)
    const bName = displayName(b)
    if (Boolean(aName) !== Boolean(bName)) return aName ? -1 : 1
    const ai = `${aName}\u0000${a.accountName.trim()}`.toLowerCase()
    const bi = `${bName}\u0000${b.accountName.trim()}`.toLowerCase()
    if (ai !== bi) return ai < bi ? -1 : 1
    if (!aName && !bName) {
      const aNumber = a.unnamedNumber ?? Number.MAX_SAFE_INTEGER
      const bNumber = b.unnamedNumber ?? Number.MAX_SAFE_INTEGER
      if (aNumber !== bNumber) return aNumber - bNumber
    }
    return a.createdAt - b.createdAt
  })
}

export function matchEntry(entry: TotpEntry, query: string, visibleName = ''): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const hay = `${entry.issuer} ${entry.accountName} ${entry.note} ${visibleName}`.toLowerCase()
  return q.split(/\s+/).every((token) => hay.includes(token))
}
