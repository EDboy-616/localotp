/**
 * Aegis 内核测试（src/core/aegis.ts）。
 *
 * 数据纪律（AGENTS 铁律②③）：
 * - 合成条目的种子一律用 RFC 6238 附录 B 表 1 公开常量 GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
 *   （= '12345678901234567890' 的 Base32，scripts/check-no-secret.mjs 白名单内的演示常量）；
 * - 口令一律用官方 docs/decrypt.py:7 公布的公开测试口令（公开测试数据，非真实凭据）；
 * - tests/fixtures/aegis_plain.public.json 是 Aegis 官方仓库的公开测试样例原样入库（7 条假条目）；
 * - 日志/断言只报长度与对错，种子原文只以白名单常量出现。
 *
 * 加密层是 tests/aegis-node-port.mjs 的 node:crypto 独立注入实现（立场同 scripts/selftest.mjs：
 * 第二实现，与生产 Rust lotp-aegis 互为对拍）。
 */
import { describe, expect, it, vi } from 'vitest'

import {
  buildAegisDbJson,
  buildAegisPlainFile,
  classifyAegis,
  parseAegisEntries,
  type AegisVaultPort,
} from '../src/core/aegis.js'
import { createEmptyPayload, makeEntry, validatePayload, type TotpEntry } from '../src/core/schema.js'
import { createNodeAegisPort, nodeAegisScrypt, readAegisPlainFixtureText } from './aegis-node-port.mjs'

const RFC6238_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' // RFC 6238 附录 B 表 1（SHA1 组种子）
const OFFICIAL_TEST_PASSPHRASE = 'test' // Aegis docs/decrypt.py:7 公布的公开测试口令

const FIXTURE_TEXT = readAegisPlainFixtureText()
interface AegisPlainFixture {
  version: number
  header: { slots: null; params: null }
  db: { version: number; entries: Record<string, unknown>[] }
}
const FIXTURE = JSON.parse(FIXTURE_TEXT) as AegisPlainFixture

/** 合成一条 Aegis totp 条目（字段默认值 = 官方 fixture 首条形状，种子用 RFC 6238 常量）。 */
const aegisEntry = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'totp',
  uuid: '3ae6f1ad-2e65-4ed2-a953-1ec0dff2386d',
  name: 'Mason',
  issuer: 'Deno',
  icon: null,
  info: { secret: RFC6238_SECRET, algo: 'SHA1', digits: 6, period: 30 },
  ...over,
})

/** 解析合成 db（默认 version=1）；inject 的 newUuid 返回稳定假值，便于断言。 */
const runParse = (entries: unknown[], version = 1, newUuid: () => string = () => '00000000-0000-4000-8000-000000000000') =>
  parseAegisEntries(JSON.stringify({ version, entries }), { newUuid })

/** 从 Promise 取错误对象的 aegisKind（没有则 'no-error'）。 */
const kindOf = async (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'no-error',
    (err: unknown) => String((err as { aegisKind?: unknown } | null)?.aegisKind ?? 'no-kind'),
  )

const nodePort = (): AegisVaultPort => createNodeAegisPort()

// ————————————————————————————————————————————————————————————
// classifyAegis：容器分类 + 坏输入矩阵
// ————————————————————————————————————————————————————————————

describe('classifyAegis（容器分类）', () => {
  it('官方明文 fixture → plain v1', () => {
    expect(classifyAegis(FIXTURE_TEXT)).toEqual({ ok: true, kind: 'plain', version: 1 })
  })

  it('加密容器（node 注入实现产物）→ encrypted v1', async () => {
    const file = await nodePort().encryptVault('{}', OFFICIAL_TEST_PASSPHRASE)
    expect(classifyAegis(file)).toEqual({ ok: true, kind: 'encrypted', version: 1 })
  })

  it('坏输入矩阵：非 JSON 文本（本格式的「错 magic」等价物 —— v1 无二进制头，见 aegis.ts 文件头事实 1）', () => {
    const bad = [
      '',
      '   ',
      '\u0000\u0001\u0002\u0003binary-garbage',
      '<html><body>404</body></html>',
      '{"version": 1, "header": ', // 截断的 JSON
      'null',
      '[1, 2, 3]', // JSON 但顶层是数组
      '"just a string"',
    ]
    for (const text of bad) {
      const r = classifyAegis(text)
      expect(r.ok, `应拒绝：${JSON.stringify(text.slice(0, 12))}`).toBe(false)
      if (!r.ok) expect(r.error).not.toMatch(/GEZDGNBV/) // 错误文案不回拼原始输入
    }
  })

  it('version>1 / version 缺失 / version 非法 → 拒（官方 VaultFile.java:64-66 对 >1 硬拒）', () => {
    for (const version of [2, 3, '1', undefined, 0, -1]) {
      const r = classifyAegis(JSON.stringify({ version, header: { slots: null, params: null }, db: { version: 1, entries: [] } }))
      expect(r.ok, `version=${JSON.stringify(version)} 应被拒`).toBe(false)
    }
  })

  it('header 一 null 一非 null → 显式拒（VaultFile.java:144-147 要求同时 null/同时非 null）', () => {
    const a = classifyAegis(JSON.stringify({ version: 1, header: { slots: null, params: { nonce: 'ab', tag: 'cd' } }, db: {} }))
    const b = classifyAegis(JSON.stringify({ version: 1, header: { slots: [{ type: 1 }], params: null }, db: {} }))
    expect(a.ok).toBe(false)
    expect(b.ok).toBe(false)
  })

  it('明文分支 db 不是对象 / 加密分支 db 不是字符串 → 拒（VaultFile.java:69-73 的两分支形状）', () => {
    const plainWithDbString = classifyAegis(JSON.stringify({ version: 1, header: { slots: null, params: null }, db: 'AAAA' }))
    const encryptedWithDbObject = classifyAegis(JSON.stringify({ version: 1, header: { slots: [{ type: 1 }], params: { nonce: 'ab', tag: 'cd' } }, db: {} }))
    expect(plainWithDbString.ok).toBe(false)
    expect(encryptedWithDbObject.ok).toBe(false)
  })
})

