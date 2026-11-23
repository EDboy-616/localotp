/**
 * 【兼容性回归测试（自检工作流转正）】数据对抗性输入矩阵：
 *   B1 parseClock × 20 种畸形 clock.json
 *   B2 validatePayload × 对抗性条目
 *   B3 memory 后端与上述输入的交互（write 被拒后原数据不变）
 *
 * 只使用 RFC 6238 公开演示种子，绝不使用真实凭据。
 */
import { describe, expect, it } from 'vitest'

import { parseClock, serializeClock, EMPTY_CLOCK, trustedNowMs } from '../src/core/clock.js'
import { createEmptyPayload, validatePayload, makeEntry, type TotpEntry, type VaultPayload } from '../src/core/schema.js'
import type { HotpAlgo } from '../src/core/hotp.js'
import { createMemoryBackend } from '../src/core/vault.js'
import { timeStep } from '../src/core/totp.js'
import { counterToBytes } from '../src/core/hotp.js'

const SEC = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' // RFC 6238 App B 公开向量

const entry = (over: Partial<TotpEntry> = {}): TotpEntry => ({
  id: 'a1',
  kind: 'totp',
  issuer: 'GitHub',
  accountName: 'EDboy-616',
  secretBase32: SEC,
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

const payloadWith = (entries: unknown, over: Record<string, unknown> = {}) => ({
  format: 'localotp',
  version: 1,
  entries,
  settings: {},
  createdAt: 1000,
  updatedAt: 1000,
  ...over,
})

// ─────────────────────────────────────── B1: parseClock × 20 畸形输入

const malformed: Array<[string, string]> = [
  ['空字符串', ''],
  ['纯文本', 'not json at all'],
  ['null 字面量', 'null'],
  ['数组', '[]'],
  ['字符串', '"hello"'],
  ['缺 version', '{"offsetMs":5}'],
  ['version=2', '{"version":2,"offsetMs":5}'],
  ['version 是字符串数字', '{"version":"1","offsetMs":5}'],
  ['offsetMs 是字符串数字', '{"version":1,"offsetMs":"123"}'],
  ['offsetMs 是字母', '{"version":1,"offsetMs":"abc"}'],
  ['offsetMs=1e309 溢出成 Infinity', '{"version":1,"offsetMs":1e309}'],
  ['offsetMs=null', '{"version":1,"offsetMs":null}'],
  ['driftPpm=NaN（非法 JSON）', '{"version":1,"driftPpm":NaN}'],
  ['measuredAt 是字符串数字', '{"version":1,"measuredAt":"1234"}'],
  ['measuredAt 负数', '{"version":1,"measuredAt":-5}'],
  ['confidenceMs 负数', '{"version":1,"confidenceMs":-100}'],
  ['source 未知字符串', '{"version":1,"source":"ntp"}'],
  ['source 非字符串', '{"version":1,"source":123}'],
  ['calibratedTrueMs 是字母', '{"version":1,"calibratedTrueMs":"abc"}'],
  ['__proto__ 污染企图', '{"__proto__":{"offsetMs":99999},"version":1,"offsetMs":1}'],
]

describe('B1 parseClock 对 20 种畸形 clock.json 的容忍度', () => {
  it('畸形输入要么返回 null 要么返回完整状态，绝不上抛异常', () => {
    for (const [name, raw] of malformed) {
      let out: unknown
      let threw = false
      try {
        out = parseClock(raw)
      } catch (err) {
        threw = true
        console.log(`  [${name}] 上抛了 ${(err as Error).constructor.name}`)
      }
      expect(threw, `${name} 不该抛异常`).toBe(false)
      if (out === null) {
        expect(out, name).toBeNull()
      } else {
        // 完整状态：六个字段类型全部合规、数值全部有限
        expect(out).toMatchObject({
          offsetMs: expect.any(Number),
          driftPpm: expect.any(Number),
          source: expect.stringMatching(/^(none|sntp|cache|manual)$/),
        })
        const s = out as { offsetMs: number; driftPpm: number; measuredAt: number | null; confidenceMs: number; calibratedTrueMs: number | null }
        expect(Number.isFinite(s.offsetMs)).toBe(true)
        expect(Number.isFinite(s.driftPpm)).toBe(true)
        expect(s.measuredAt === null || Number.isFinite(s.measuredAt)).toBe(true)
        expect(s.confidenceMs === null || Number.isFinite(s.confidenceMs)).toBe(true)
        expect(s.calibratedTrueMs === null || Number.isFinite(s.calibratedTrueMs)).toBe(true)
      }
    }
  })

  it('逐例记录实际取舍（null 还是默认值）—— 报告用', () => {
    const table = malformed.map(([name, raw]) => {
      const out = parseClock(raw)
      if (out === null) return `${name} -> null`
      return `${name} -> offset=${out.offsetMs} drift=${out.driftPpm} src=${out.source} measuredAt=${JSON.stringify(out.measuredAt)} conf=${out.confidenceMs} trueMs=${JSON.stringify(out.calibratedTrueMs)}`
    })
    console.log(table.join('\n'))
    expect(table).toHaveLength(20)
  })

  it('重点断言：非法数值一律丢弃取默认，合法但离谱的原样放行', () => {    // 字符串数字 / null / Infinity / NaN JSON → 丢弃
    expect(parseClock('{"version":1,"offsetMs":"123"}')!.offsetMs).toBe(0)
    expect(parseClock('{"version":1,"offsetMs":1e309}')!.offsetMs).toBe(0)
    expect(parseClock('{"version":1,"driftPpm":NaN}')).toBeNull() // NaN 是非法 JSON
    // 合法但离谱 → 修复后口径：带合法 source 时，时间戳 |v|≤1e15 保留、confidenceMs 负值仍容忍
    // （不带 source 则整条按「从未校时」作废——修复后 source 缺失优先级最高）
    expect(parseClock('{"version":1,"source":"sntp","measuredAt":-5}')!.measuredAt).toBe(-5)
    expect(parseClock('{"version":1,"source":"sntp","confidenceMs":-100}')!.confidenceMs).toBe(-100)
    // 修复后口径（缺陷3）：offsetMs 超 ±1e15 量级闸门 → 整条按未校时作废（EMPTY_CLOCK）
    const big = parseClock('{"version":1,"offsetMs":1e308}')!
    expect(big).toEqual(EMPTY_CLOCK)
    // 修复后口径（缺陷2）：缺失/未知/非法 source → 'none' 且整条作废（不再回退 'cache' 谎称时钟正常）
    for (const raw of ['{"version":1}', '{"version":1,"source":"ntp"}', '{"version":1,"offsetMs":5000,"source":123}']) {
      const s = parseClock(raw)!
      expect(s.source).toBe('none')
      expect(s).toEqual(EMPTY_CLOCK)
    }
    // 量级闸门边界：±1e15 恰好保留（条件是严格大于）
    expect(parseClock('{"version":1,"offsetMs":1e15,"source":"sntp"}')!.offsetMs).toBe(1e15)
    expect(parseClock('{"version":1,"offsetMs":-1e15,"source":"sntp"}')!.offsetMs).toBe(-1e15)
    // 修复后口径：driftPpm 超出 ±200（applyProbe 自身限幅）丢弃取 0，边界 ±200 保留
    expect(parseClock('{"version":1,"driftPpm":500,"source":"sntp","measuredAt":1795300000000}')!.driftPpm).toBe(0)
    expect(parseClock('{"version":1,"driftPpm":-500,"source":"sntp","measuredAt":1795300000000}')!.driftPpm).toBe(0)
    expect(parseClock('{"version":1,"driftPpm":200,"source":"sntp","measuredAt":1795300000000}')!.driftPpm).toBe(200)
    expect(parseClock('{"version":1,"driftPpm":-200,"source":"sntp","measuredAt":1795300000000}')!.driftPpm).toBe(-200)
    // __proto__ 不污染（修复后无 source 整条作废 → offset=0，但绝不是 99999）
    expect(parseClock('{"__proto__":{"offsetMs":99999},"version":1,"offsetMs":1}')!.offsetMs).toBe(0)
    // 带合法 source 时 __proto__ 同样不污染，正常字段生效
    expect(parseClock('{"__proto__":{"offsetMs":99999},"version":1,"source":"sntp","offsetMs":1}')!.offsetMs).toBe(1)
    // 正常序列化 → parseClock 往返一致
    const round = parseClock(serializeClock({ ...EMPTY_CLOCK, offsetMs: -2500, driftPpm: 12, measuredAt: 1795300000000, source: 'sntp', confidenceMs: 120, calibratedTrueMs: 1795300002500 }))
    expect(round).toMatchObject({ offsetMs: -2500, driftPpm: 12, source: 'sntp' })
  })

  it('修复后：offsetMs=1e308 被量级闸门拦下，出码链路拿到干净的 EMPTY_CLOCK，不再带毒', () => {
    const repaired = parseClock('{"version":1,"offsetMs":1e308}')!
    expect(repaired).toEqual(EMPTY_CLOCK)
    // trustedNowMs 走正常路径，步数不再超 64 位
    const now = trustedNowMs(repaired, Date.now())
    const step = timeStep(now, 30, 0)
    expect(step >= 0n).toBe(true)
    expect(step < 2n ** 64n).toBe(true)
    // 机制保留验证：直接构造超 64 位计数器仍被 counterToBytes 拦（hotp.ts:55，app.ts:738 try 内）
    let msg = ''
    try {
      counterToBytes(2n ** 64n)
    } catch (err) {
      msg = (err as Error).message
    }
    expect(msg).toContain('64 位')
  })
})

// ─────────────────────────────────────── B2: validatePayload 对抗性条目

describe('B2 validatePayload 对抗性条目', () => {
  it('200 字符 issuer/account/note 原样接受不截断', () => {
    const long = 'A'.repeat(200)
    const cjk = '测'.repeat(200)
    const res = validatePayload(payloadWith([entry({ issuer: long, accountName: cjk, note: long + cjk })]))
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.payload.entries[0]!.issuer).toHaveLength(200)
      expect(res.payload.entries[0]!.accountName).toHaveLength(200)
      expect(res.payload.entries[0]!.note).toHaveLength(400)
    }
  })

  it('emoji 与中日韩混排接受且往返无损', () => {
    const mixed = 'GitHub🔐 谷歌google-谷歌 wiki/维基 org·組織 🚀🇨🇳 mixedörter 🇯🇵日本'
    const res = validatePayload(payloadWith([entry({ issuer: mixed, accountName: '账户😀acct', note: mixed })]))
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.payload.entries[0]!.issuer).toBe(mixed)
      expect(res.payload.entries[0]!.accountName).toBe('账户😀acct')
      expect(res.payload.entries[0]!.note).toBe(mixed)
    }
  })

  it('修复后（缺陷1）：重复 id 被点名拒绝，报出后一条的序号；空 id 不参与查重、自动生成', () => {
    const res = validatePayload(payloadWith([entry({ id: 'dup' }), entry({ id: 'dup', issuer: 'Other' })]))
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.errors.some((e) => e.includes('id「dup」') && e.includes('重复'))).toBe(true)
      expect(res.errors.some((e) => e.startsWith('第 2 条'))).toBe(true)
    }
    // 空 id 不参与查重：自动生成且不与显式 id 撞车
    const ok = validatePayload(payloadWith([entry({ id: '' }), entry({ id: 'a1' })]))
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.payload.entries[0]!.id).not.toBe('')
      expect(ok.payload.entries[0]!.id).not.toBe('a1')
    }
    // 三连重复：第 2、3 条都被点名
    const tri = validatePayload(payloadWith([entry({ id: 'dup' }), entry({ id: 'dup' }), entry({ id: 'dup' })]))
    expect(tri.ok).toBe(false)
    if (!tri.ok) expect(tri.errors.filter((e) => e.includes('重复')).length).toBe(2)
  })

  it('1000 条 entries 全部通过，耗时受控', () => {
    const many = Array.from({ length: 1000 }, (_, i) => entry({ id: `e${i}`, issuer: `S${i}` }))
    const t0 = performance.now()
    const res = validatePayload(payloadWith(many))
    const ms = performance.now() - t0
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.payload.entries).toHaveLength(1000)
    console.log(`  1000 条校验耗时 ${ms.toFixed(1)}ms`)
    expect(ms).toBeLessThan(3000)
  })

  it('epoch 极值：有限值全部放行（出码时再退化为 —）', () => {
    for (const epoch of [1e15, -1e15, 1e308, -1e308]) {
      const res = validatePayload(payloadWith([entry({ epoch })]))
      expect(res.ok, `epoch=${epoch} 应被放行`).toBe(true)
      if (res.ok) expect(res.payload.entries[0]!.epoch).toBe(epoch)
    }
    // Infinity 不算有限 → 取默认 0
    const inf = validatePayload(payloadWith([entry({ epoch: Number.POSITIVE_INFINITY })]))
    expect(inf.ok).toBe(true)
    if (inf.ok) expect(inf.payload.entries[0]!.epoch).toBe(0)
  })

  it('digits 越界（4/9/6.5）逐条拒绝并报第几条；Infinity 按「缺失」归位默认 6', () => {
    for (const digits of [4, 9, 6.5]) {
      const res = validatePayload(payloadWith([entry({ digits })]))
      expect(res.ok, `digits=${digits} 应被拒`).toBe(false)
      if (!res.ok) {
        expect(res.errors.some((e) => e.includes('位数非法'))).toBe(true)
        expect(res.errors.some((e) => e.startsWith('第 1 条'))).toBe(true)
      }
    }
    // num() 把非有限值当缺失 → 默认 6（JSON 文件里本来就写不进 Infinity，仅内存路径会遇到）
    const inf = validatePayload(payloadWith([entry({ digits: Number.POSITIVE_INFINITY })]))
    expect(inf.ok).toBe(true)
    if (inf.ok) expect(inf.payload.entries[0]!.digits).toBe(6)
    // 缺 digits → 默认 6
    const raw = payloadWith([{ ...entry(), digits: undefined }])
    const res = validatePayload(raw)
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.payload.entries[0]!.digits).toBe(6)
  })

  it('period 越界（0/负数/小数）逐条拒绝；Infinity 按「缺失」归位默认 30', () => {
    for (const period of [0, -30, 1.5]) {
      const res = validatePayload(payloadWith([entry({ period })]))
      expect(res.ok, `period=${period} 应被拒`).toBe(false)
      if (!res.ok) expect(res.errors.some((e) => e.includes('period 非法'))).toBe(true)
    }
    const inf = validatePayload(payloadWith([entry({ period: Number.POSITIVE_INFINITY })]))
    expect(inf.ok).toBe(true)
    if (inf.ok) expect(inf.payload.entries[0]!.period).toBe(30)
  })

  it('secret 含小写与空格：解码宽容，规范化为大写；存储值保留空格（观察项）', () => {
    const res = validatePayload(payloadWith([entry({ secretBase32: ' gezdgnbvgy3tqojq gezdgnbvgy3tqojq ' })]))
    expect(res.ok).toBe(true)
    if (res.ok) {
      // toUpperCase 在 schema.ts:142 先做；空格不被剥离（decodeTotpSecret 只在解码时宽容）
      expect(res.payload.entries[0]!.secretBase32).toBe(' GEZDGNBVGY3TQOJQ GEZDGNBVGY3TQOJQ ')
      // 出码解码路径仍能解（normalizeBase32 剥空白）
    }
  })

  it('payload 级 format/version 畸形明确报错', () => {
    const badFormat = validatePayload(payloadWith([entry()], { format: 'other' }))
    expect(badFormat.ok).toBe(false)
    if (!badFormat.ok) expect(badFormat.errors.some((e) => e.includes('format 异常'))).toBe(true)

    const v2 = validatePayload(payloadWith([entry()], { version: 2 }))
    expect(v2.ok).toBe(false)
    if (!v2.ok) expect(v2.errors.some((e) => e.includes('暂不支持的版本'))).toBe(true)

    const noEntries = validatePayload(payloadWith('not-an-array'))
    expect(noEntries.ok).toBe(false)
    if (!noEntries.ok) expect(noEntries.errors.some((e) => e.includes('entries 不是数组'))).toBe(true)
  })

  it('非对象条目 / 无效密钥 / 未知算法：报第几条而不是白屏', () => {
    const res = validatePayload(payloadWith([entry(), 42, 'x', entry({ secretBase32: '小写不行abc' }), entry({ algo: 'MD5' as unknown as HotpAlgo })]))
    expect(res.ok).toBe(false)
    if (!res.ok) {
      const joined = res.errors.join(' | ')
      expect(joined).toContain('第 2 条不是对象')
      expect(joined).toContain('第 3 条不是对象')
      expect(joined).toContain('第 4 条密钥无效')
      expect(joined).toContain('不支持的算法')
    }
  })

  it('settings 畸形值全部归位（autoLock 负数、theme 未知、servers 全空）', () => {
    const res = validatePayload({
      ...payloadWith([entry()]),
      settings: { autoLockSeconds: -5, theme: 'nord', sntpServers: ['', '   '], clipboardClearMs: -1 },
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.payload.settings.autoLockSeconds).toBe(0) // max(0, round(-5))
      expect(res.payload.settings.theme).toBe('light') // 0.4.0 起非法 theme 回落 light
      expect(res.payload.settings.sntpServers.length).toBeGreaterThan(0) // 回默认表
      expect(res.payload.settings.clipboardClearMs).toBe(0)
    }
  })
})

