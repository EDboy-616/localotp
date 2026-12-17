import { encodeBase32, normalizeBase32, TOTP_SECRET_MIN_BYTES } from './base32.js'
import { makeEntry, type EntryDraft, type TotpEntry } from './schema.js'
import { needsRecoveryHint } from './recoveryhint.js'
import { DEFAULT_EPOCH, DEFAULT_PERIOD } from './totp.js'
import type { HotpAlgo } from './hotp.js'
import type { ImportCandidate } from './aegis.js'
import type { MigrationRawEntry } from './migration.js'

export interface ImportRow {
  label: string
  entry: TotpEntry | null
  reason: string | null
  duplicateOf: string | null
}

export function dedupeKey(secretBase32: string, issuer: string, accountName: string): string {
  return `${normalizeBase32(secretBase32)}|${issuer.trim().toLowerCase()}|${accountName.trim().toLowerCase()}`
}

export function entryLabel(e: { issuer: string; accountName: string }): string {
  if (e.issuer !== '' && e.accountName !== '') return `${e.issuer} (${e.accountName})`
  if (e.issuer !== '') return e.issuer
  if (e.accountName !== '') return e.accountName
  return '(未命名)'
}

export function planImport(
  candidates: readonly ImportCandidate[],
  existing: readonly TotpEntry[],
  now: number = Date.now(),
): ImportRow[] {
  const known = new Map<string, string>()
  for (const e of existing) known.set(dedupeKey(e.secretBase32, e.issuer, e.accountName), entryLabel(e))
  const rows: ImportRow[] = []
  for (const c of candidates) {
    if (!c.ok) {
      rows.push({ label: c.label, entry: null, reason: c.reason, duplicateOf: null })
      continue
    }

    const entry = makeEntry(needsRecoveryHint(c.draft.issuer ?? '') ? { ...c.draft, recoveryHintAckedAt: now } : c.draft, now)
    const key = dedupeKey(entry.secretBase32, entry.issuer, entry.accountName)
    const dup = known.get(key)
    if (dup !== undefined) rows.push({ label: c.label, entry, reason: null, duplicateOf: dup })
    else {
      rows.push({ label: c.label, entry, reason: null, duplicateOf: null })
      known.set(key, c.label)
    }
  }
  return rows
}

export function migrationCandidates(raws: readonly MigrationRawEntry[]): { candidates: ImportCandidate[]; notes: string[] } {
  const candidates: ImportCandidate[] = []
  const notes: string[] = []
  let inferred = 0
  let prefixStripped = 0
  raws.forEach((raw, i) => {
    const pos = `第 ${i + 1} 条`
    let issuer = raw.issuer.trim()
    let account = raw.name.trim()
    if (issuer === '' && account.includes(':')) {
      const at = account.indexOf(':')
      issuer = account.slice(0, at).trim()
      account = account.slice(at + 1).trim()
    } else if (issuer !== '' && (account === issuer || account.startsWith(`${issuer}:`))) {

      account = account === issuer ? '' : account.slice(issuer.length + 1).trim()
      prefixStripped += 1
    }
    const label =
      issuer !== '' && account !== '' ? `${issuer} (${account})` : issuer !== '' ? issuer : account !== '' ? account : pos
    if (raw.type === null) {
      candidates.push({ ok: false, label, reason: '条目类型缺失（payload 未写合法的 OtpType）' })
      return
    }
    if (raw.type === 'HOTP') {
      candidates.push({ ok: false, label, reason: '不支持 HOTP（计数器型），本应用是纯 TOTP 出码器' })
      return
    }
    if (raw.algo === 'MD5') {
      candidates.push({ ok: false, label, reason: '算法不受支持：MD5' })
      return
    }
    if (!Number.isInteger(raw.digits) || raw.digits < 6 || raw.digits > 8) {
      candidates.push({ ok: false, label, reason: `位数 ${raw.digits} 不在支持范围（6/7/8）` })
      return
    }
    if (raw.secret.length === 0) {
      candidates.push({ ok: false, label, reason: '密钥为空字节，无法受理' })
      return
    }

    if (raw.secret.length < TOTP_SECRET_MIN_BYTES) {
      candidates.push({
        ok: false,
        label,
        reason: `密钥太短：解码后仅 ${raw.secret.length} 字节（至少需要 ${TOTP_SECRET_MIN_BYTES} 字节 / 80 位）`,
      })
      return
    }
    if (raw.issuer.trim() === '' && issuer !== '') inferred += 1
    candidates.push({
      ok: true,
      label,
      draft: {
        issuer,
        accountName: account,
        secretBase32: encodeBase32(raw.secret),
        algo: raw.algo as HotpAlgo,
        digits: raw.digits,
        period: DEFAULT_PERIOD,
        epoch: DEFAULT_EPOCH,
      } satisfies EntryDraft,
    })
  })
  if (inferred > 0) notes.push(`有 ${inferred} 条 issuer 缺省，已按账号标签的「Issuer:account」前缀推断`)
  if (prefixStripped > 0) notes.push(`有 ${prefixStripped} 条的账号标签带「Issuer:account」前缀，已剥掉与 issuer 重复的部分`)
  notes.push('迁移格式不含备注与置顶信息：导入条目备注为空、不置顶')
  return { candidates, notes }
}
