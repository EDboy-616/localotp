export const RECOVERY_HINT_ISSUERS: readonly string[] = [
  'github',
  'gitlab',
  'bitbucket',
  'npm',
  'google',
  'microsoft',
  'apple',
  'amazon',
  'aws',
  'discord',
  'cloudflare',
  'stripe',
  'binance',
  'coinbase',
  'kraken',
]

export const RECOVERY_HINT_TEXT =
  '该站点通常随 2FA 发放恢复码（备份码）——把它存好；丢了种子又没存恢复码，可能被锁在门外'

export function needsRecoveryHint(issuer: string): boolean {
  const key = issuer.trim().toLowerCase()
  if (key === '') return false
  return RECOVERY_HINT_ISSUERS.some((k) => key.includes(k))
}