// ————————————————————————————————————————————————————————————
// 官方明文 fixture 导入（公开测试数据）
// ————————————————————————————————————————————————————————————

describe('官方明文 fixture 导入（7 条假条目，公开数据）', () => {
  it('fixture 结构本身就是 header 双 null 的明文 v1、7 条 uuid 全在', () => {
    expect(FIXTURE.version).toBe(1)
    expect(FIXTURE.header).toEqual({ slots: null, params: null })
    expect(FIXTURE.db.entries).toHaveLength(7)
    expect(FIXTURE.db.entries.every((e) => typeof e.uuid === 'string' && e.uuid !== '')).toBe(true)
  })

  it('解析出 3 条可导入候选（totp 3）+ 4 条点名拒收（hotp 3 + steam 1）', () => {
    const newUuid = vi.fn(() => '00000000-0000-4000-8000-000000000000')
    const r = parseAegisEntries(JSON.stringify(FIXTURE.db), { newUuid })

    expect(r.candidates).toHaveLength(7)
    const ok = r.candidates.filter((c) => c.ok)
    const bad = r.candidates.filter((c) => !c.ok)
    expect(ok).toHaveLength(3)
    expect(bad).toHaveLength(4)
    expect(newUuid).not.toHaveBeenCalled() // fixture 的 uuid 全在

    // fixture 实测的 totp 三条：Deno/Mason SHA1 d6 p30、SPDX/James SHA256 d7 p20、Airbnb/Elijah SHA512 d8 p50。
    // d=7 与 p=20/50 都是 Aegis 自身可表达、本应用口径可收的值 —— 证明导入不把表达域错误收窄成 6/8 与 30。
    const draftByLabel = (label: string) => {
      const c = r.candidates.find((x) => x.ok && x.label === label)
      return c && c.ok ? c.draft : null
    }
    const deno = draftByLabel('Deno (Mason)')
    const spdx = draftByLabel('SPDX (James)')
    const airbnb = draftByLabel('Airbnb (Elijah)')
    expect(deno?.algo).toBe('SHA1')
    expect(deno?.digits).toBe(6)
    expect(deno?.period).toBe(30)
    expect(spdx?.algo).toBe('SHA256')
    expect(spdx?.digits).toBe(7)
    expect(spdx?.period).toBe(20)
    expect(airbnb?.algo).toBe('SHA512')
    expect(airbnb?.digits).toBe(8)
    expect(airbnb?.period).toBe(50)
    // secret 原样落 draft（Base32 无填充大写，schema.ts:21 同形态）
    const first = FIXTURE.db.entries[0] as { info: { secret: string } }
    expect(deno?.secretBase32).toBe(first.info.secret)

    // 拒收理由点名类型：hotp ×3 + steam ×1
    expect(bad.filter((c) => !c.ok && /HOTP/.test(c.reason))).toHaveLength(3)
    expect(bad.filter((c) => !c.ok && /Steam/.test(c.reason))).toHaveLength(1)
    expect(bad.every((c) => !c.ok && !/GEZDGNBV/.test(c.reason))).toBe(true) // 理由不含种子片段
  })

  it('note/favorite/groups 官方全缺 → 容缺不报错（notes 只剩种子长度提示）', () => {
    const r = parseAegisEntries(JSON.stringify(FIXTURE.db), { newUuid: () => 'x' })
    // fixture 的 3 条 totp secret 都.decodeBase32 后 <160 位（128 位）—— 按 decodeTotpSecret 口径给建议级提示
    expect(r.notes).toHaveLength(1)
    expect(r.notes[0]).toMatch(/160 位/)
    // 没有置顶/群组/图标/uuid 类记录（全缺字段不产生噪音）
    expect(r.notes.join('\n')).not.toMatch(/置顶|群组|图标|uuid/)
  })

  it('3 个候选 draft 走 makeEntry → validatePayload 全绿（候选可直接进导入流水线）', () => {
    const r = parseAegisEntries(JSON.stringify(FIXTURE.db), { newUuid: () => 'x' })
    const drafts = r.candidates.filter((c) => c.ok).map((c) => (c.ok ? c.draft : null))
    expect(drafts).toHaveLength(3)
    const payload = createEmptyPayload()
    payload.entries = drafts.map((d) => makeEntry(d as never))
    const checked = validatePayload(payload)
    expect(checked.ok).toBe(true)
    if (checked.ok) expect(checked.payload.entries).toHaveLength(3)
  })
})

