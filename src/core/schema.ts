/**
 * 数据模型与校验 —— vault 明文负载（加密前 / 解密后的结构）。
 *
 * 一条 TOTP 条目的最小必要集 + 少量本地便利字段。密钥在负载里**始终存 Base32 原文**
 * （不是解码后的字节），这样复制到别的 App 时不会因尾随位丢弃策略不同而对不上，也便于人工核对。
 */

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
  /** 密钥，Base32、大写、无填充。 */
  secretBase32: string
  algo: HotpAlgo
  digits: number
  /** 时间步长，秒。逐条独立 —— 有站点用 60 秒甚至更少见的首选项。 */
  period: number
  epoch: number
  note: string
  pinned: boolean
  createdAt: number
  updatedAt: number
  /** 旧版本的使用时间，继续随快照读写。 */
  lastUsedAt: number | null
  /** 无名称且无账号标识时分配，仅用于本机列表的称呼。 */
  unnamedNumber?: number
  /**
   * 恢复码提醒已送达标记（v1.1 第 4 项，纯 UX 字段）：非 null = 已向用户提示过「该站点
   * 通常随 2FA 发放恢复码」，不再重复轰炸（导入预览并入即送达 / 录入表单点了「知道了」）。
   * 判定口径在 src/core/recoveryhint.ts。VAULT_VERSION 不递增：旧库无此字段照读（补 null），
   * 旧版应用读新库会丢弃此字段（重写时 ack 丢失 → 提示可能复现），种子与参数不受影响。
   */
  recoveryHintAckedAt: number | null
  /**
   * 恢复码原文，一行一个；不透明、区分大小写。仅去每行首尾空白并忽略空行，
   * 不上转、不去重。字段缺席 = 未记录，不补写旧库；VAULT_VERSION 保持 1。
   * 仅随主库加密保存，不进入导出、搜索、列表或日志。
   */
  recoveryCodes?: string
}

export interface VaultSettings {
  /** 空闲多少秒后自动锁。0 = 不自动锁（不推荐，但给人留口子）。 */
  autoLockSeconds: number
  lockOnBlur: boolean
  sntpEnabled: boolean
  sntpServers: string[]
  theme: 'system' | 'light' | 'dark'
  /** 复制到剪贴板后多少毫秒自动清除。0 = 不清除。 */
  clipboardClearMs: number
  /** 系统托盘图标。关掉时「关闭即隐藏」一并强制关闭（没有图标的隐藏等于窗口凭空消失）。 */
  trayEnabled: boolean
  /** 点关闭按钮 = 隐藏到托盘。默认关：X 就是退出，与既有语义一致。 */
  closeToTray: boolean
  /** 开机自启（Windows 写 HKCU 当前用户的 Run 键，无需管理员）。默认关。 */
  autostartEnabled: boolean
  /** 全局热键唤起主窗口。默认关。 */
  hotkeyEnabled: boolean
  /** 热键组合串（global-shortcut 口径，如 Ctrl+Alt+O）。留空回落默认常量。 */
  hotkeyAccelerator: string
}

/** 全局热键的出厂组合。常量放这里便于将来整体改；用户改完仍以 vault 里的值为准。 */
export const DEFAULT_HOTKEY_ACCELERATOR = 'Ctrl+Alt+O'

/**
 * 尚未确认的录入原文。允许输入到一半，只随加密库保存，不参与出码或跨应用导出。
 * 读回时四字段任一类型不符 → 整条丢弃 + 记一条 notice（便利字段，不许把用户锁在库外）。
 */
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
  // 0.4.0 起出厂主题是「晨光纸白（light）」：首帧由 index.html 的 data-theme="light" 钉住，
  // 库未解锁读不到设置时也按 light 兜底；显式选了 system/dark 的旧库解锁后照常切换。
  theme: 'light',
  clipboardClearMs: 0,
  // 托盘与自启：托盘默认开（只多一个图标，不改任何窗口行为），其余三项全部默认关 ——
  // 出厂时 X 还是退出、不写注册表、不占全局热键，既有窗口语义与脚本路径逐字节不变。
  trayEnabled: true,
  closeToTray: false,
  autostartEnabled: false,
  hotkeyEnabled: false,
  hotkeyAccelerator: DEFAULT_HOTKEY_ACCELERATOR,
}

// 老库缺少这些字段时，沿用旧版默认行为。
const LEGACY_SETTINGS = {
  autoLockSeconds: 60,
  lockOnBlur: true,
  clipboardClearMs: 15_000,
}

/**
 * 壳层设置的纯归一化规则：没有托盘就不许有「关闭即隐藏」。
 * 读写两侧都过这道（validatePayload 在读时调，UI 保存时也调），库里永远存不出矛盾组合。
 */
export function normalizeSettings(s: VaultSettings): VaultSettings {
  if (s.trayEnabled) return s
  return { ...s, closeToTray: false }
}

/** 出厂空库：零条目、不含任何示例数据。 */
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
  /** 恢复码提醒已送达标记；缺省 null = 未送达（录入表单未点「知道了」）。 */
  recoveryHintAckedAt?: number | null
  /** 恢复码原文，一行一个；空串表示未记录。 */
  recoveryCodes?: string
}

/** 仅规范化行边界与首尾空白，内容保持不透明、区分大小写。 */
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
    // 旧条目/未填写草稿保持字段缺席；只有实际有内容才写入，避免旧版降级写回时凭空多字段。
    ...(recoveryCodes === undefined || recoveryCodes === '' ? {} : { recoveryCodes }),
  }
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d)
const bool = (v: unknown, d: boolean): boolean => (typeof v === 'boolean' ? v : d)

