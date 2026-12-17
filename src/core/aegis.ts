// Aegis v1 兼容：明文 db 解析/生成、加密容器分类、收件人候选去重；位数仅 6/7/8，MD5/非 TOTP 拒收。
import { decodeTotpSecret, normalizeBase32 } from './base32.js'
import { normalizeAlgo, type HotpAlgo } from './hotp.js'
import type { EntryDraft, TotpEntry } from './schema.js'

const AEGIS_VAULT_VERSION = 1

const AEGIS_DB_VERSION = 3
const AEGIS_DB_VERSION_MAX = 3

const IMPORT_MIN_DIGITS = 6
const IMPORT_MAX_DIGITS = 8

const FATAL = '【无法导入】'

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export interface AegisVaultPort {

  readonly available: boolean

  decryptVault(fileText: string, passphrase: string): Promise<string>

  encryptVault(dbText: string, passphrase: string): Promise<string>
}

export type AegisClassify =
  | { ok: true; kind: 'plain' | 'encrypted'; version: number }
  | { ok: false; error: string }

export function classifyAegis(text: string): AegisClassify {
  let root: unknown
  try {
    root = JSON.parse(text)
  } catch {

    return { ok: false, error: '文件不是合法 JSON（Aegis v1 是纯 JSON 文本，没有二进制头）' }
  }
  if (typeof root !== 'object' || root === null || Array.isArray(root)) {
    return { ok: false, error: '顶层不是 JSON 对象' }
  }
  const obj = root as Record<string, unknown>

  const version = obj.version
  if (typeof version !== 'number' || !Number.isInteger(version)) {
    return { ok: false, error: '顶层 version 缺失或不是整数' }
  }
  if (version > AEGIS_VAULT_VERSION) {
    return { ok: false, error: `vault 版本 ${version} 不受支持（仅 version ${AEGIS_VAULT_VERSION}；官方对 >1 直接拒绝，VaultFile.java:64-66）` }
  }
  if (version < AEGIS_VAULT_VERSION) {
    return { ok: false, error: `vault 版本 ${version} 非法` }
  }

  const header = obj.header
  if (typeof header !== 'object' || header === null || Array.isArray(header)) {
    return { ok: false, error: 'header 缺失或不是对象' }
  }
  const h = header as Record<string, unknown>
  const slotsNull = h.slots === null
  const paramsNull = h.params === null

  if (slotsNull !== paramsNull) {
    return { ok: false, error: 'header.slots 与 header.params 必须同时为 null（明文备份）或同时非 null（加密 vault）' }
  }

  const db = obj.db
  if (slotsNull) {

    if (typeof db !== 'object' || db === null || Array.isArray(db)) {
      return { ok: false, error: '明文备份的 db 应是 JSON 对象（VaultFile.java:69-73）' }
    }
    return { ok: true, kind: 'plain', version }
  }

  if (typeof db !== 'string') {
    return { ok: false, error: '加密 vault 的 db 应是 Base64 密文字符串（VaultFile.java:69-73）' }
  }
  return { ok: true, kind: 'encrypted', version }
}

export type ImportCandidate =
  | { ok: true; label: string; draft: EntryDraft }
  | { ok: false; label: string; reason: string }

function displayLabel(issuer: string, accountName: string): string {
  if (issuer !== '' && accountName !== '') return `${issuer} (${accountName})`
  if (issuer !== '') return issuer
  if (accountName !== '') return accountName
  return '(未命名)'
}

