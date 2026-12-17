import type { ImportCandidate } from './aegis.js'
import { migrationCandidates } from './import.js'
import { decodeMigrationUri, type MigrationRawEntry } from './migration.js'
import { parseOtpauthUri } from './otpauth.js'

export function candidatesFromQrTexts(texts: readonly string[]): { candidates: ImportCandidate[]; notes: string[] } {
  const notes: string[] = []
  const allRaws: MigrationRawEntry[] = []

  const slots: (ImportCandidate[] | null)[] = texts.map(() => null)

  const rawSlots = new Map<number, { start: number; count: number }>()

  const batchClaims = new Map<number, { size: number; seen: number }>()

  texts.forEach((text, i) => {
    const at = `第 ${i + 1} 枚二维码`
    const trimmed = text.trim()

    if (/^otpauth-migration:\/\//i.test(trimmed)) {
      const dec = decodeMigrationUri(trimmed)
      if (!dec.ok) {
        slots[i] = [{ ok: false, label: at, reason: `迁移链接解不开：${dec.error}` }]
        return
      }
      rawSlots.set(i, { start: allRaws.length, count: dec.entries.length })
      allRaws.push(...dec.entries)
      dec.warnings.forEach((w) => notes.push(`${at}：${w}`))
      const claim = batchClaims.get(dec.batch.id)
      batchClaims.set(dec.batch.id, {
        size: Math.max(claim?.size ?? dec.batch.size, dec.batch.size),
        seen: (claim?.seen ?? 0) + 1,
      })
      return
    }

    if (/^otpauth:\/\//i.test(trimmed)) {
      const parsed = parseOtpauthUri(trimmed)
      if (!parsed.ok) {
        slots[i] = [{ ok: false, label: at, reason: parsed.hint ? `${parsed.error}（${parsed.hint}）` : parsed.error }]
        return
      }
      parsed.uri.warnings.forEach((w) => notes.push(`${at}：${w}`))
      slots[i] = [
        {
          ok: true,
          label: parsed.uri.displayName,
          draft: {
            issuer: parsed.uri.issuer ?? '',
            accountName: parsed.uri.accountName,
            secretBase32: parsed.uri.secretBase32,
            algo: parsed.uri.algo,
            digits: parsed.uri.digits,
            period: parsed.uri.period,
            epoch: parsed.uri.epoch,
          },
        },
      ]
      return
    }

    slots[i] = [
      {
        ok: false,
        label: at,
        reason: '不是 otpauth:// 链接，也不是 otpauth-migration:// 迁移链接，无法识别',
      },
    ]
  })

  const candidates: ImportCandidate[] = []

  for (const [, claim] of batchClaims) {
    if (claim.size > 1 && claim.seen < claim.size) {
      notes.push(
        `迁移批次声明共 ${claim.size} 张，本次只收到 ${claim.seen} 张：其余几张请一并提供，已收到的条目会照常解析并入`,
      )
    }
  }
  if (allRaws.length > 0) {
    const built = migrationCandidates(allRaws)

    let cursor = 0
    slots.forEach((slot, i) => {
      const raw = rawSlots.get(i)
      if (raw) {
        candidates.push(...built.candidates.slice(cursor, cursor + raw.count))
        cursor += raw.count
        return
      }
      if (slot) candidates.push(...slot)
    })
    notes.push(...built.notes)
  } else {
    slots.forEach((slot) => {
      if (slot) candidates.push(...slot)
    })
  }
  return { candidates, notes }
}