// ————————————————————————————————————————————————————————————
// 合成变体导入：拒收矩阵 / 容缺与收录矩阵 / 文件级失败
// ————————————————————————————————————————————————————————————

describe('合成变体导入：逐条点名拒收矩阵', () => {
  const rejected: Array<[string, Record<string, unknown>, RegExp]> = [
    ['type 缺失', { type: undefined }, /缺少 type/],
    ['hotp', { type: 'hotp' }, /HOTP/],
    ['steam', { type: 'steam' }, /Steam/],
    ['motp', { type: 'motp' }, /motp/],
    ['yandex', { type: 'yandex' }, /yandex/],
    ['未知类型', { type: 'foo' }, /未知条目类型/],
    ['name 缺失', { name: undefined }, /缺少 name/],
    ['issuer 缺失', { issuer: undefined }, /缺少 issuer/],
    ['info 缺失', { info: undefined }, /缺少 info/],
    ['secret 缺失', { info: { algo: 'SHA1', digits: 6, period: 30 } }, /info\.secret 缺失/],
    ['secret 非法字符', { info: { secret: 'AB0CD', algo: 'SHA1', digits: 6, period: 30 } }, /密钥无效/],
    ['secret 太短（< 80 位受理下限）', { info: { secret: 'MFRGG', algo: 'SHA1', digits: 6, period: 30 } }, /密钥无效/],
    ['MD5（官方会静默改判 SHA1，本应用点名拒绝）', { info: { secret: RFC6238_SECRET, algo: 'MD5', digits: 6, period: 30 } }, /MD5/],
    ['algo 缺失', { info: { secret: RFC6238_SECRET, digits: 6, period: 30 } }, /缺少 info\.algo/],
    ['algo 未知', { info: { secret: RFC6238_SECRET, algo: 'FOO', digits: 6, period: 30 } }, /算法不受支持/],
    ['digits 缺失', { info: { secret: RFC6238_SECRET, algo: 'SHA1', period: 30 } }, /缺少 info\.digits/],
    ['digits=1', { info: { secret: RFC6238_SECRET, algo: 'SHA1', digits: 1, period: 30 } }, /位数 1 不在支持范围/],
    ['digits=5', { info: { secret: RFC6238_SECRET, algo: 'SHA1', digits: 5, period: 30 } }, /位数 5 不在支持范围/],
    ['digits=9', { info: { secret: RFC6238_SECRET, algo: 'SHA1', digits: 9, period: 30 } }, /位数 9 不在支持范围/],
    ['digits=10', { info: { secret: RFC6238_SECRET, algo: 'SHA1', digits: 10, period: 30 } }, /位数 10 不在支持范围/],
    ['digits 非整数', { info: { secret: RFC6238_SECRET, algo: 'SHA1', digits: 6.5, period: 30 } }, /位数 6\.5 不在支持范围/],
    ['period 缺失', { info: { secret: RFC6238_SECRET, algo: 'SHA1', digits: 6 } }, /缺少 info\.period/],
    ['period=0', { info: { secret: RFC6238_SECRET, algo: 'SHA1', digits: 6, period: 0 } }, /period 不是正整数秒/],
    ['period 负数', { info: { secret: RFC6238_SECRET, algo: 'SHA1', digits: 6, period: -30 } }, /period 不是正整数秒/],
    ['period 非整数', { info: { secret: RFC6238_SECRET, algo: 'SHA1', digits: 6, period: 20.5 } }, /period 不是正整数秒/],
  ]

  it.each(rejected)('%s → 点名拒收', (_name, over, reasonRe) => {
    const r = runParse([aegisEntry(over)])
    expect(r.candidates).toHaveLength(1)
    const c = r.candidates[0]
    expect(c && !c.ok).toBe(true)
    if (c && !c.ok) {
      expect(c.reason).toMatch(reasonRe)
      expect(c.reason).not.toMatch(/GEZDGNBV/) // 理由不含种子片段
      expect(c.reason).not.toContain('Mason') // 理由不含原始 name（只报字段与原因）
    }
  })
})

