export type PersistBlockReason = 'no-session' | 'changing-protection' | 'restoring' | 'in-flight'

export interface PersistBlockInput {
  hasPayload: boolean
  viewApp: boolean
  changingProtection: boolean
  restoring: boolean
  writesInFlight: boolean
}

export function persistBlockReason(i: PersistBlockInput): PersistBlockReason | null {
  if (!i.hasPayload || !i.viewApp) return 'no-session'
  if (i.changingProtection) return 'changing-protection'
  if (i.restoring) return 'restoring'
  if (i.writesInFlight) return 'in-flight'
  return null
}

export function persistBlockResult(reason: PersistBlockReason): 'busy' | 'failed' {
  return reason === 'no-session' ? 'failed' : 'busy'
}
