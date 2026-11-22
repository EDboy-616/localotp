import { describe, expect, it } from 'vitest'

import {
  createEmptyPayload,
  DEFAULT_SETTINGS,
  makeEntry,
  matchEntry,
  sortEntries,
  validatePayload,
  VAULT_VERSION,
  type TotpEntry,
  type VaultPayload,
} from '../src/core/schema.js'

const LONG = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'

const entry = (over: Partial<TotpEntry> = {}): TotpEntry => ({
  id: 'a1',
  kind: 'totp',
  issuer: 'GitHub',
  accountName: 'EDboy-616',
  secretBase32: LONG,
  algo: 'SHA1',
  digits: 6,
  period: 30,
  epoch: 0,
  note: '',
  pinned: false,
  createdAt: 100,
  updatedAt: 100,
  lastUsedAt: null,
  ...over,
})

describe('出厂空库', () => {
  it('零条目、版本号正确、设置等于默认值', () => {
    const p = createEmptyPayload(1234)
    expect(p.entries).toEqual([])
    expect(p.version).toBe(VAULT_VERSION)
    expect(p.format).toBe('localotp')
    expect(p.createdAt).toBe(1234)
    expect(p.settings).toEqual(DEFAULT_SETTINGS)
  })

  it('默认值符合拍板：60 秒自动锁、失焦锁、SNTP 开、剪贴板 15 秒清除', () => {
    expect(DEFAULT_SETTINGS.autoLockSeconds).toBe(60)
    expect(DEFAULT_SETTINGS.lockOnBlur).toBe(true)
    expect(DEFAULT_SETTINGS.sntpEnabled).toBe(true)
    expect(DEFAULT_SETTINGS.clipboardClearMs).toBe(15_000)
    expect(DEFAULT_SETTINGS.sntpServers.length).toBeGreaterThan(0)
  })

  it('settings 是深拷贝：改一份不污染默认值', () => {
    const p = createEmptyPayload()
    p.settings.sntpServers.push('evil.example')
    p.settings.autoLockSeconds = 0
    expect(DEFAULT_SETTINGS.sntpServers).not.toContain('evil.example')
    expect(createEmptyPayload().settings.autoLockSeconds).toBe(60)
  })
})

describe('makeEntry', () => {
  it('补齐默认算法/位数/周期并大写化密钥', () => {
    const e = makeEntry({ secretBase32: 'gezdgnbvgY3tqoJQgezDgnbvgY3tqoJq'.toLowerCase(), issuer: '  GitHub ', accountName: ' x ' }, 500)
    expect(e.algo).toBe('SHA1')
    expect(e.digits).toBe(6)
    expect(e.period).toBe(30)
    expect(e.epoch).toBe(0)
    expect(e.issuer).toBe('GitHub')
    expect(e.accountName).toBe('x')
    expect(e.secretBase32).toBe(LONG)
    expect(e.createdAt).toBe(500)
    expect(e.id).not.toBe('')
  })

  it('非法位数 / 周期直接抛错（录入层拦住，不落库）', () => {
    expect(() => makeEntry({ secretBase32: LONG, digits: 9 })).toThrow(RangeError)
    expect(() => makeEntry({ secretBase32: LONG, period: 0 })).toThrow(RangeError)
    expect(() => makeEntry({ secretBase32: LONG, period: 2.5 })).toThrow(RangeError)
  })

  it('两枚条目 id 不重复', () => {
    expect(makeEntry({ secretBase32: LONG }).id).not.toBe(makeEntry({ secretBase32: LONG }).id)
  })
})