describe('合成变体导入：容缺与收录矩阵', () => {
  it('digits=7、period=60、SHA-1 横线形、小写 sha1 都收（Aegis 可表达域 ≥ 本应用口径）', () => {
    const r = runParse([
      aegisEntry({ issuer: 'A', info: { secret: RFC6238_SECRET, algo: 'SHA1', digits: 7, period: 60 } }),
      aegisEntry({ issuer: 'B', info: { secret: RFC6238_SECRET, algo: 'SHA-1', digits: 6, period: 30 } }),
      aegisEntry({ issuer: 'C', info: { secret: RFC6238_SECRET, algo: 'sha1', digits: 8, period: 45 } }),
    ])
    const ok = r.candidates.filter((c) => c.ok)
    expect(ok).toHaveLength(3)
    if (ok[0] && ok[0].ok) expect(ok[0].draft.digits).toBe(7)
    if (ok[1] && ok[1].ok) expect(ok[1].draft.algo).toBe('SHA1') // normalizeAlgo 归一
    if (ok[2] && ok[2].ok) expect(ok[2].draft.period).toBe(45)
  })

  it('issuer 空串收（键在即可；本应用 makeEntry 允许空 issuer）、note 进 draft', () => {
    const r = runParse([aegisEntry({ issuer: '', note: '  恢复用备用卡  ' })])
    const c = r.candidates[0]
    expect(c && c.ok).toBe(true)
    if (c && c.ok) {
      expect(c.label).toBe('Mason')
      expect(c.draft.note).toBe('恢复用备用卡')
    }
  })

  it('uuid 缺失 → inject.newUuid 被调用 + notes 记录（官方 VaultEntry.java:80-84 行为；id 由导入时新生成）', () => {
    const newUuid = vi.fn(() => '00000000-0000-4000-8000-000000000001')
    const r = runParse([aegisEntry({ uuid: undefined })], 1, newUuid)
    expect(newUuid).toHaveBeenCalledTimes(1)
    expect(r.notes.join('\n')).toMatch(/缺少 uuid/)
    expect(r.candidates[0] && r.candidates[0].ok).toBe(true)
  })

  it('favorite=true → 收录候选 + notes 点名「置顶不迁移」（EntryDraft 装不下 pinned，显式告知）', () => {
    const r = runParse([aegisEntry({ favorite: true }), aegisEntry({ issuer: 'B2', name: 'X2', favorite: true })])
    expect(r.candidates.filter((c) => c.ok)).toHaveLength(2)
    expect(r.notes.join('\n')).toMatch(/2 条的置顶标记/)
  })

  it('groups（数组）/旧版 group（单数字符串）→ 收录候选 + notes 点名不迁移', () => {
    const r = runParse([aegisEntry({ groups: ['g-uuid-1'] }), aegisEntry({ issuer: 'B3', name: 'X3', group: '工作' })])
    expect(r.candidates.filter((c) => c.ok)).toHaveLength(2)
    expect(r.notes.join('\n')).toMatch(/群组/)
  })

  it('icon 非 null → notes 点名不迁移；icon=null 不产生记录', () => {
    const r1 = runParse([aegisEntry({ icon: 'aGVsbG8=' })])
    expect(r1.notes.join('\n')).toMatch(/图标/)
    const r2 = runParse([aegisEntry({})])
    expect(r2.notes.join('\n')).not.toMatch(/图标/)
  })
})

describe('合成变体导入：文件级失败（candidates 空 + notes 报错）', () => {
  it('dbText 非 JSON → 致密失败', () => {
    const r = parseAegisEntries('not-json-at-all', { newUuid: () => 'x' })
    expect(r.candidates).toHaveLength(0)
    expect(r.notes[0]).toMatch(/无法导入/)
    expect(r.notes[0]).not.toContain('not-json') // 不回拼原始输入
  })

  it('db.version 缺失 / >3 → 拒（Vault.java:60-63 只挡 >3；1/2/3 全收）', () => {
    const bad = parseAegisEntries(JSON.stringify({ entries: [aegisEntry()] }), { newUuid: () => 'x' })
    expect(bad.candidates).toHaveLength(0)
    expect(bad.notes[0]).toMatch(/db\.version 缺失/)

    const v4 = parseAegisEntries(JSON.stringify({ version: 4, entries: [aegisEntry()] }), { newUuid: () => 'x' })
    expect(v4.candidates).toHaveLength(0)
    expect(v4.notes[0]).toMatch(/超出支持范围/)
  })

  it('db.version 1/2/3 都收', () => {
    for (const version of [1, 2, 3]) {
      const r = runParse([aegisEntry()], version)
      expect(r.candidates.filter((c) => c.ok)).toHaveLength(1)
    }
  })

  it('entries 缺失 / 空数组 → 报错（0 条目没有导入意义）', () => {
    const missing = parseAegisEntries(JSON.stringify({ version: 1 }), { newUuid: () => 'x' })
    expect(missing.candidates).toHaveLength(0)
    expect(missing.notes[0]).toMatch(/db\.entries 缺失/)

    const empty = runParse([])
    expect(empty.candidates).toHaveLength(0)
    expect(empty.notes[0]).toMatch(/没有任何条目/)
  })
})

