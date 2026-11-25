/**
 * VaultBackend 契约测试 —— 跑在内存实现上。
 * P3 的 Tauri 后端必须通过**完全相同**的一组断言（换掉 createBackend 即可复用本文件），
 * 这样「加密在后端、语义在前端」的边界不会因为换实现而漂移。
 */
import { describe, expect, it } from 'vitest'

import { createEmptyPayload, makeEntry } from '../src/core/schema.js'
import { createMemoryBackend, createMemorySidecar, unlockErrorKind, type VaultBackend } from '../src/core/vault.js'

const LONG = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
const makeBackend = (): VaultBackend => createMemoryBackend()

const kindOf = async (p: Promise<unknown>): Promise<string> =>
  p.then(() => 'no-error', (err: unknown) => unlockErrorKind(err))

describe('首启（用户要求：里面不包含任何东西）', () => {
  it('空目录状态下 status.exists = false', async () => {
    expect(await makeBackend().status()).toEqual({ exists: false, state: 'absent', formatVersion: null, protection: 'device', deviceAvailable: true })
  })

  it('init 之后是零条目库', async () => {
    const b = makeBackend()
    await b.init('correct horse')
    const p = await b.read()
    expect(p.entries).toEqual([])
    expect(p.version).toBe(1)
  })

  it('已存在时 init 绝不静默覆盖', async () => {
    const b = makeBackend()
    await b.init('pw1')
    await expect(b.init('pw2')).rejects.toThrow(/already exists/)
    expect(await b.status()).toEqual({ exists: true, state: 'unlocked', formatVersion: 1, protection: 'password', deviceAvailable: true })
    await b.lock()
    expect(await b.status()).toEqual({ exists: true, state: 'locked', formatVersion: 1, protection: 'password', deviceAvailable: true })
  })

  it('空主口令被拒（不给「无口令库」留后门）', async () => {
    await expect(makeBackend().init('')).rejects.toThrow(/empty master/)
  })
})

describe('口令', () => {
  it('错口令 → bad-key（不是崩、不是给个空库）', async () => {
    const b = makeBackend()
    await b.init('right')
    expect(await kindOf(b.unlock('wrong'))).toBe('bad-key')
  })

  it('对口令 → 拿到负载', async () => {
    const b = makeBackend()
    await b.init('right')
    const p = await b.unlock('right')
    expect(p.entries).toEqual([])
  })

  it('改口令需要旧口令；改完旧口令失效', async () => {
    const b = makeBackend()
    await b.init('old')
    expect(await kindOf(b.changeMaster('nope', 'new'))).toBe('bad-key')
    await b.changeMaster('old', 'new')
    expect(await kindOf(b.unlock('old'))).toBe('bad-key')
    await expect(b.unlock('new')).resolves.toBeTruthy()
  })
})

describe('锁', () => {
  it('lock 之后 read 失败，unlock 之后恢复', async () => {
    const b = makeBackend()
    await b.init('pw')
    await b.write({ ...createEmptyPayload(), entries: [makeEntry({ secretBase32: LONG, issuer: 'GitHub' })] })
    await b.lock()
    expect(await kindOf(b.read())).toBe('missing')
    const p = await b.unlock('pw')
    expect(p.entries).toHaveLength(1)
  })

  it('未落库时 unlock → missing', async () => {
    expect(await kindOf(makeBackend().unlock('x'))).toBe('missing')
  })
})

describe('写入', () => {
  it('拒绝非法负载而不是写坏库', async () => {
    const b = makeBackend()
    await b.init('pw')
    expect(await kindOf(b.write({ ...createEmptyPayload(), entries: [{ nope: 1 } as never] }))).toBe('corrupt')
    expect((await b.read()).entries).toEqual([])
  })

  it('重复 id 的负载同样被拒（schema 唯一性口径在后端生效，拒写后原数据不变）', async () => {
    const b = makeBackend()
    await b.init('pw')
    const kept = makeEntry({ secretBase32: LONG, issuer: 'GitHub', accountName: 'a@b.c' })
    const seed = createEmptyPayload()
    seed.entries = [kept]
    await b.write(seed)
    const dup = createEmptyPayload()
    dup.entries = [{ ...kept }, { ...kept, issuer: 'Other' }]
    dup.entries[1]!.id = dup.entries[0]!.id
    expect(await kindOf(b.write(dup))).toBe('corrupt')
    const after = await b.read()
    expect(after.entries).toHaveLength(1)
    expect(after.entries[0]!.issuer).toBe('GitHub')
  })

  it('写入后读回等价，且返回的是副本（外部改动不影响库内）', async () => {
    const b = makeBackend()
    await b.init('pw')
    const p = createEmptyPayload()
    p.entries = [makeEntry({ secretBase32: LONG, issuer: 'GitHub', accountName: 'EDboy-616' })]
    await b.write(p)
    p.entries[0]!.issuer = 'MUTATED'
    const back = await b.read()
    expect(back.entries[0]!.issuer).toBe('GitHub')
    expect(back.entries[0]!.secretBase32).toBe(LONG)
  })

  it('内存后端 dump 出的条目就是写入的条目（P3 换 Rust 后端后本条改为断言密文不含明文 Base32）', async () => {
    const b = createMemoryBackend()
    await b.init('pw')
    await b.write({ ...createEmptyPayload(), entries: [makeEntry({ secretBase32: LONG })] })
    expect(b.dump()!.entries[0]!.secretBase32).toBe(LONG)
  })
})

