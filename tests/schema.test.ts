import { describe, expect, it } from 'vitest'

import {
  createEmptyPayload,
  DEFAULT_HOTKEY_ACCELERATOR,
  DEFAULT_SETTINGS,
  makeEntry,
  matchEntry,
  normalizeRecoveryCodes,
  normalizeSettings,
  recoveryCodeCount,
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
  recoveryHintAckedAt: null,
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

  it('新库默认不开自动上锁和验证码剪贴板清除，自动对表开启', () => {
    expect(DEFAULT_SETTINGS.autoLockSeconds).toBe(0)
    expect(DEFAULT_SETTINGS.lockOnBlur).toBe(false)
    expect(DEFAULT_SETTINGS.sntpEnabled).toBe(true)
    expect(DEFAULT_SETTINGS.clipboardClearMs).toBe(0)
    expect(DEFAULT_SETTINGS.sntpServers.length).toBeGreaterThan(0)
  })

  it('settings 是深拷贝：改一份不污染默认值', () => {
    const p = createEmptyPayload()
    p.settings.sntpServers.push('evil.example')
    p.settings.autoLockSeconds = 60
    expect(DEFAULT_SETTINGS.sntpServers).not.toContain('evil.example')
    expect(createEmptyPayload().settings.autoLockSeconds).toBe(0)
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

  it('未完成的草稿与账号独立，保留原始输入；旧库不新增草稿', () => {
    const accountDraft = { issuer: '  工作', accountName: '', secret: '', recoveryCodes: '占位\n' }
    const r = validatePayload(wrap({ accountDraft }))
    expect(r.ok && r.payload.accountDraft).toEqual(accountDraft)
    expect(r.ok && r.payload.entries).toEqual([])
    const old = validatePayload(wrap({}))
    expect(old.ok && old.payload).not.toHaveProperty('accountDraft')
    // 坏草稿不再炸整库（A：便利字段降级，口径见下面那个 describe）
    const bad = validatePayload(wrap({ accountDraft: { issuer: 1 } }))
    expect(bad.ok).toBe(true)
    if (bad.ok) expect(Object.hasOwn(bad.payload, 'accountDraft')).toBe(false)
  })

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
    expect(r.payload.settings.lockOnBlur).toBe(true)
    expect(r.payload.settings.clipboardClearMs).toBe(15_000)
    // 0.4.0 起：缺失/非法 theme 回落 light（出厂观感），显式 system/dark 才保留
    expect(r.payload.settings.theme).toBe('light')
    expect(r.payload.settings.sntpServers).toEqual(['a.example'])
  })

  it('theme=system/dark 显式值原样保留；缺 theme 回落 light（新库默认）', () => {
    const kept = validatePayload(wrap({ settings: { theme: 'dark' } }))
    expect(kept.ok && kept.payload.settings.theme).toBe('dark')
    const sys = validatePayload(wrap({ settings: { theme: 'system' } }))
    expect(sys.ok && sys.payload.settings.theme).toBe('system')
    const absent = validatePayload(wrap({ settings: {} }))
    expect(absent.ok && absent.payload.settings.theme).toBe('light')
  })

  it('负数自动锁被夹到 0（= 不自动锁，但绝不解释成「立刻锁」）', () => {
    const r = validatePayload(wrap({ settings: { autoLockSeconds: -5 } }))
    expect(r.ok && r.payload.settings.autoLockSeconds).toBe(0)
  })

  it('旧负载（无托盘/自启/热键字段）照读不误，五个新字段全部取保守默认', () => {
    // v0.3.0 的真实库 payload：settings 里没有托盘这一族字段 —— 这就是向后兼容的判据
    const legacy = wrap({ settings: { autoLockSeconds: 120, lockOnBlur: false, sntpEnabled: true, sntpServers: ['a.example'], theme: 'dark', clipboardClearMs: 0 } })
    const r = validatePayload(legacy)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.payload.settings.trayEnabled).toBe(true) // 唯一默认开的：只多一个图标，不改窗口行为
    expect(r.payload.settings.closeToTray).toBe(false) // X = 退出，与旧版逐字节一致
    expect(r.payload.settings.autostartEnabled).toBe(false)
    expect(r.payload.settings.hotkeyEnabled).toBe(false)
    expect(r.payload.settings.hotkeyAccelerator).toBe(DEFAULT_HOTKEY_ACCELERATOR)
    expect(r.payload.settings.autoLockSeconds).toBe(120) // 旧字段原值保留
  })

  it('五个新字段完整往返保留', () => {
    const p = createEmptyPayload()
    p.settings.trayEnabled = true
    p.settings.closeToTray = true
    p.settings.autostartEnabled = true
    p.settings.hotkeyEnabled = true
    p.settings.hotkeyAccelerator = 'Ctrl+Shift+L'
    const r = validatePayload(JSON.parse(JSON.stringify(p)))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.payload.settings).toMatchObject({
      trayEnabled: true,
      closeToTray: true,
      autostartEnabled: true,
      hotkeyEnabled: true,
      hotkeyAccelerator: 'Ctrl+Shift+L',
    })
  })

  it('trayEnabled=false ⇒ closeToTray 被归一化强制为 false（读写两侧都要拦）', () => {
    const s = normalizeSettings({ ...DEFAULT_SETTINGS, trayEnabled: false, closeToTray: true })
    expect(s.trayEnabled).toBe(false)
    expect(s.closeToTray).toBe(false) // 没有图标的「隐藏」等于窗口凭空消失
    // 纯函数：不改入参
    const input = { ...DEFAULT_SETTINGS, trayEnabled: false, closeToTray: true }
    normalizeSettings(input)
    expect(input.closeToTray).toBe(true)
    // 开着托盘时不添乱
    expect(normalizeSettings({ ...DEFAULT_SETTINGS, closeToTray: true }).closeToTray).toBe(true)
    // 落到 validatePayload 一样生效：磁盘上永远存不出矛盾组合
    const r = validatePayload(wrap({ settings: { trayEnabled: false, closeToTray: true } }))
    expect(r.ok && r.payload.settings.closeToTray).toBe(false)
  })

  it('热键串留空回落默认常量；非空按原样保留（合法性由注册时的壳层判，注册失败必须显性报错）', () => {
    const r = validatePayload(wrap({ settings: { hotkeyAccelerator: '   ' } }))
    expect(r.ok && r.payload.settings.hotkeyAccelerator).toBe(DEFAULT_HOTKEY_ACCELERATOR)
    const r2 = validatePayload(wrap({ settings: { hotkeyAccelerator: 'Ctrl+Alt+O' } }))
    expect(r2.ok && r2.payload.settings.hotkeyAccelerator).toBe('Ctrl+Alt+O')
  })
})