// ————————————————————————————————————————————————————————————
// 导出：buildAegisDbJson（含排除组）+ buildAegisPlainFile
// ————————————————————————————————————————————————————————————

describe('buildAegisDbJson：字段口径', () => {
  const inject = { newUuid: () => '00000000-0000-4000-8000-000000000009' }

  it('基本条目：type/uuid/name/issuer/icon/info 五键按官方 toJson 口径落位', () => {
    const entry = makeEntry({ secretBase32: RFC6238_SECRET, issuer: 'GitHub', accountName: 'a@b.c', note: '主卡', recoveryCodes: 'AbC-0001\nXyZ-0002' })
    const r = buildAegisDbJson([entry], inject)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.excluded).toEqual([])
    expect(r.dbJson).toEqual({ // dbJson 是 unknown，全形状对拍钉死字段口径

      version: 3, // Vault.java:15 当前值
      entries: [
        {
          type: 'totp',
          uuid: entry.id, // makeEntry 的 crypto.randomUUID 分支产出 v4 → 原样复用
          name: 'a@b.c',
          issuer: 'GitHub',
          icon: null,
          note: '主卡', // 非空才写
          info: { secret: RFC6238_SECRET, algo: 'SHA1', digits: 6, period: 30 },
        },
      ],
    })
    const json = r.dbJson as { entries: Array<Record<string, unknown>> }
    expect(Object.keys(json.entries[0] as object)).not.toContain('favorite') // 非置顶不写 favorite
    const dbText = JSON.stringify(r.dbJson)
    const plainText = buildAegisPlainFile(r.dbJson)
    for (const exported of [dbText, plainText]) {
      expect(exported).not.toContain('recoveryCodes')
      expect(exported).not.toContain('AbC-0001')
      expect(exported).not.toContain('XyZ-0002')
    }
  })

  it('`e_…` 兜底形态 id 不复用，经 inject.newUuid 换标准 v4', () => {
    const entry = { ...makeEntry({ secretBase32: RFC6238_SECRET }), id: 'e_abc123' }
    const r = buildAegisDbJson([entry], inject)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const json = r.dbJson as { entries: Array<{ uuid: string }> }
    expect(json.entries[0]?.uuid).toBe('00000000-0000-4000-8000-000000000009')
  })

  it('pinned → favorite:true（favorite ↔ pinned）', () => {
    const entry = { ...makeEntry({ secretBase32: RFC6238_SECRET }), pinned: true }
    const r = buildAegisDbJson([entry], inject)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect((r.dbJson as { entries: Array<{ favorite?: boolean }> }).entries[0]?.favorite).toBe(true)
  })

  it('period=60 与 digits=7 对 Aegis 可表达 → 正常写出、excluded 空（它们只在迁移格式的排除清单里）', () => {
    const entry = makeEntry({ secretBase32: RFC6238_SECRET, issuer: 'Odd', period: 60, digits: 7 })
    const r = buildAegisDbJson([entry], inject)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.excluded).toEqual([])
    const json = r.dbJson as { entries: Array<{ info: { period: number; digits: number } }> }
    expect(json.entries[0]?.info.period).toBe(60)
    expect(json.entries[0]?.info.digits).toBe(7)
  })

  it('epoch≠0 → excluded 逐条点名（Aegis 无 T0/epoch 字段），不进 entries；epoch=0 条目照常', () => {
    const ok1 = makeEntry({ secretBase32: RFC6238_SECRET, issuer: 'A1', accountName: 'a1@x.y' })
    const shifted = { ...makeEntry({ secretBase32: RFC6238_SECRET, issuer: 'GitHub', accountName: 'a@b.c' }), epoch: 12345 }
    const r = buildAegisDbJson([shifted, ok1], inject)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.excluded).toEqual([
      {
        label: 'GitHub (a@b.c)',
        reason: expect.stringMatching(/epoch/),
      },
    ])
    const json = r.dbJson as { entries: unknown[] }
    expect(json.entries).toHaveLength(1)
  })

  it('全部条目被排除 → ok:true + entries:[]（放行与否由 UI 知悉勾选决定，core 不替代决策）', () => {
    const a = { ...makeEntry({ secretBase32: RFC6238_SECRET }), epoch: 1 }
    const b = { ...makeEntry({ secretBase32: RFC6238_SECRET }), epoch: 2 }
    const r = buildAegisDbJson([a, b], inject)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect((r.dbJson as { entries: unknown[] }).entries).toEqual([])
    expect(r.excluded).toHaveLength(2)
  })
})

