/**
 * 导入计划内核测试（src/core/import.ts：dedupeKey / entryLabel / planImport / migrationCandidates）。
 *
 * 铁律②口径说明：本文件只使用**公开文档常量**与**自造合成数据**，不含任何真实凭据。
 *  - 种子：RFC 6238 附录 B 表 1 的公开演示常量（Base32 `GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ`，
 *    即 "12345678901234567890"，tests/schema.test.ts 同款）；迁移路径的原始字节用同一常量的
 *    ASCII 字节构造（TextEncoder），并用 encodeBase32 对拍证明它确是上述公开常量。
 *  - issuer / 账号名一律自造字符串。
 *
 * 覆盖：查重键归一化口径（normalizeBase32 + trim+lowercase）、迁移前缀剥离规则（含 HANDOFF
 * 点名的「GA 导出 → 回灌不误判为新条目」场景）、planImport 关键分支（拒收逐条给理由、
 * 疑似重复标记 duplicateOf —— UI 据此默认不勾，src/app.ts:2024，勾选框本身留在 UI 层）、
 * 恢复码提醒预写 ack（命中 RECOVERY_HINT_ISSUERS 的候选 recoveryHintAckedAt = 注入的 now）。
 */
import { describe, expect, it } from 'vitest'

import type { ImportCandidate } from '../src/core/aegis.js'
import { encodeBase32 } from '../src/core/base32.js'
import { dedupeKey, entryLabel, migrationCandidates, planImport } from '../src/core/import.js'
import type { MigrationRawEntry } from '../src/core/migration.js'
import type { TotpEntry } from '../src/core/schema.js'

/** RFC 6238 附录 B 表 1 公开演示常量（"12345678901234567890" 的 Base32）。 */
const RFC_6238_B32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
/** 同一常量的原始字节（ASCII），供迁移路径的 raw.secret 使用。 */
const RFC_6238_BYTES = new TextEncoder().encode('12345678901234567890')
/** 自造合成种子（第二把，用于区分不同密钥的断言）。 */
const ALT_B32 = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'

// —— 测试侧小工厂（只构造测试数据，不参与被测逻辑）——————————————————————

const okCandidate = (over: {
  label?: string
  issuer?: string
  accountName?: string
  secretBase32?: string
}): ImportCandidate => {
  const issuer = over.issuer ?? ''
  const accountName = over.accountName ?? ''
  return {
    ok: true,
    label: over.label ?? entryLabel({ issuer, accountName }),
    draft: {
      issuer,
      accountName,
      secretBase32: over.secretBase32 ?? RFC_6238_B32,
      algo: 'SHA1',
      digits: 6,
      period: 30,
      epoch: 0,
    },
  }
}

const badCandidate = (label: string, reason: string): ImportCandidate => ({ ok: false, label, reason })

/** 把候选收窄成 ok:true（断言失败时报得清楚，而不是靠 as 静默吞掉）。 */
const expectOk = (c: ImportCandidate | undefined): Extract<ImportCandidate, { ok: true }> => {
  expect(c).toBeDefined()
  expect(c?.ok).toBe(true)
  return c as Extract<ImportCandidate, { ok: true }>
}

/** 与 tests/schema.test.ts 同形的条目工厂（默认用 RFC 公开常量）。 */
const entry = (over: Partial<TotpEntry> = {}): TotpEntry => ({
  id: 'a1',
  kind: 'totp',
  issuer: 'GitHub',
  accountName: 'EDboy-616',
  secretBase32: RFC_6238_B32,
  algo: 'SHA1',
  digits: 6,
  period: 30,
  epoch: 0,
  note: '',
  pinned: false,
  createdAt: 100,
  updatedAt: 100,
  lastUsedAt: null,
  recoveryHintAckedAt: null,
  ...over,
})

const raw = (over: Partial<MigrationRawEntry> = {}): MigrationRawEntry => ({
  name: 'GitHub:EDboy-616',
  issuer: 'GitHub',
  secret: RFC_6238_BYTES,
  algo: 'SHA1',
  digits: 6,
  type: 'TOTP',
  counter: null,
  ...over,
})

// ————————————————————————————————————————————————————————————————————————

describe('测试数据自证（种子出处纪律）', () => {
  it('自造字节确为 RFC 6238 公开常量：encodeBase32 与文档 Base32 一致', () => {
    expect(encodeBase32(RFC_6238_BYTES)).toBe(RFC_6238_B32)
  })
})

