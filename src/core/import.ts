/**
 * 导入计划内核 —— 查重键、逐条预览（planImport）与迁移原始条目 → 导入候选（migrationCandidates）。
 *
 * 按 HANDOFF 的既定欠账从 src/app.ts 移入 core：两个导入来源（Aegis 备份 / Google 迁移链接）
 * 各自的解析器（aegis.parseAegisEntries / migration.decodeMigration*）产出同一种 ImportCandidate，
 * 这里的 planImport 把候选与现有库并排成一张逐条预览清单 —— UI 只消费清单，不再各自实现查重。
 *
 * 关键规则（缺一不可，改动前先想清楚下游）：
 * - 查重键 = normalizeBase32(secret) + issuer/accountName trim+lowercase。种子的空格/连字符/
 *   大小写差异不影响同一枚密钥的判定（库内存 Base32 原文，粘贴路径常有格式噪音）。
 * - 「issuer 在场且 name 以 `Issuer:` 开头则剥前缀」：GA 导出会同时写字段 2（name 惯例带
 *   `Issuer:account` 前缀）与字段 3（issuer），不剥会导致同一枚密钥查重键不一致 —— GA 导出
 *   再回灌会把同一条目误判成新条目（HANDOFF §下一步 1③）。前缀不等于 issuer 的名字是自由
 *   标签，原样保留。
 * - 疑似重复**只标记不决策**：duplicateOf 交给 UI 决定「默认不勾」；core 不替代用户判断。
 * - 恢复码提醒（v1.1 第 4 项）：命中 RECOVERY_HINT_ISSUERS（src/core/recoveryhint.ts）的候选
 *   预写 `recoveryHintAckedAt = now` —— 预览即送达，并入后录入表单不再重复轰炸；
 *   拒收候选没有条目，无 ack 可写。
 *
 * 本文件不 import 任何平台 API；时钟经参数注入（`now`，缺省 Date.now()，与 schema.makeEntry
 * 的注入约定一致），条目 id 由 schema.newEntryId 生成（makeEntry 内部，与录入路径同源）。
 */

import { encodeBase32, normalizeBase32, TOTP_SECRET_MIN_BYTES } from './base32.js'
import { makeEntry, type EntryDraft, type TotpEntry } from './schema.js'
import { needsRecoveryHint } from './recoveryhint.js'
import { DEFAULT_EPOCH, DEFAULT_PERIOD } from './totp.js'
import type { HotpAlgo } from './hotp.js'
import type { ImportCandidate } from './aegis.js'
import type { MigrationRawEntry } from './migration.js'

/** planImport 产出的一行预览：entry = null 表示该候选被拒收（reason 必给理由）。 */
export interface ImportRow {
  label: string
  entry: TotpEntry | null
  reason: string | null
  duplicateOf: string | null
}

/**
 * 查重键：normalizeBase32(secret) | issuer(trim+lowercase) | accountName(trim+lowercase)。
 * 大小写与空白/连字符/尾随填充差异不影响判定（normalizeBase32 的口径，见 base32.ts）。
 */
export function dedupeKey(secretBase32: string, issuer: string, accountName: string): string {
  return `${normalizeBase32(secretBase32)}|${issuer.trim().toLowerCase()}|${accountName.trim().toLowerCase()}`
}

/** 条目展示名：`issuer (accountName)`，缺一退一，双空退「(未命名)」。 */
export function entryLabel(e: { issuer: string; accountName: string }): string {
  if (e.issuer !== '' && e.accountName !== '') return `${e.issuer} (${e.accountName})`
  if (e.issuer !== '') return e.issuer
  if (e.accountName !== '') return e.accountName
  return '(未命名)'
}

/**
 * 逐条预览：候选 × 现有库 → 预览行。
 * - ok:false 候选 → entry:null + reason（逐条点名拒绝，理由必带）。
 * - ok:true 候选 → 先落成条目（时间戳用注入的 `now`）再查重：命中现有库或本批前文 →
 *   duplicateOf = 对方展示名（UI 据此默认不勾）；否则 duplicateOf = null，并把键记入已知表，
 *   让同批再出现的同键条目指向它而不是重复入表。
 * - 现有库同键多条时，键 → 标签的映射以后一条为准（Map.set 覆盖）——保持与原实现一致。
 * - 恢复码提醒：命中 RECOVERY_HINT_ISSUERS 的候选预写 recoveryHintAckedAt = now（预览即送达）。
 */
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
    // 恢复码提醒送达：判定走 needsRecoveryHint（trim+lowercase 子串口径），预写 ack 后
    // 由 makeEntry 落到条目上；未命中候选的 draft 原样透传（ack 保持缺省 null）。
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

/**
 * 迁移原始条目 → 逐条点名的导入候选。
 * - issuer 缺失：按 name 的「Issuer:account」前缀推断并告警（方案口径）。
 * - issuer 在场且 name 恰好以「Issuer:」开头：剥掉与 issuer 重复的前缀 —— GA 导出会同时写
 *   字段 2（name 惯例带前缀）与字段 3（issuer），不剥会导致同一枚密钥查重键不一致；
 *   前缀不等于 issuer 的名字是自由标签，原样保留。
 */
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
    } else if (issuer !== '' && account.startsWith(`${issuer}:`)) {
      account = account.slice(issuer.length + 1).trim()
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
    // 短种子在候选层就点名拒收（与 Aegis 候选层的 decodeTotpSecret 同一口径）：
    // 不查的话短候选会被算成「可导入」，用户点「并入」时才在写库前被 validatePayload 整批拒绝。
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
