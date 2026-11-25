import { createEmptyPayload, type VaultPayload } from './core/schema.js'
import type { VaultStatus } from './core/vault.js'

/** 条目取自快照；新库接回快照里的草稿，已有库保留自己的草稿和设置。 */
export function prepareSnapshotRestore(
  snapshot: VaultPayload,
  destination: VaultPayload | null,
  status: VaultStatus,
  now = Date.now(),
): VaultPayload {
  const ready = destination
    ? status.exists && status.state === 'unlocked'
    : !status.exists && status.state === 'absent'
  if (!ready) throw new Error('本机保管库状态已改变，请重新打开程序，确认当前库后再恢复。')
  const local = destination ?? createEmptyPayload(now)
  return {
    ...local,
    ...(!destination && snapshot.accountDraft && { accountDraft: { ...snapshot.accountDraft } }),
    entries: snapshot.entries,
    updatedAt: now,
  }
}