describe('dedupeKey —— 查重键归一化口径', () => {
  it('同一枚密钥的不同书写形态（大小写/空格/连字符/尾随填充）同键', () => {
    expect(dedupeKey('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 'GitHub', 'EDboy-616')).toBe(
      dedupeKey('gezd gnbvgy3tqojq-gezdgnbvgy3tqojq==', 'GitHub', 'EDboy-616'),
    )
  })

  it('issuer 与 accountName 均做 trim + lowercase 归一', () => {
    expect(dedupeKey(RFC_6238_B32, '  GitHub ', '  EDboy-616 ')).toBe(dedupeKey(RFC_6238_B32, 'github', 'edboy-616'))
  })

  it('键的三段彼此独立：密钥或账号任一不同则键不同', () => {
    const base = dedupeKey(RFC_6238_B32, 'GitHub', 'EDboy-616')
    expect(dedupeKey(ALT_B32, 'GitHub', 'EDboy-616')).not.toBe(base)
    expect(dedupeKey(RFC_6238_B32, 'GitLab', 'EDboy-616')).not.toBe(base)
    expect(dedupeKey(RFC_6238_B32, 'GitHub', 'other-account')).not.toBe(base)
  })
})

describe('entryLabel —— 展示名四分支', () => {
  it('双全：issuer (accountName)；单 issuer；单 account；双空退「(未命名)」', () => {
    expect(entryLabel({ issuer: 'GitHub', accountName: 'EDboy-616' })).toBe('GitHub (EDboy-616)')
    expect(entryLabel({ issuer: 'GitHub', accountName: '' })).toBe('GitHub')
    expect(entryLabel({ issuer: '', accountName: 'EDboy-616' })).toBe('EDboy-616')
    expect(entryLabel({ issuer: '', accountName: '' })).toBe('(未命名)')
  })
})

describe('migrationCandidates —— 前缀剥离与逐条点名', () => {
  it('issuer 在场且 name 以「Issuer:」开头：剥前缀（HANDOFF 点名规则）', () => {
    const built = migrationCandidates([raw({ issuer: 'GitHub', name: 'GitHub:EDboy-616' })])
    expect(built.candidates).toHaveLength(1)
    const c = expectOk(built.candidates[0])
    expect(c.draft.issuer).toBe('GitHub')
    expect(c.draft.accountName).toBe('EDboy-616')
    expect(c.label).toBe('GitHub (EDboy-616)')
    expect(built.notes.some((n) => n.includes('已剥掉与 issuer 重复的部分'))).toBe(true)
  })

  it('issuer 在场、name 全等于 issuer（无账号名的条目）：不把 issuer 副本留作账号名', () => {
    const built = migrationCandidates([raw({ issuer: 'GitHub', name: 'GitHub' })])
    const c = expectOk(built.candidates[0])
    expect(c.draft.issuer).toBe('GitHub')
    expect(c.draft.accountName).toBe('')
    expect(c.label).toBe('GitHub')
    expect(built.notes.some((n) => n.includes('已剥掉与 issuer 重复的部分'))).toBe(true)
  })

  it('前缀不等于 issuer：是自由标签，原样保留、不剥不推断', () => {
    const built = migrationCandidates([raw({ issuer: 'GitHub', name: 'Backup:EDboy-616' })])
    const c = expectOk(built.candidates[0])
    expect(c.draft.issuer).toBe('GitHub')
    expect(c.draft.accountName).toBe('Backup:EDboy-616')
    expect(built.notes.some((n) => n.includes('已剥掉'))).toBe(false)
    expect(built.notes.some((n) => n.includes('已按账号标签的「Issuer:account」前缀推断'))).toBe(false)
  })

  it('issuer 缺失且 name 含冒号：按「Issuer:account」前缀推断并记 notes', () => {
    const built = migrationCandidates([raw({ issuer: '', name: 'GitLab:deploy-key' })])
    const c = expectOk(built.candidates[0])
    expect(c.draft.issuer).toBe('GitLab')
    expect(c.draft.accountName).toBe('deploy-key')
    expect(built.notes.some((n) => n.includes('有 1 条 issuer 缺省，已按账号标签的「Issuer:account」前缀推断'))).toBe(true)
  })

  it('issuer 缺失且 name 无冒号：整段当账号名，issuer 为空', () => {
    const built = migrationCandidates([raw({ issuer: '', name: 'bare-account' })])
    const c = expectOk(built.candidates[0])
    expect(c.draft.issuer).toBe('')
    expect(c.draft.accountName).toBe('bare-account')
  })

  it('GA 导出 → 回灌不再误判为新条目：剥前缀后与库内同键（HANDOFF §下一步 1③ 场景）', () => {
    // GA 导出的 wire 形态：字段 2 name 带「Issuer:account」前缀、字段 3 issuer 在场
    const built = migrationCandidates([raw({ issuer: 'GitHub', name: 'GitHub:EDboy-616' })])
    const rows = planImport(built.candidates, [entry()], 1234567890123)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.duplicateOf).toBe('GitHub (EDboy-616)')
    expect(rows[0]?.entry).not.toBeNull()
  })

  it('拒收分支逐条给理由：type 缺失 / HOTP / MD5 / 位数越界 / 空密钥', () => {
    const built = migrationCandidates([
      raw({ type: null }),
      raw({ type: 'HOTP' }),
      raw({ algo: 'MD5' }),
      raw({ digits: 9 }),
      raw({ digits: 5 }),
      raw({ secret: new Uint8Array(0) }),
    ])
    const reasons = built.candidates.map((c) => (c.ok ? '' : c.reason))
    expect(reasons).toEqual([
      '条目类型缺失（payload 未写合法的 OtpType）',
      '不支持 HOTP（计数器型），本应用是纯 TOTP 出码器',
      '算法不受支持：MD5',
      '位数 9 不在支持范围（6/7/8）',
      '位数 5 不在支持范围（6/7/8）',
      '密钥为空字节，无法受理',
    ])
    for (const c of built.candidates) expect(c.ok).toBe(false)
  })

  it('短种子（<80 位）在候选层就点名拒收，不再算「可导入」等写库时被 validatePayload 整批拒绝', () => {
    // RFC 4648 §10 演示串 "12345" 的 ASCII 字节（5 字节 / 40 位，故意截短到受理下限之下）
    const built = migrationCandidates([raw({ secret: new TextEncoder().encode('12345') })])
    const c = built.candidates[0]
    expect(c?.ok).toBe(false)
    if (c === undefined || c.ok) return
    expect(c.reason).toBe('密钥太短：解码后仅 5 字节（至少需要 10 字节 / 80 位）')
    // planImport 面上同样逐条点名（entry = null + reason），不计入「可导入」
    const rows = planImport(built.candidates, [], 1234567890123)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.entry).toBeNull()
    expect(rows[0]?.reason).toBe(c.reason)
  })

  it('notes 恒含「迁移格式不含备注与置顶」；双全 label 形态正确', () => {
    const built = migrationCandidates([raw()])
    expect(built.notes.at(-1)).toBe('迁移格式不含备注与置顶信息：导入条目备注为空、不置顶')
    const c = expectOk(built.candidates[0])
    expect(c.label).toBe('GitHub (EDboy-616)')
  })
})

