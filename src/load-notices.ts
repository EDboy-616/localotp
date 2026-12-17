let pending: string[] = []

export function pushLoadNotices(items: readonly string[]): void {
  if (items.length > 0) pending.push(...items)
}

export function takeLoadNotices(): string[] {
  const out = pending
  pending = []
  return out
}