/**
 * A：`accountDraft` 是便利字段 —— 不参与出码、不进跨应用导出（src/core/schema.ts:71-78）。
 * 它坏了过去会把整库判成 corrupt，用户因此打不开自己的账号。现在按同文件里
 * `recoveryHintAckedAt` 脏值补 null 的同款口径降级：整条丢弃 + 恰记一条固定 notice。
 * 只用 RFC 6238 附录 B 的公开常量 LONG（本文件 :19）与既有合成串（铁律②）。
 */
describe('accountDraft 脏值降级 —— 便利字段坏了不许炸整库', () => {
  const wrap = (over: Record<string, unknown>): unknown => ({ ...createEmptyPayload(), entries: [entry()], ...over })
  const good = { issuer: 'GitHub', accountName: 'EDboy-616', secret: LONG, recoveryCodes: 'AbC-0001' }

  const dirty: Array<[string, unknown]> = [
    ['字段类型错', { issuer: 1 }],
    ['空对象（四字段全缺）', {}],
    ['不是对象', 'x'],
    ['数组', []],
    ['只有 secret、其余缺失', { secret: LONG }],
    ['某字段为 null', { issuer: '', accountName: '', secret: '', recoveryCodes: null }],
  ]

  it.each(dirty)('%s → 库照常打开、草稿整条丢弃、恰记一条 notice', (_label, accountDraft) => {
    const r = validatePayload(wrap({ accountDraft }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(Object.hasOwn(r.payload, 'accountDraft')).toBe(false)
    // 账号与设置一字未动：降级只发生在便利字段上
    expect(r.payload.entries).toHaveLength(1)
    expect(r.payload.entries[0]).toEqual(entry())
    expect(r.payload.settings).toEqual(DEFAULT_SETTINGS)
    expect(r.notices).toHaveLength(1)
    expect(r.notices?.[0]).toContain('已丢弃')
  })

  it('显式 null 视同「没有草稿」：静默丢弃、不记 notice（本应用清除草稿走删键，null 只来自外部写手）', () => {
    const r = validatePayload(wrap({ accountDraft: null }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(Object.hasOwn(r.payload, 'accountDraft')).toBe(false)
    expect(r.notices).toBeUndefined()
  })

  it('好草稿与干净库都不记 notice —— 既不静默丢也不谎报', () => {
    const withDraft = validatePayload(wrap({ accountDraft: good }))
    expect(withDraft.ok && withDraft.payload.accountDraft).toEqual(good)
    expect(withDraft.ok && withDraft.notices).toBeUndefined()
    const clean = validatePayload(wrap({}))
    expect(clean.ok && clean.notices).toBeUndefined()
  })

  it('长输入不等于坏值：几百行恢复码与 KB 级粘贴链接原样保留（全仓对文本字段没有长度闸门）', () => {
    // 真会发生的长输入：恢复码框贴一整张单子，密钥框贴一条 otpauth 链接（本步不设任何长度闸门）
    const codes = Array.from({ length: 300 }, (_, i) => `AbC-${1000 + i}`).join('\n')
    const pasted = `otpauth://totp/Example:EDboy-616?secret=${LONG}&issuer=Example&algorithm=SHA1&digits=6&period=30`
    const secret = pasted.repeat(30)
    const r = validatePayload(wrap({ accountDraft: { ...good, secret, recoveryCodes: codes } }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(secret.length).toBeGreaterThan(2000)
    expect(r.payload.accountDraft?.secret).toBe(secret)
    expect(r.payload.accountDraft?.recoveryCodes).toBe(codes)
    expect(r.notices).toBeUndefined()
  })

  it('notice 不回显内容也不报长度（铁律②：草稿里的 secret / recoveryCodes 可能就是凭据本体）', () => {
    const r = validatePayload(wrap({ accountDraft: { ...good, secret: LONG, recoveryCodes: ['AbC-0001'] } }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const text = (r.notices ?? []).join('；')
    expect(text).not.toBe('')
    expect(text).not.toContain(LONG)
    expect(text).not.toContain('GEZDGNBV')
    expect(text).not.toContain('AbC-0001')
    expect(text).not.toContain('GitHub')
    expect(text).not.toMatch(/[0-9]/) // 连长度数字都不报：固定一句人话
  })

  it('降级只限便利字段：坏条目 + 坏草稿仍整库拒绝，打不开的库不产出 notice', () => {
    const r = validatePayload(wrap({ entries: [entry({ digits: 9 })], accountDraft: 'x' }))
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.errors.some((e) => e.includes('第 1 条位数非法'))).toBe(true)
    expect(Object.hasOwn(r, 'notices')).toBe(false)
  })

  it('丢弃是一次性的：降级后的负载写回再读回不再报（不会反复打扰用户）', () => {
    const first = validatePayload(wrap({ accountDraft: { issuer: 1 } }))
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.notices).toHaveLength(1)
    const again = validatePayload(JSON.parse(JSON.stringify(first.payload)))
    expect(again.ok).toBe(true)
    if (!again.ok) return
    expect(Object.hasOwn(again.payload, 'accountDraft')).toBe(false)
    expect(again.notices).toBeUndefined()
  })
})

describe('recoveryCodes —— 加密负载内的不透明恢复码（版本保持 1）', () => {
  const wrap = (over: Record<string, unknown>): unknown => ({ ...createEmptyPayload(), ...over })

  it('旧库缺省保持字段缺席，不补空串/空数组，版本仍为 1', () => {
    const legacy = { ...entry() }
    delete legacy.recoveryCodes
    const r = validatePayload(wrap({ entries: [legacy] }))
    expect(VAULT_VERSION).toBe(1)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.payload.version).toBe(1)
      expect(Object.hasOwn(r.payload.entries[0]!, 'recoveryCodes')).toBe(false)
      expect(Object.hasOwn(JSON.parse(JSON.stringify(r.payload)).entries[0], 'recoveryCodes')).toBe(false)
    }
  })

  it('只去行首尾空白与空行，保留大小写、内部空格与重复项', () => {
    const normalized = normalizeRecoveryCodes('  AbC-0001  \r\n\r\n x y \nAbC-0001\n')
    expect(normalized).toBe('AbC-0001\nx y\nAbC-0001')
    expect(recoveryCodeCount(makeEntry({ secretBase32: LONG, recoveryCodes: normalized }))).toBe(3)
    expect(recoveryCodeCount(makeEntry({ secretBase32: LONG }))).toBe(0)
  })

  it('JSON 往返逐项保留大小写、行内空格与重复恢复码，搜索不索引恢复码', () => {
    const made = makeEntry({ secretBase32: LONG, issuer: 'Example', recoveryCodes: ' AbC-0001\nx y\nAbC-0001 ' })
    const encoded = JSON.parse(JSON.stringify(wrap({ entries: [made] })))
    const r = validatePayload(encoded)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const back = validatePayload(JSON.parse(JSON.stringify(r.payload)))
    expect(back.ok).toBe(true)
    if (!back.ok) return
    expect(back.payload.entries[0]!.recoveryCodes?.split('\n')).toEqual(['AbC-0001', 'x y', 'AbC-0001'])
    expect(matchEntry(back.payload.entries[0]!, 'AbC-0001')).toBe(false)
    expect(matchEntry(back.payload.entries[0]!, 'x y')).toBe(false)
  })

  it('makeEntry 支持可选字段：缺省与空输入规范化后都不写键', () => {
    expect(Object.hasOwn(makeEntry({ secretBase32: LONG }), 'recoveryCodes')).toBe(false)
    expect(Object.hasOwn(makeEntry({ secretBase32: LONG, recoveryCodes: ' \r\n\n ' }), 'recoveryCodes')).toBe(false)
    expect(makeEntry({ secretBase32: LONG, recoveryCodes: ' AbC-0001 ' }).recoveryCodes).toBe('AbC-0001')
  })

  it.each([null, 42, { code: 'AbC-0001' }, ['AbC-0001']])('错误类型明确报损坏且错误不回显值', (bad) => {
    const r = validatePayload(wrap({ entries: [{ ...entry(), recoveryCodes: bad }] }))
    expect(r.ok).toBe(false)
    if (!r.ok) {
      const message = r.errors.join('；')
      expect(message).toContain('第 1 条恢复码类型异常：应为字符串')
      expect(message).not.toContain('AbC-0001')
      expect(message).not.toContain('"code"')
    }
  })
})

describe('recoveryHintAckedAt —— 恢复码提醒字段（v1.1 第 4 项，向后兼容）', () => {
  // 与 validatePayload describe 里的 wrap 同款（那里的是块内局部，这里够不着）
  const wrap = (over: Record<string, unknown>): unknown => ({ ...createEmptyPayload(), ...over })

  it('makeEntry 未传时为 null；EntryDraft 传了则原样保留', () => {
    expect(makeEntry({ secretBase32: LONG }, 500).recoveryHintAckedAt).toBeNull()
    expect(makeEntry({ secretBase32: LONG, recoveryHintAckedAt: 1721894038000 }, 500).recoveryHintAckedAt).toBe(1721894038000)
  })

  it('旧条目负载（无该字段）validatePayload ok 且补 null —— v0.3.0 库照读，种子不受影响', () => {
    // VAULT_VERSION 保持 1：纯可选附加字段，缺席补 null（lastUsedAt 同款写法）
    const legacy: Record<string, unknown> = { ...entry() }
    delete legacy.recoveryHintAckedAt
    const r = validatePayload(wrap({ entries: [legacy] }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.payload.entries[0]!.recoveryHintAckedAt).toBeNull()
    expect(r.payload.entries[0]!.secretBase32).toBe(LONG)
    expect(r.payload.entries[0]!.issuer).toBe('GitHub')
  })

  it('带字段负载往返保留；脏值（字符串）回落 null 不炸', () => {
    const p = createEmptyPayload()
    p.entries = [entry({ recoveryHintAckedAt: 1721894038000 })]
    const r = validatePayload(JSON.parse(JSON.stringify(p)))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.payload.entries[0]!.recoveryHintAckedAt).toBe(1721894038000)

    const dirty = validatePayload(wrap({ entries: [entry({ recoveryHintAckedAt: 'yes' } as unknown as Partial<TotpEntry>)] }))
    expect(dirty.ok).toBe(true)
    if (dirty.ok) expect(dirty.payload.entries[0]!.recoveryHintAckedAt).toBeNull()
  })
})

describe('sortEntries / matchEntry', () => {
  const a = entry({ id: 'a', issuer: 'Apple', accountName: 'x@y.z', lastUsedAt: 50 })
  const b = entry({ id: 'b', issuer: 'bamboo', accountName: 'x@y.z', lastUsedAt: 900 })
  const c = entry({ id: 'c', issuer: 'Zebra', accountName: 'x@y.z', lastUsedAt: null, pinned: true })
  const d = entry({ id: 'd', issuer: 'Amazon', accountName: 'x@y.z', lastUsedAt: 50, pinned: false, createdAt: 1 })
  const e = entry({ id: 'e', issuer: 'Amazon', accountName: 'x@y.z', lastUsedAt: 50, createdAt: 2 })

  it('置顶优先，同组按名称与创建时间排序，复制历史不影响位置', () => {
    expect(sortEntries([a, b, c, d, e]).map((x) => x.id)).toEqual(['c', 'd', 'e', 'a', 'b'])
  })

  it('仅有账号标识时按标识排序，未命名账号排在同组末尾', () => {
    const accountOnly = entry({ id: 'account-only', issuer: '', accountName: 'BANANA' })
    const unnamed = entry({ id: 'unnamed', issuer: ' ', accountName: '' })
    expect(sortEntries([unnamed, b, accountOnly, a]).map((x) => x.id))
      .toEqual(['a', 'b', 'account-only', 'unnamed'])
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

  it('无名账号编号在旧库读取时补齐，删除、改名和再保存后保持稳定', () => {
    const original = createEmptyPayload()
    original.entries = ['one', 'two', 'three'].map((id) => entry({ id, issuer: '', accountName: '' }))
    const old = validatePayload(original)
    expect(old.ok).toBe(true)
    if (!old.ok) return
    expect(old.payload.entries.map((e) => e.unnamedNumber)).toEqual([1, 2, 3])
    expect(matchEntry(old.payload.entries[1]!, '未命名账号 2', '未命名账号 2')).toBe(true)
    expect(matchEntry(old.payload.entries[2]!, '未命名账号 2', '未命名账号 3')).toBe(false)
    const updated = validatePayload({
      ...old.payload,
      entries: [
        { ...old.payload.entries[1]!, issuer: '编辑后' },
        old.payload.entries[2]!,
        entry({ id: 'four', issuer: '', accountName: '' }),
      ],
    })
    expect(updated.ok).toBe(true)
    if (updated.ok) expect(updated.payload.entries.map((e) => e.unnamedNumber)).toEqual([2, 3, 1])
  })
})