describe('planImport —— 逐条预览关键分支', () => {
  it('拒收候选逐条点名给理由，不影响可导入行的排布', () => {
    const rows = planImport(
      [badCandidate('第 3 条', '不支持 HOTP（计数器型），本应用是纯 TOTP 出码器'), okCandidate({ issuer: 'GitHub', accountName: 'EDboy-616' })],
      [],
      1234567890123,
    )
    expect(rows).toHaveLength(2)
    expect(rows[0]).toEqual({ label: '第 3 条', entry: null, reason: '不支持 HOTP（计数器型），本应用是纯 TOTP 出码器', duplicateOf: null })
    expect(rows[1]?.entry).not.toBeNull()
    expect(rows[1]?.reason).toBeNull()
    expect(rows[1]?.duplicateOf).toBeNull()
    expect(rows[1]?.label).toBe('GitHub (EDboy-616)')
  })

  it('新条目 duplicateOf 为空；时钟经参数注入（createdAt/updatedAt = now）', () => {
    const rows = planImport([okCandidate({ issuer: 'GitLab', accountName: 'deploy-key' })], [], 1234567890123)
    expect(rows[0]?.duplicateOf).toBeNull()
    expect(rows[0]?.entry?.createdAt).toBe(1234567890123)
    expect(rows[0]?.entry?.updatedAt).toBe(1234567890123)
  })

  it('与现有库疑似重复：duplicateOf = 库内展示名（UI 据此默认不勾，src/app.ts:2024）', () => {
    const rows = planImport([okCandidate({ issuer: 'GitHub', accountName: 'EDboy-616' })], [entry()], 1000)
    expect(rows[0]?.entry).not.toBeNull()
    expect(rows[0]?.duplicateOf).toBe('GitHub (EDboy-616)')
  })

  it('书写形态噪音不逃过查重：小写/空格/连字符的候选仍与库内同键', () => {
    const rows = planImport(
      [okCandidate({ issuer: ' GitHub ', accountName: ' edboy-616 ', secretBase32: 'gezd gnbvgy3tqojq-gezdgnbvgy3tqojq' })],
      [entry()],
      1000,
    )
    expect(rows[0]?.duplicateOf).toBe('GitHub (EDboy-616)')
  })

  it('同批内重复：第二条指向第一条的展示名，且不重复入已知表', () => {
    const rows = planImport(
      [
        okCandidate({ issuer: 'GitHub', accountName: 'EDboy-616' }),
        okCandidate({ issuer: 'GitHub', accountName: 'EDboy-616', secretBase32: RFC_6238_B32 }),
      ],
      [],
      1000,
    )
    expect(rows[0]?.duplicateOf).toBeNull()
    expect(rows[1]?.duplicateOf).toBe('GitHub (EDboy-616)')
  })

  it('库内同键多条：键 → 标签映射以后一条为准（Map.set 覆盖语义，原实现如此）', () => {
    // 库内两条键相同（查重键对 issuer/accountName 做了 trim+lowercase）、但标签因原始空白而不同，
    // 借此让「后一条覆盖前一条」可观察 —— 钉住搬移时保留的原实现语义。
    const rows = planImport(
      [okCandidate({ issuer: 'GitHub', accountName: 'EDboy-616' })],
      [entry({ id: 'a1', issuer: '  GitHub  ' }), entry({ id: 'a2', issuer: 'GitHub' })],
      1000,
    )
    expect(rows[0]?.duplicateOf).toBe('GitHub (EDboy-616)')
  })

  it('空库 + 全拒收：rows 全为拒收行，理由原样透传', () => {
    const rows = planImport([badCandidate('第 1 条', '算法不受支持：MD5')], [], 1000)
    expect(rows).toEqual([{ label: '第 1 条', entry: null, reason: '算法不受支持：MD5', duplicateOf: null }])
  })
})