export function parseAegisEntries(
  dbText: string,
  inject: { newUuid: () => string },
): { candidates: ImportCandidate[]; notes: string[] } {
  const notes: string[] = []

  let root: unknown
  try {
    root = JSON.parse(dbText)
  } catch {
    return { candidates: [], notes: [`${FATAL}内层 db 不是合法 JSON`] }
  }
  if (typeof root !== 'object' || root === null || Array.isArray(root)) {
    return { candidates: [], notes: [`${FATAL}内层 db 不是 JSON 对象`] }
  }
  const db = root as Record<string, unknown>

  const dbVersion = db.version
  if (typeof dbVersion !== 'number' || !Number.isInteger(dbVersion)) {
    return { candidates: [], notes: [`${FATAL}db.version 缺失或不是整数`] }
  }
  if (dbVersion > AEGIS_DB_VERSION_MAX) {
    return { candidates: [], notes: [`${FATAL}db.version ${dbVersion} 超出支持范围（1–${AEGIS_DB_VERSION_MAX}，Vault.java:60-63）`] }
  }

  const rawEntries = db.entries
  if (!Array.isArray(rawEntries)) {
    return { candidates: [], notes: [`${FATAL}db.entries 缺失或不是数组（Vault.java:65 起，entries 必需）`] }
  }
  if (rawEntries.length === 0) {
    return { candidates: [], notes: [`${FATAL}备份里没有任何条目`] }
  }

  const candidates: ImportCandidate[] = []
  let favorites = 0
  let withGroups = 0
  let withIcons = 0
  let missingUuid = 0
  let shortSeeds = 0

  rawEntries.forEach((raw, i) => {
    const pos = `第 ${i + 1} 条`
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      candidates.push({ ok: false, label: pos, reason: '条目不是对象' })
      return
    }
    const e = raw as Record<string, unknown>

    if (typeof e.type !== 'string') {
      candidates.push({ ok: false, label: pos, reason: '缺少 type 字段' })
      return
    }
    if (e.type !== 'totp') {
      const why =
        e.type === 'hotp'
          ? '不支持 HOTP（计数器型），本应用是纯 TOTP 出码器'
          : e.type === 'steam'
            ? '不支持 Steam 类型'
            : e.type === 'motp' || e.type === 'yandex'
              ? `不支持 ${e.type} 类型`
              : '未知条目类型'
      candidates.push({ ok: false, label: pos, reason: why })
      return
    }

    if (typeof e.name !== 'string') {
      candidates.push({ ok: false, label: pos, reason: '缺少 name（账号名）' })
      return
    }
    if (typeof e.issuer !== 'string') {
      candidates.push({ ok: false, label: pos, reason: '缺少 issuer（服务方）' })
      return
    }
    const label = displayLabel(e.issuer, e.name)

    if (typeof e.uuid !== 'string' || e.uuid === '') {
      missingUuid += 1
      inject.newUuid()
    }

    if (e.favorite === true) favorites += 1
    if (Array.isArray(e.groups) || typeof e.group === 'string') withGroups += 1
    if (e.icon !== null && e.icon !== undefined) withIcons += 1

    if (typeof e.info !== 'object' || e.info === null || Array.isArray(e.info)) {
      candidates.push({ ok: false, label, reason: '缺少 info 对象' })
      return
    }
    const info = e.info as Record<string, unknown>

    const secretRaw = typeof info.secret === 'string' ? info.secret : ''
    if (secretRaw === '') {
      candidates.push({ ok: false, label, reason: 'info.secret 缺失' })
      return
    }
    const secret = normalizeBase32(secretRaw)
    const decoded = decodeTotpSecret(secret)
    if (!decoded.ok) {
      candidates.push({ ok: false, label, reason: `密钥无效：${decoded.error}` })
      return
    }
    if (decoded.bytes.length < 20) shortSeeds += 1

    const period = info.period
    if (typeof period !== 'number' || !Number.isFinite(period)) {
      candidates.push({ ok: false, label, reason: 'totp 缺少 info.period' })
      return
    }
    if (!Number.isInteger(period) || period <= 0) {
      candidates.push({ ok: false, label, reason: 'info.period 不是正整数秒' })
      return
    }

    const algoRaw = typeof info.algo === 'string' ? info.algo : undefined
    if (algoRaw === undefined) {
      candidates.push({ ok: false, label, reason: 'totp 缺少 info.algo' })
      return
    }
    if (algoRaw.toUpperCase() === 'MD5') {
      candidates.push({
        ok: false,
        label,
        reason: '算法不受支持：MD5（Aegis 支持，官方导入会静默改判 SHA1；本应用显式拒绝，不静默改参数）',
      })
      return
    }
    let algo: HotpAlgo
    try {
      algo = normalizeAlgo(algoRaw)
    } catch {
      candidates.push({ ok: false, label, reason: '算法不受支持（仅 SHA1/SHA256/SHA512）' })
      return
    }

    const digits = info.digits
    if (typeof digits !== 'number' || !Number.isFinite(digits)) {
      candidates.push({ ok: false, label, reason: 'totp 缺少 info.digits' })
      return
    }
    if (!Number.isInteger(digits) || digits < IMPORT_MIN_DIGITS || digits > IMPORT_MAX_DIGITS) {
      candidates.push({ ok: false, label, reason: `位数 ${digits} 不在支持范围（${IMPORT_MIN_DIGITS}/${IMPORT_MAX_DIGITS - 1}/${IMPORT_MAX_DIGITS}）` })
      return
    }

    const draft: EntryDraft = {
      issuer: e.issuer.trim(),
      accountName: e.name.trim(),
      secretBase32: secret,
      algo,
      digits,
      period,
    }
    const note = typeof e.note === 'string' ? e.note.trim() : ''
    if (note !== '') draft.note = note
    candidates.push({ ok: true, label, draft })
  })

  if (favorites > 0) notes.push(`有 ${favorites} 条的置顶标记（favorite）不迁移：导入条目一律默认不置顶`)
  if (withGroups > 0) notes.push(`有 ${withGroups} 条带群组/分组信息，不迁移（本应用不支持群组；旧版单数 group 字段同此，VaultEntry.java:102-104）`)
  if (withIcons > 0) notes.push(`有 ${withIcons} 条带图标，不迁移`)
  if (missingUuid > 0) notes.push(`有 ${missingUuid} 条缺少 uuid，已按官方行为补占位（VaultEntry.java:80-84）；条目 id 以导入时新生成的为准`)
  if (shortSeeds > 0) notes.push(`有 ${shortSeeds} 条的种子短于 RFC 4231 推荐的 160 位（在 80 位受理下限之上，照常导入）`)

  return { candidates, notes }
}

