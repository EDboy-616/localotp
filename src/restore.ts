import { createEmptyPayload, type VaultPayload } from './core/schema.js'
import type { VaultStatus } from './core/vault.js'

/** 快照提供条目；当前库提供本机设置。首次恢复直接采用出厂设置。 */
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
  return { ...(destination ?? createEmptyPayload(now)), entries: snapshot.entries, updatedAt: now }
}
