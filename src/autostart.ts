export type AutostartIntent = 'write' | 'skip'

export type AutostartDecision = {

  stored: boolean

  desired: boolean

  pending: boolean | null
}

export function decideAutostartPush(d: AutostartDecision): AutostartIntent {

  if (d.desired !== d.stored) return 'write'

  if (d.pending === d.desired) return 'write'
  return 'skip'
}

export function autostartPendingAfter(d: AutostartDecision, ok: boolean): boolean | null {
  return ok ? null : d.desired
}