describe('planImport —— 恢复码提醒预写 ack（v1.1 第 4 项，同一目标不轰炸）', () => {
  it('命中 issuer 的候选 entry.recoveryHintAckedAt = 注入的 now（预览即送达，并入后不再轰炸）', () => {
    const now = 1234567890123
    const rows = planImport([okCandidate({ issuer: 'GitHub', accountName: 'EDboy-616' })], [], now)
    expect(rows[0]?.entry).not.toBeNull()
    expect(rows[0]?.entry?.recoveryHintAckedAt).toBe(now)
  })

  it('大小写/空白变体同样预写（判定走 needsRecoveryHint 同一口径）', () => {
    const rows = planImport([okCandidate({ issuer: ' github.com ', accountName: 'z' })], [], 1000)
    expect(rows[0]?.entry?.recoveryHintAckedAt).toBe(1000)
  })

  it('未命中候选（未知名 / 空 issuer）recoveryHintAckedAt = null', () => {
    const rows = planImport(
      [okCandidate({ issuer: 'IOCHECK', accountName: 'x' }), okCandidate({ issuer: '', accountName: 'y' })],
      [],
      1234567890123,
    )
    expect(rows[0]?.entry?.recoveryHintAckedAt).toBeNull()
    expect(rows[1]?.entry?.recoveryHintAckedAt).toBeNull()
  })

  it('拒收候选没有条目，无 ack 可写；命中行的其余 ImportRow 语义（duplicateOf）不变', () => {
    const rows = planImport(
      [badCandidate('第 1 条', '算法不受支持：MD5'), okCandidate({ issuer: 'GitHub', accountName: 'EDboy-616' })],
      [entry()],
      1000,
    )
    expect(rows[0]?.entry).toBeNull()
    expect(rows[1]?.entry?.recoveryHintAckedAt).toBe(1000)
    // 库内 GitHub (EDboy-616) 同键：命中行照旧标记疑似重复 —— ack 预写不改变查重语义
    expect(rows[1]?.duplicateOf).toBe('GitHub (EDboy-616)')
  })
})