describe('首保存候选负载与恢复码契约', () => {
  it('init(master, candidate) 立即解锁、克隆采用候选且恢复码保留，不需要再 unlock', async () => {
    const b = makeBackend()
    const candidate = createEmptyPayload(123)
    candidate.entries = [makeEntry({ secretBase32: LONG, issuer: 'Example', recoveryCodes: 'AbC-0001\nXyZ-0002' }, 123)]
    const expected = structuredClone(candidate)
    await b.init('pw', candidate)
    candidate.entries[0]!.issuer = 'MUTATED'
    candidate.entries[0]!.recoveryCodes = 'MUTATED'
    expect(await b.status()).toEqual({ exists: true, state: 'unlocked', formatVersion: 1, protection: 'password', deviceAvailable: true })
    expect(await b.read()).toEqual(expected)
    expect((await b.read()).entries[0]!.recoveryCodes).toBe('AbC-0001\nXyZ-0002')
  })

  it('恢复码随 write 写回并在 lock/unlock 后保留', async () => {
    const b = makeBackend()
    await b.init('pw')
    const p = createEmptyPayload()
    p.entries = [makeEntry({ secretBase32: LONG, recoveryCodes: 'AbC-0001\nXyZ-0002' })]
    await b.write(p)
    await b.lock()
    const back = await b.unlock('pw')
    expect(back.entries[0]!.recoveryCodes).toBe('AbC-0001\nXyZ-0002')
  })

  it('非法 recoveryCodes 的 init/write 被拒，原数据不变且错误不回显值', async () => {
    const b = makeBackend()
    const invalid = createEmptyPayload()
    invalid.entries = [{ ...makeEntry({ secretBase32: LONG }), recoveryCodes: null } as never]
    const rejected = await kindOf(b.init('pw', invalid))
    expect(rejected).toBe('corrupt')
    expect((await b.status()).exists).toBe(false)

    await b.init('pw')
    const kept = createEmptyPayload()
    kept.entries = [makeEntry({ secretBase32: LONG, recoveryCodes: 'AbC-0001' })]
    await b.write(kept)
    const changed = structuredClone(kept)
    changed.entries[0]!.recoveryCodes = ['AbC-0001'] as never
    const message = await b.write(changed).then(() => '', (err: unknown) => String((err as Error).message))
    expect(message).toContain('第 1 条恢复码类型异常')
    expect(message).not.toContain('AbC-0001')
    expect((await b.read()).entries[0]!.recoveryCodes).toBe('AbC-0001')
  })
})

describe('clock.json 侧袋', () => {
  it('初始为 null，写入后读回', async () => {
    const s = createMemorySidecar()
    expect(await s.loadClock()).toEqual({ raw: null })
    await s.saveClock('{"version":1}')
    expect((await s.loadClock()).raw).toBe('{"version":1}')
  })
})

describe('Windows 设备保护与可选应用锁的契约', () => {
  it('设备库可以重开；开锁后必须用主口令；验证后移除锁才可再次自动打开', async () => {
    const b = makeBackend()
    const payload = createEmptyPayload(123)
    payload.entries = [makeEntry({ secretBase32: LONG, recoveryCodes: 'Public recovery fixture' }, 123)]
    await b.initDevice(payload)
    await expect(b.initDevice(createEmptyPayload())).rejects.toThrow()
    await b.lock()
    expect(await b.unlockDevice()).toEqual(payload)
    await b.enableAppLock('test-lock-phrase')
    await b.lock()
    await expect(b.unlockDevice()).rejects.toThrow()
    await expect(b.disableAppLock('test-lock-phrase')).rejects.toThrow()
    expect(await b.unlock('test-lock-phrase')).toEqual(payload)
    await expect(b.disableAppLock('wrong')).rejects.toThrow()
    expect((await b.status()).protection).toBe('password')
    await b.disableAppLock('test-lock-phrase')
    await b.lock()
    expect(await b.unlockDevice()).toEqual(payload)
    expect((await b.status()).protection).toBe('device')
  })
})