/**
 * `ok` 支上的 `notices` 只在「负载打开了、但有**便利字段**坏了被就地丢弃」时出现（当前唯一来源是
 * accountDraft）。文案固定，不含字段名、值与长度 —— 草稿里的 `secret` / `recoveryCodes` 可能就是
 * 凭据本体，不许进任何提示、日志或错误串。干净负载不带这个键（条件展开），所以既有
 * `payload` / `errors` 消费方与保管层契约测试的整体比较都不受影响。
 */
export type ValidateResult = { ok: true; payload: VaultPayload; notices?: string[] } | { ok: false; errors: string[] }

/** accountDraft 坏值降级时记的唯一一句固定 notice（见 validatePayload 的两级口径）。 */
const DRAFT_DISCARDED_NOTICE = '上次没填完的录入草稿不是本应用写的格式，已丢弃；账号、恢复码与设置都照常打开。'

/**
 * 严格校验解密后的负载。不抛异常而是收集错误 —— 损坏的库要能告诉用户「第几条坏了」。
 *
 * 两级口径（别合并成一级）：
 * 1. **条目**任一硬字段坏 → 整库拒绝。宁可让用户先用同目录的 `vault.lotp.bak` 手工回滚，
 *    也不静默丢种子或放行一条有歧义的账号（AGENTS 风险表第 1 层）。
 *    注：UI **没有**「跳过坏条目继续打开」的能力 —— `src/app.ts` 的 `describeUnlockError` 收到
 *    `unlockKind === 'corrupt'` 只点名报错并提示回滚。旧注释承诺过这个选项，属注释说谎，2026-11-26 改成说实话。
 * 2. **便利字段**坏 → 就地降级 + 记 notice，库照常打开：`settings` 脏值回落默认、
 *    `recoveryHintAckedAt` 脏值补 null、`accountDraft` 坏值整条丢弃。一个没填完的草稿
 *    （不参与出码、也不进跨应用导出）不许把用户锁在自己的库外面。
 */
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
    // id 是出码缓存与「按条目操作」的键：同 id 条目会互相覆盖、操作对象歧义。
    // 正常写入不可能重复（id 来自 newEntryId），重复只可能来自手工改库或外部导入 —— 点名拒绝，不静默合并。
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
      // 恢复码提醒标记（lastUsedAt 同款写法）：缺席/脏值补 null —— 旧库条目照读不误
      recoveryHintAckedAt:
        typeof e.recoveryHintAckedAt === 'number' && Number.isFinite(e.recoveryHintAckedAt) ? e.recoveryHintAckedAt : null,
    }
    // 缺席必须保持缺席，不补空串；显式字符串才规范化并保留。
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
    // 缺失/非法 theme 一律回落 light（0.4.0 起的出厂观感）；显式 system/dark 原样保留
    theme: themeRaw === 'light' || themeRaw === 'dark' || themeRaw === 'system' ? themeRaw : 'light',
    clipboardClearMs: Math.max(0, Math.round(num(s.clipboardClearMs, LEGACY_SETTINGS.clipboardClearMs))),
    trayEnabled: bool(s.trayEnabled, DEFAULT_SETTINGS.trayEnabled),
    closeToTray: bool(s.closeToTray, DEFAULT_SETTINGS.closeToTray),
    autostartEnabled: bool(s.autostartEnabled, DEFAULT_SETTINGS.autostartEnabled),
    hotkeyEnabled: bool(s.hotkeyEnabled, DEFAULT_SETTINGS.hotkeyEnabled),
    hotkeyAccelerator: accelerator === '' ? DEFAULT_HOTKEY_ACCELERATOR : accelerator,
  })

  // 录入草稿是便利字段：类型不符就**整条丢弃 + 记一条固定 notice**，绝不升级成整库拒绝
  // （口径照上面 recoveryHintAckedAt 的脏值补 null）。只按类型判，**不设长度阈值**：
  // 全仓对所有文本字段都没有长度上限，而密钥框允许直接粘 otpauth:// / 迁移链接（KB 级是正常输入），
  // 任何长度闸门都会把用户真数据当坏值丢。
  const notices: string[] = []
  let accountDraft: AccountDraft | undefined
  // 显式 null 视同「没有草稿」：静默丢弃、不惊动用户 —— 本应用清除草稿走**删键**
  // （src/app.ts 的 withoutAccountDraft），null 只可能来自外部写手。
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
    // append 语义：只在真有降级发生时带这个键（干净库不多），将来第二类降级直接 push
    ...(notices.length > 0 && { notices }),
  }
}

function isUnnamed(entry: TotpEntry): boolean {
  return !entry.issuer.trim() && !entry.accountName.trim()
}

export function hasMultipleUnnamed(entries: readonly TotpEntry[]): boolean {
  return entries.filter(isUnnamed).length > 1
}

/** 给多个无名账号补编号。已有编号优先，搜索、重命名或删除时保留其余编号。 */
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

/** 列表排序：置顶优先，再按名称、账号标识及创建时间排列。 */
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

/** 搜索匹配（大小写不敏感，空格分词 AND）。 */
export function matchEntry(entry: TotpEntry, query: string, visibleName = ''): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const hay = `${entry.issuer} ${entry.accountName} ${entry.note} ${visibleName}`.toLowerCase()
  return q.split(/\s+/).every((token) => hay.includes(token))
}
