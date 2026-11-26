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
const noDiskRecovery = { escapeAvailable: false, orphanDeviceKey: false, localBackupState: 'none' }

const kindOf = async (p: Promise<unknown>): Promise<string> =>
  p.then(() => 'no-error', (err: unknown) => unlockErrorKind(err))

describe('首启（用户要求：里面不包含任何东西）', () => {
  it('空目录状态下 status.exists = false', async () => {
    expect(await makeBackend().status()).toEqual({ exists: false, state: 'absent', formatVersion: null, protection: 'device', deviceAvailable: true, ...noDiskRecovery })
  })

  it('内存会话没有本机恢复副本', async () => {
    const backend = makeBackend()
    await backend.initDevice(createEmptyPayload())
    expect(await backend.status()).toMatchObject(noDiskRecovery)
    await expect(backend.previewLocalRecovery()).rejects.toThrow('本机备份')
    await expect(backend.restoreLocalRecovery('preview')).rejects.toThrow('本机备份')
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
    expect(await b.status()).toEqual({ exists: true, state: 'unlocked', formatVersion: 1, protection: 'password', deviceAvailable: true, ...noDiskRecovery })
    await b.lock()
    expect(await b.status()).toEqual({ exists: true, state: 'locked', formatVersion: 1, protection: 'password', deviceAvailable: true, ...noDiskRecovery })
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
    expect(await b.status()).toEqual({ exists: true, state: 'unlocked', formatVersion: 1, protection: 'password', deviceAvailable: true, ...noDiskRecovery })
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

/**
 * 存储层 P1（逃生件 vault.escape.lotp）/ P2（孤儿 sidecar 隔离）的**内存侧分界对拍**。
 *
 * 两份契约测试语义一一对应是这个仓库的硬不变量（AGENTS.md「结构上的不变量」），但内存后端不落盘、
 * 没有 vault.device 侧车、也没有任何副本文件，所以这里只能钉**判据的分界**——「什么时候必须拒绝、
 * 什么时候必须报 absent 而不是冒错、失败的切换事务必须留下什么」——而不是钉副本文件本身。
 * 对应不上的条目在本块头注逐条列出，并随交付 notes 转下一轮，不假装覆盖。
 *
 * 对拍的 Rust 侧用例（src-tauri/crates/lotp-store/tests/store_contract.rs，行号本轮实读）：
 * - `device_and_password_first_saves_cannot_replace_one_another`（:1086）→「已提交的库不因保护方式不同而互相替换」
 * - `missing_damaged_or_mismatched_device_credential_never_reinitializes_the_vault`（:891）
 *   与 `an_unreadable_sidecar_beside_a_committed_vault_is_never_quarantined`（:1027）
 *   →「锁定状态不等于『没有库』」+「开锁/关锁的口令判据 fail-closed」
 * - `a_blocked_escape_publish_aborts_the_disable_and_keeps_the_password_vault`（:851）
 *   →「开锁/关锁的口令判据 fail-closed」（事务被拒时必须停在口令保护、负载不动）
 * - `interrupted_device_creation_reuses_only_a_readable_existing_sidecar`（:924）里
 *   「无主库 ⇒ state=absent 且不冒错」那一半 →「没有主库时 status 报 absent」
 * - `each_disable_publishes_a_fresh_escape_generation`（:774）/ `enabling_app_lock_clears_the_escape_copy`（:732）
 *   / `escape_available_only_means_the_copy_is_structurally_intact`（:801）/ `a_stuck_escape_copy_is_reported_unavailable_once_the_vault_uses_a_password`（:750）
 *   / `password_init_quarantines_an_unreadable_orphan…`（:967）/ `a_blocked_quarantine_aborts_init…`（:1002）
 *   / `another_instance_never_sees_a_building_sidecar_as_an_orphan`（:1052）
 *   → 副本、隔离与跨进程锁只在文件后端发生，由 store_contract.rs 验证。内存后端使用相同状态形状，
 *   两个文件状态字段始终为 false。
 */
describe('存储层 P1/P2 的内存侧分界对拍', () => {
  const payloadFixture = (): ReturnType<typeof createEmptyPayload> => {
    const p = createEmptyPayload(123)
    p.entries = [makeEntry({ secretBase32: LONG, issuer: 'GitHub', recoveryCodes: 'AbC-0001' }, 123)]
    return p
  }

  it('已提交的库不因保护方式不同而互相替换（口令库挡住 initDevice，设备库挡住 init）', async () => {
    // 注意：比较必须用**同一个** payload 对象 —— makeEntry 的 id 来自随机 newEntryId，
    // 每次新建 fixture 会让 toEqual 假红（这里钉的是「现实没变」，不是「形状相同」）。
    const passwordFirst = makeBackend()
    const passwordPayload = payloadFixture()
    await passwordFirst.init('first-phrase', passwordPayload)
    await expect(passwordFirst.initDevice(payloadFixture())).rejects.toThrow(/already exists/)
    await passwordFirst.lock()
    expect(await passwordFirst.unlock('first-phrase')).toEqual(passwordPayload)
    expect((await passwordFirst.status()).protection).toBe('password')

    const deviceFirst = makeBackend()
    const devicePayload = payloadFixture()
    await deviceFirst.initDevice(devicePayload)
    await expect(deviceFirst.init('second-phrase', payloadFixture())).rejects.toThrow(/already exists/)
    expect(await deviceFirst.unlockDevice()).toEqual(devicePayload)
    expect((await deviceFirst.status()).protection).toBe('device')
  })

  it('锁定状态不等于「没有库」：locked 时重放建库一律被拒，不给出后门', async () => {
    const b = makeBackend()
    const payload = payloadFixture()
    await b.init('pw', payload)
    await b.lock()
    expect((await b.status()).state).toBe('locked')
    expect((await b.status()).exists).toBe(true)
    await expect(b.init('pw2', payloadFixture())).rejects.toThrow(/already exists/)
    await expect(b.initDevice(payloadFixture())).rejects.toThrow(/already exists/)
    // 被拒的两次重放都没有把库改成别的口令
    expect(await kindOf(b.unlock('pw2'))).toBe('bad-key')
    expect(await b.unlock('pw')).toEqual(payload)
  })

  it('开锁/关锁的口令判据 fail-closed：口令不对不切保护、负载逐字节不动', async () => {
    const b = makeBackend()
    const payload = payloadFixture()
    await b.initDevice(payload)
    await b.enableAppLock('escape-phrase')
    // 错口令关锁 ⇒ 拒绝，且这台机器还受应用口令保护（绝不出现「口令错了但免口令生效」）
    await expect(b.disableAppLock('wrong-phrase')).rejects.toThrow()
    expect((await b.status()).protection).toBe('password')
    await expect(b.unlockDevice()).rejects.toThrow()
    await b.lock()
    expect(await b.unlock('escape-phrase')).toEqual(payload)
  })

  it('对锁的往返不重加密：切换保护方式前后明文负载形状不变', async () => {
    const b = makeBackend()
    const payload = payloadFixture()
    await b.initDevice(payload)
    const before = await b.unlockDevice()
    await b.enableAppLock('escape-phrase')
    await b.disableAppLock('escape-phrase')
    await b.lock()
    expect(await b.unlockDevice()).toEqual(before)
    expect((await b.unlockDevice()).entries[0]?.recoveryCodes).toBe('AbC-0001')
  })

  it('没有主库时 status 报 absent 而不是冒错，且 init / initDevice 都还能正常建库', async () => {
    // P2 改的是 Rust 侧「sidecar 存在但解不开」那条曾经直接冒错的路；内存后端没有 sidecar，
    // 因此这里钉的是同一句结论的另一半：**absent 是可继续的状态，不是错误**。
    const b = makeBackend()
    const s = await b.status()
    expect(s).toMatchObject({ exists: false, state: 'absent' })
    expect(s.formatVersion).toBeNull()

    const viaPassword = makeBackend()
    await viaPassword.init('pw')
    expect((await viaPassword.status()).exists).toBe(true)

    const viaDevice = makeBackend()
    await viaDevice.initDevice(createEmptyPayload())
    expect((await viaDevice.status()).exists).toBe(true)
  })

  it('内存后端报告两项恢复状态，但从不报告本机副本或孤儿密钥', async () => {
    const b = makeBackend()
    expect(await b.status()).toMatchObject(noDiskRecovery)
    await b.initDevice(createEmptyPayload())
    await b.enableAppLock('escape-phrase')
    await b.disableAppLock('escape-phrase')
    await b.lock()
    expect(await b.status()).toMatchObject({ state: 'locked', protection: 'device', ...noDiskRecovery })
  })
})