describe('buildAegisPlainFile：明文容器形状', () => {
  it('header 双 null、顶层 version=1、缩进 4、无尾随换行（VaultFile.toBytes = toString(4)）', () => {
    const dbJson = { version: 3, entries: [] as unknown[] }
    const text = buildAegisPlainFile(dbJson)
    expect(text.startsWith('{\n    "version": 1,')).toBe(true)
    expect(text).toContain('    "header": {\n        "slots": null,\n        "params": null\n    },')
    expect(text.endsWith('}')).toBe(true)
    expect(text.endsWith('\n')).toBe(false)
    expect(classifyAegis(text)).toEqual({ ok: true, kind: 'plain', version: 1 })
  })
})

// ————————————————————————————————————————————————————————————
// 明文文件 roundtrip
// ————————————————————————————————————————————————————————————

describe('明文文件 roundtrip：导出 → 分类 → 解析 → 候选', () => {
  const entries: TotpEntry[] = [
    makeEntry({ secretBase32: RFC6238_SECRET, issuer: 'GitHub', accountName: 'a@b.c', note: '主卡' }),
    makeEntry({ secretBase32: RFC6238_SECRET, issuer: 'Odd', accountName: 'd7 p60', algo: 'SHA256', digits: 7, period: 60 }),
    { ...makeEntry({ secretBase32: RFC6238_SECRET, issuer: 'Air', accountName: 's512', algo: 'SHA512', digits: 8 }), pinned: true },
  ]

  const roundtrip = () => {
    const built = buildAegisDbJson(entries, { newUuid: () => '00000000-0000-4000-8000-000000000009' })
    if (!built.ok) throw new Error('build 失败')
    const file = buildAegisPlainFile(built.dbJson)
    const cls = classifyAegis(file)
    if (!cls.ok) throw new Error(`classify 失败：${cls.error}`)
    const db = (JSON.parse(file) as { db: unknown }).db
    return { file, cls, parsed: parseAegisEntries(JSON.stringify(db), { newUuid: () => '00000000-0000-4000-8000-000000000009' }) }
  }

  it('分类为明文，候选与原条目字段一致（issuer/accountName/secret/algo/digits/period/note）', () => {
    const { cls, parsed } = roundtrip()
    expect(cls).toEqual({ ok: true, kind: 'plain', version: 1 })
    const ok = parsed.candidates.filter((c) => c.ok)
    expect(ok).toHaveLength(3)
    expect(parsed.candidates.filter((c) => !c.ok)).toHaveLength(0)
    entries.forEach((entry, i) => {
      const c = ok[i]
      expect(c && c.ok).toBe(true)
      if (c && c.ok) {
        expect(c.draft.issuer).toBe(entry.issuer)
        expect(c.draft.accountName).toBe(entry.accountName)
        expect(c.draft.secretBase32).toBe(entry.secretBase32)
        expect(c.draft.algo).toBe(entry.algo)
        expect(c.draft.digits).toBe(entry.digits)
        expect(c.draft.period).toBe(entry.period)
        expect(c.draft.note ?? '').toBe(entry.note) // note 是可选键：空串时 draft 上不设键
      }
    })
  })

  it('pinned 条目经 favorite 往返后在导入侧点名「置顶不迁移」——不静默丢', () => {
    const { parsed } = roundtrip()
    expect(parsed.notes.join('\n')).toMatch(/1 条的置顶标记/)
  })

  it('导入候选再走 makeEntry → validatePayload 全绿（与录入口径同闸门）', () => {
    const { parsed } = roundtrip()
    const payload = createEmptyPayload()
    payload.entries = parsed.candidates.map((c) => (c.ok ? makeEntry(c.draft) : null)).filter((e): e is TotpEntry => e !== null)
    const checked = validatePayload(payload)
    expect(checked.ok).toBe(true)
    if (checked.ok) {
      expect(checked.payload.entries.map((e) => e.secretBase32)).toEqual(entries.map((e) => e.secretBase32))
    }
  })
})

// ————————————————————————————————————————————————————————————
// 加密层（node:crypto 注入实现）：官方口径形状 + 错误矩阵
// ————————————————————————————————————————————————————————————

