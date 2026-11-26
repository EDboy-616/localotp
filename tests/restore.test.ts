import { describe, expect, it } from 'vitest'
import { createEmptyPayload, makeEntry } from '../src/core/schema.js'
import type { VaultStatus } from '../src/core/vault.js'
import { prepareSnapshotRestore } from '../src/restore.js'

// 条目仅使用 RFC 6238 附录 B 的 SHA-1 公开种子，恢复码为合成标记。
const snapshot = createEmptyPayload(100)
snapshot.settings.lockOnBlur = false
snapshot.settings.autostartEnabled = true
snapshot.entries.push(makeEntry({
  issuer: 'Example', accountName: 'example',
  secretBase32: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', recoveryCodes: 'test-recovery',
}))
const absent: VaultStatus = { exists: false, state: 'absent', formatVersion: null, escapeAvailable: false, orphanDeviceKey: false }
const unlocked: VaultStatus = { exists: true, state: 'unlocked', formatVersion: 1, escapeAvailable: false, orphanDeviceKey: false }

describe('恢复完整快照', () => {
  it('首次恢复保留全部条目字段，本机采用默认设置与建库时间', () => {
    const result = prepareSnapshotRestore(snapshot, null, absent, 300)
    expect(result).toEqual({ ...createEmptyPayload(300), entries: snapshot.entries })
  })

  it('替换已有库全部条目时保留本机设置与建库时间', () => {
    const destination = createEmptyPayload(200)
    destination.settings.theme = 'dark'
    destination.entries.push({ ...snapshot.entries[0]!, id: 'obsolete' })
    const result = prepareSnapshotRestore(snapshot, destination, unlocked, 300)
    expect(result).toEqual({ ...destination, entries: snapshot.entries, updatedAt: 300 })
    expect(destination.entries[0]?.id).toBe('obsolete')
  })

  it('恢复前本机已被其他实例建库、库已消失或上锁时，拒绝改变写入方式', () => {
    const destination = createEmptyPayload()
    expect(() => prepareSnapshotRestore(snapshot, null, unlocked)).toThrow()
    expect(() => prepareSnapshotRestore(snapshot, destination, absent)).toThrow()
    expect(() => prepareSnapshotRestore(snapshot, destination, { ...unlocked, state: 'locked' })).toThrow()
    expect(() => prepareSnapshotRestore(snapshot, destination, { ...unlocked, state: undefined })).toThrow()
  })

  it('新库接回快照里的草稿，已有库只保留自己的草稿', () => {
    const draft = { issuer: 'unfinished', accountName: '', secret: '', recoveryCodes: '' }
    const withDraft = { ...snapshot, accountDraft: draft }
    const fresh = prepareSnapshotRestore(withDraft, null, absent)
    expect(fresh.accountDraft).toEqual(draft)
    expect(fresh.entries).toEqual(snapshot.entries)
    const local = { ...createEmptyPayload(), accountDraft: { ...draft, issuer: 'local' } }
    expect(prepareSnapshotRestore(withDraft, local, unlocked).accountDraft).toEqual(local.accountDraft)
    expect(prepareSnapshotRestore(snapshot, local, unlocked).accountDraft).toEqual(local.accountDraft)
    expect(prepareSnapshotRestore(withDraft, createEmptyPayload(), unlocked)).not.toHaveProperty('accountDraft')
  })
})