// ─────────────────────────────────────── B3: memory 后端与上述输入的交互

describe('B3 memory 后端：write 被拒后原数据不变', () => {
  it('拒写坏 payload 后，read/dump 与拒写前逐字节相同', async () => {
    const seed = createEmptyPayload()
    seed.entries.push(makeEntry({ issuer: '原始条目', accountName: 'keep@example.com', secretBase32: SEC }))
    const b = createMemoryBackend()
    await b.init('主口令测试用', seed)
    const before = await b.read()
    const beforeDump = JSON.stringify(b.dump())

    // 对抗 payload：digits 越界的一条
    const bad = JSON.parse(JSON.stringify(before)) as VaultPayload
    bad.entries.push({ ...bad.entries[0]!, id: 'bad', digits: 9 })
    await expect(b.write(bad)).rejects.toThrow()
    try {
      await b.write(bad)
    } catch (err) {
      const kind = (err as { unlockKind?: string }).unlockKind
      expect(['corrupt', 'failed']).toContain(kind)
    }

    const after = await b.read()
    expect(JSON.stringify(after)).toBe(beforeDump)
    expect(after.entries).toHaveLength(1)
    expect(after.entries[0]!.issuer).toBe('原始条目')
    // 未同步的坏 payload 没有泄漏进存储
    expect(b.dump()!.entries.some((e) => e.id === 'bad')).toBe(false)
  })

  it('锁着时 write 抛 locked（missing kind），数据不动', async () => {
    const b = createMemoryBackend()
    await b.init('主口令测试用')
    await b.lock()
    const snap = JSON.stringify(b.dump())
    await expect(b.write(createEmptyPayload())).rejects.toThrow('vault locked')
    expect(JSON.stringify(b.dump())).toBe(snap)
  })

  it('修复后：后端层同样拒绝重复 id，且拒写后原数据不变', async () => {
    const b = createMemoryBackend()
    await b.init('主口令测试用')
    const seed = createEmptyPayload()
    seed.entries.push(makeEntry({ issuer: '原始条目', accountName: 'keep@example.com', secretBase32: SEC }))
    await b.write(seed)
    const snap = JSON.stringify(b.dump())
    const bad = createEmptyPayload()
    bad.entries.push(entry({ id: 'dup' }), entry({ id: 'dup', issuer: 'Other' }))
    await expect(b.write(bad)).rejects.toThrow()
    expect(JSON.stringify(b.dump())).toBe(snap)
  })

  it('init 已存在 / 空口令：明确失败，不覆盖', async () => {
    const b = createMemoryBackend()
    await b.init('主口令测试用')
    await expect(b.init('另口令', createEmptyPayload())).rejects.toThrow('vault already exists')
    expect(b.dump()!.entries).toHaveLength(0)
  })
})