export interface AegisExcluded {
  label: string
  reason: string
}

export type AegisDbBuild =
  | { ok: true; dbJson: unknown; excluded: ReadonlyArray<AegisExcluded> }
  | { ok: false; error: string }

export function buildAegisDbJson(
  entries: readonly TotpEntry[],
  inject: { newUuid: () => string },
): AegisDbBuild {
  const out: Record<string, unknown>[] = []
  const excluded: AegisExcluded[] = []

  for (const entry of entries) {
    if (entry.epoch !== 0) {
      excluded.push({
        label: displayLabel(entry.issuer, entry.accountName),
        reason: `epoch（T0）= ${entry.epoch} 秒：Aegis 格式没有 T0/epoch 字段，导出会令对端从 Unix 纪元起算而错码`,
      })
      continue
    }
    const json: Record<string, unknown> = {
      type: 'totp',
      uuid: UUID_V4_RE.test(entry.id) ? entry.id : inject.newUuid(),
      name: entry.accountName,
      issuer: entry.issuer,
      icon: null,
      info: {
        secret: entry.secretBase32,
        algo: entry.algo,
        digits: entry.digits,
        period: entry.period,
      },
    }
    if (entry.note !== '') json.note = entry.note
    if (entry.pinned) json.favorite = true
    out.push(json)
  }

  return { ok: true, dbJson: { version: AEGIS_DB_VERSION, entries: out }, excluded }
}

export function buildAegisPlainFile(dbJson: unknown): string {
  return JSON.stringify(
    {
      version: AEGIS_VAULT_VERSION,
      header: { slots: null, params: null },
      db: dbJson,
    },
    null,
    4,
  )
}
