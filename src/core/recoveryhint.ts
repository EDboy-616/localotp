/**
 * 恢复码缺口提醒 —— 纯判定内核（v1.1 第 4 项）。
 *
 * 口径：下列 issuer 命中「通常随 2FA 发放恢复码（备份码）」的站点。这类站点丢了种子
 * 又没把恢复码存好，就可能被锁在账号门外 —— 只有种子没有恢复码 = 单点。
 *
 * 边界（诚实口径，改行为先改这里）：
 * - 这是**启发式清单**，不是站点数据库：误报代价 = 一行提示，漏报 = 少提醒，改一行常量即修。
 *   清单按「公开文档写明随 2FA 发放备份码/恢复码」的公开事实取材，不是逐站点实测。
 * - 判定只看 issuer 文本（trim + lowercase 后**子串**包含，清单词是 key 的子串才算命中）：
 *   'GitHub LLC' / 'github.com' / 'Google Cloud' 这类书写变体都命中；'git' 这类比清单词
 *   更短的串不命中。不看条目内容 —— 本应用不存恢复码本体，无从判「有没有存」，
 *   提醒是否成立由用户自己判断。
 * - 空 issuer 永不命中（未命名条目不轰炸）。
 *
 * 铁律②：本文件零平台 API、零随机、零时钟 —— 纯字符串判定。
 */

/**
 * 小写 issuer 子串清单。初版提案（按计划的口径）：随 2FA 发放恢复码、丢了种子又没存
 * 恢复码会被锁在门外的站点。增删改一行即生效；保持全小写、无重复（tests/recoveryhint.test.ts
 * 有常量卫生断言钉住）。
 */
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

/**
 * 提示文案（导入预览行尾与录入表单共用）：讲事实不吓人，对齐「晨光纸白」语气 ——
 * 说清楚机制（通常随 2FA 发放恢复码）与后果（丢了种子又没存恢复码可能被锁在门外），
 * 不用感叹号、不堆恐吓词。
 */
export const RECOVERY_HINT_TEXT =
  '该站点通常随 2FA 发放恢复码（备份码）——把它存好；丢了种子又没存恢复码，可能被锁在门外'

/** 该 issuer 是否命中恢复码提醒清单（大小写与首尾空白不敏感；空串永不命中）。 */
export function needsRecoveryHint(issuer: string): boolean {
  const key = issuer.trim().toLowerCase()
  if (key === '') return false
  return RECOVERY_HINT_ISSUERS.some((k) => key.includes(k))
}