describe('AegisVaultPort 注入实现：加密容器形状（官方口径）', () => {
  it('encryptVault 产物：version=1、单 PasswordSlot（type=1）、N=2^15/r=8/p=1、hex 小写且长度钉死、db 为带填充 Base64', async () => {
    const port = nodePort()
    const file = await port.encryptVault('{"version":3,"entries":[]}', OFFICIAL_TEST_PASSPHRASE)
    const j = JSON.parse(file) as {
      version: number
      header: { slots: Array<Record<string, unknown>>; params: Record<string, string> }
      db: string
    }
    expect(j.version).toBe(1)
    expect(j.header.slots).toHaveLength(1)
    const slot = j.header.slots[0] as Record<string, unknown>
    expect(slot.type).toBe(1)
    expect(slot.n).toBe(nodeAegisScrypt.n)
    expect(nodeAegisScrypt.n).toBe(2 ** 15)
    expect(slot.r).toBe(8)
    expect(slot.p).toBe(1)
    expect(slot.salt).toMatch(/^[0-9a-f]{64}$/) // 32B → 64 小写 hex（CryptoUtils.java:113-115 + Hex.java:21）
    expect(slot.key).toMatch(/^[0-9a-f]{64}$/) // 32B → 64 小写 hex
    const kp = slot.key_params as Record<string, string>
    expect(kp.nonce).toMatch(/^[0-9a-f]{24}$/) // 12B → 24 小写 hex
    expect(kp.tag).toMatch(/^[0-9a-f]{32}$/) // 16B → 32 小写 hex
    expect(slot.is_backup).toBe(true)
    expect(slot.repaired).toBe(false)
    expect(j.header.params.nonce).toMatch(/^[0-9a-f]{24}$/)
    expect(j.header.params.tag).toMatch(/^[0-9a-f]{32}$/)
    expect(j.db).toMatch(/^[A-Za-z0-9+/]+={0,2}$/) // 标准 Base64
    expect(j.db.length % 4).toBe(0) // 带填充口径
  })
})

describe('AegisVaultPort 注入实现：roundtrip 与错误矩阵', () => {
  const DB = JSON.stringify({ version: 3, entries: [{ type: 'totp', info: { secret: RFC6238_SECRET } }] })

  it('encrypt → decrypt 往返逐字节还原（官方公开测试口令）', async () => {
    const port = nodePort()
    const file = await port.encryptVault(DB, OFFICIAL_TEST_PASSPHRASE)
    expect(await port.decryptVault(file, OFFICIAL_TEST_PASSPHRASE)).toBe(DB)
  })

  it('错口令 → bad-passphrase，且错误文案不含明文 db 片段（泄密纪律）', async () => {
    const port = nodePort()
    const file = await port.encryptVault(DB, OFFICIAL_TEST_PASSPHRASE)
    const err = await kindOf(port.decryptVault(file, 'wrong-passphrase'))
    expect(err).toBe('bad-passphrase')
    await port.decryptVault(file, 'wrong-passphrase').catch((e: Error) => {
      expect(e.message).not.toContain('GEZDGNBV')
      expect(e.message).not.toContain('entries')
    })
  })

  it('篡改矩阵：db 一位 → corrupt；截断 → corrupt；header.params.tag 一位 → corrupt；slot.key 一位 → bad-passphrase', async () => {
    const port = nodePort()
    const file = await port.encryptVault(DB, OFFICIAL_TEST_PASSPHRASE)
    const j = JSON.parse(file) as {
      header: { slots: Array<{ key: string; key_params: { nonce: string; tag: string } }>; params: { nonce: string; tag: string } }
      db: string
    }
    const slot = j.header.slots[0] as { key: string; key_params: { nonce: string; tag: string } }

    // db 密文一位翻转 → 第 2 层认证失败 → corrupt
    const mid = Math.floor(j.db.length / 2)
    // 篡改必须保证解码值变化：hex 不分大小写，'a'→'A' 是空操作（tag 首字符 1/16 概率撞上就假绿）；
    // 用 '0'↔'F'（0x0↔0xF）保证 hex 值必变；对 db 的 Base64 串也是不同字符 → 不同 6-bit 组。
    const flip = (s: string, at: number): string => (s[at] === '0' ? 'F' : '0')
    const tamperedDb = JSON.stringify({ ...j, db: j.db.slice(0, mid) + flip(j.db, mid) + j.db.slice(mid + 1) })
    expect(await kindOf(port.decryptVault(tamperedDb, OFFICIAL_TEST_PASSPHRASE))).toBe('corrupt')

    // 截断：JSON 尾部砍半 / db Base64 砍半 → 结构或认证失败 → corrupt
    expect(await kindOf(port.decryptVault(file.slice(0, Math.floor(file.length / 2)), OFFICIAL_TEST_PASSPHRASE))).toBe('corrupt')
    const halvedDb = JSON.stringify({ ...j, db: j.db.slice(0, Math.floor(j.db.length / 2)) })
    expect(await kindOf(port.decryptVault(halvedDb, OFFICIAL_TEST_PASSPHRASE))).toBe('corrupt')

    // header.params.tag 一位翻 → 第 2 层认证失败 → corrupt
    const tag = j.header.params.tag
    const tamperedTag = JSON.stringify({ ...j, header: { ...j.header, params: { ...j.header.params, tag: flip(tag, 0) + tag.slice(1) } } })
    expect(await kindOf(port.decryptVault(tamperedTag, OFFICIAL_TEST_PASSPHRASE))).toBe('corrupt')

    // slot.key 一位翻 → 第 1 层（口令槽）认证失败 → bad-passphrase（GCM 下与错口令不可区分）
    const key = slot.key
    const tamperedKey = JSON.stringify({ ...j, header: { ...j.header, slots: [{ ...slot, key: flip(key, 0) + key.slice(1) }] } })
    expect(await kindOf(port.decryptVault(tamperedKey, OFFICIAL_TEST_PASSPHRASE))).toBe('bad-passphrase')
  })

  it('version>1 → unsupported；空槽列表 / 仅 biometric 槽 → invalid；非 JSON → corrupt', async () => {
    const port = nodePort()
    const file = await port.encryptVault(DB, OFFICIAL_TEST_PASSPHRASE)
    const j = JSON.parse(file) as {
      header: { slots: Array<Record<string, unknown>>; params: Record<string, string> }
      db: string
    }

    expect(await kindOf(port.decryptVault(JSON.stringify({ ...j, version: 2 }), OFFICIAL_TEST_PASSPHRASE))).toBe('unsupported')

    const noSlots = JSON.stringify({ ...j, header: { ...j.header, slots: [] } })
    expect(await kindOf(port.decryptVault(noSlots, OFFICIAL_TEST_PASSPHRASE))).toBe('invalid')

    // biometric 槽（type=2）桌面端永远解不开（vault.md L188-192）→ 只剩它时明确报错，不猜
    const biometricOnly = JSON.stringify({
      ...j,
      header: {
        ...j.header,
        slots: [{ type: 2, uuid: '00000000-0000-4000-8000-000000000002', key: 'ab', key_params: { nonce: 'cd', tag: 'ef' } }],
      },
    })
    expect(await kindOf(port.decryptVault(biometricOnly, OFFICIAL_TEST_PASSPHRASE))).toBe('invalid')

    expect(await kindOf(port.decryptVault('not-json', OFFICIAL_TEST_PASSPHRASE))).toBe('corrupt')
  })
})