describe('validatePayload', () => {
  const wrap = (over: Record<string, unknown>): unknown => ({ ...createEmptyPayload(), ...over })

  it('接受自己产出的负载', () => {
    const p = createEmptyPayload()
    p.entries = [entry()]
    const r = validatePayload(JSON.parse(JSON.stringify(p)))
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.payload.entries[0]!.secretBase32).toBe(LONG)
  })

  it('format / version 跑偏要拒绝', () => {
    expect(validatePayload(wrap({ format: 'other' })).ok).toBe(false)
    expect(validatePayload(wrap({ version: 2 })).ok).toBe(false)
    expect(validatePayload('x').ok).toBe(false)
    expect(validatePayload(null).ok).toBe(false)
  })

  it('坏条目被逐条点名，不是一句「解析失败」', () => {
    const p = createEmptyPayload()
    p.entries = [entry(), entry({ id: 'b2', secretBase32: 'MY' }), entry({ id: 'b3', digits: 9 })]
    const r = validatePayload(wrap({ entries: p.entries }))
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.errors.some((e) => e.includes('第 2 条'))).toBe(true)
      expect(r.errors.some((e) => e.includes('第 3 条'))).toBe(true)
    }
  })

  it('未知算法（SHA320）被拒', () => {
    expect(validatePayload(wrap({ entries: [{ ...entry(), algo: 'SHA320' }] })).ok).toBe(false)
  })

  it('重复 id 点名拒绝（id 是出码缓存与按条目操作的键，同 id 会互相覆盖）', () => {
    const r = validatePayload(wrap({ entries: [entry({ id: 'dup' }), entry({ id: 'dup', issuer: 'Other' })] }))
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.errors.some((e) => e.includes('第 2 条'))).toBe(true)
      expect(r.errors.some((e) => e.includes('重复'))).toBe(true)
    }
    // 空 id 由 newEntryId 各自补齐，不构成重复
    const auto = validatePayload(wrap({ entries: [entry({ id: '' }), entry({ id: '' })] }))
    expect(auto.ok).toBe(true)
    if (auto.ok) expect(auto.payload.entries[0]!.id).not.toBe(auto.payload.entries[1]!.id)
  })

  it('settings 缺字段回落默认；脏字段不炸', () => {
    const r = validatePayload(wrap({ settings: { autoLockSeconds: 'x', theme: 'neon', sntpServers: ['', ' a.example ', 5] } }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.payload.settings.autoLockSeconds).toBe(60)
    expect(r.payload.settings.theme).toBe('system')
    expect(r.payload.settings.sntpServers).toEqual(['a.example'])
  })

  it('负数自动锁被夹到 0（= 不自动锁，但绝不解释成「立刻锁」）', () => {
    const r = validatePayload(wrap({ settings: { autoLockSeconds: -5 } }))
    expect(r.ok && r.payload.settings.autoLockSeconds).toBe(0)
  })
})

describe('sortEntries / matchEntry', () => {
  const a = entry({ id: 'a', issuer: 'Apple', accountName: 'x@y.z', lastUsedAt: 50 })
  const b = entry({ id: 'b', issuer: 'bamboo', accountName: 'x@y.z', lastUsedAt: 900 })
  const c = entry({ id: 'c', issuer: 'Zebra', accountName: 'x@y.z', lastUsedAt: null, pinned: true })
  const d = entry({ id: 'd', issuer: 'Amazon', accountName: 'x@y.z', lastUsedAt: 50, pinned: false, createdAt: 1 })
  const e = entry({ id: 'e', issuer: 'Amazon', accountName: 'x@y.z', lastUsedAt: 50, createdAt: 2 })

  it('置顶 > 最近使用 > issuer 字典序（大小写不敏感） > 创建时间', () => {
    // c 置顶；b 最近用过(900)；a/d/e 同为 50 → Amazon(d,e) 字典序在 Apple(a) 之前，d 早于 e
    expect(sortEntries([a, b, c, d, e]).map((x) => x.id)).toEqual(['c', 'b', 'd', 'e', 'a'])
  })

  it('不改动入参数组', () => {
    const input = [a, b, c]
    sortEntries(input)
    expect(input.map((x) => x.id)).toEqual(['a', 'b', 'c'])
  })

  it('搜索：空格分词 AND、大小写不敏感、命中备注', () => {
    const withNote: VaultPayload = createEmptyPayload()
    withNote.entries = [entry({ note: '工作用，恢复码在容器' })]
    expect(matchEntry(withNote.entries[0]!, 'github')).toBe(true)
    expect(matchEntry(withNote.entries[0]!, 'GITHUB 容器')).toBe(true)
    expect(matchEntry(withNote.entries[0]!, 'github 不存在的词')).toBe(false)
    expect(matchEntry(withNote.entries[0]!, '   ')).toBe(true)
  })
})