// ————————————————————————————————————————————————————————————
// 全链路 roundtrip：导出 → 加密 → 分类 → 解密 → 导入候选
// ————————————————————————————————————————————————————————————

describe('全链路 roundtrip（core 纯函数 × 注入 port）', () => {
  it('3 条条目：导出 → 加密容器 → 分类 encrypted → 解密 → 候选字段一致', async () => {
    const entries: TotpEntry[] = [
      makeEntry({ secretBase32: RFC6238_SECRET, issuer: 'GitHub', accountName: 'a@b.c' }),
      makeEntry({ secretBase32: RFC6238_SECRET, issuer: 'Odd', accountName: 'd7', algo: 'SHA256', digits: 7, period: 60, note: '备用' }),
      { ...makeEntry({ secretBase32: RFC6238_SECRET, issuer: 'Air', accountName: 's512', algo: 'SHA512', digits: 8 }), pinned: true },
    ]
    const inject = { newUuid: () => '00000000-0000-4000-8000-000000000009' }
    const built = buildAegisDbJson(entries, inject)
    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect(built.excluded).toEqual([])

    const port = nodePort()
    const file = await port.encryptVault(JSON.stringify(built.dbJson), OFFICIAL_TEST_PASSPHRASE)
    expect(classifyAegis(file)).toEqual({ ok: true, kind: 'encrypted', version: 1 })

    const dbText = await port.decryptVault(file, OFFICIAL_TEST_PASSPHRASE)
    const parsed = parseAegisEntries(dbText, { newUuid: () => '00000000-0000-4000-8000-000000000009' })
    const ok = parsed.candidates.filter((c) => c.ok)
    expect(ok).toHaveLength(3)
    expect(parsed.candidates.filter((c) => !c.ok)).toHaveLength(0)
    entries.forEach((entry, i) => {
      const c = ok[i]
      expect(c && c.ok).toBe(true)
      if (c && c.ok) {
        expect(c.draft.issuer).toBe(entry.issuer)
        expect(c.draft.accountName).toBe(entry.accountName)
        expect(c.draft.secretBase32).toBe(entry.secretBase32)
        expect(c.draft.algo).toBe(entry.algo)
        expect(c.draft.digits).toBe(entry.digits)
        expect(c.draft.period).toBe(entry.period)
        expect(c.draft.note ?? '').toBe(entry.note) // note 是可选键：空串时 draft 上不设键
      }
    })
    // pinned 经 favorite 往返，导入侧点名不迁移
    expect(parsed.notes.join('\n')).toMatch(/1 条的置顶标记/)
  })
})
