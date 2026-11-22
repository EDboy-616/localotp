/**
 * 二维码识别 → 导入候选 的路由内核（v1.1 第 2 项）。
 *
 * 输入是识别出的每一枚二维码文本（src/qrdecode.ts 的 wasm 解码输出），本文件只做「路由」：
 * - `otpauth-migration://` 开头 → decodeMigrationUri，原始条目合并后走一次 migrationCandidates
 *   （与迁移粘贴路径 showMigrationInput 同口径）；
 * - `otpauth://` 开头 → parseOtpauthUri（HOTP / Steam / 坏参数已有逐条拒绝口径）；
 * - 其它文本 → ok:false 逐条点名，理由明说「不是 otpauth 链接」，整批不抛异常。
 * 输出与 parseAegisEntries / migrationCandidates 同形（{candidates, notes}），直接喂
 * finishImportParse → planImport：查重键 / 逐条拒绝 / 知悉语义全部复用既有导入流，不另起一套。
 *
 * 边界纪律（与 src/core 同口径）：
 * - 纯 TS：不 import 任何平台 API，零时钟零随机数（条目 id / 时间戳由 planImport → makeEntry 注入）。
 * - 报错文案只给位置（「第 N 枚二维码」）与原因，**不回显链接原文**（内容里就是未加密种子）——
 *   parseOtpauthUri / decodeMigrationUri 的错误本就不回显，本文件自拼的文案同理。
 * - 文本顺序保持：候选按输入文本的出现顺序排列（迁移链接占位后回填 —— migrationCandidates
 *   与原始条目一一对应，见下方实现注记）。
 * - 纯函数：无模块级可变状态，同输入恒同输出。
 */

import type { ImportCandidate } from './aegis.js'
import { migrationCandidates } from './import.js'
import { decodeMigrationUri, type MigrationRawEntry } from './migration.js'
import { parseOtpauthUri } from './otpauth.js'

export function candidatesFromQrTexts(texts: readonly string[]): { candidates: ImportCandidate[]; notes: string[] } {
  const notes: string[] = []
  const allRaws: MigrationRawEntry[] = []
  /**
   * 每枚文本的直接候选；迁移链接文本记 null（占位），解出的原始条目先合并，循环结束只调
   * 一次 migrationCandidates —— 与迁移粘贴路径同口径，也避免「迁移格式不含备注与置顶」
   * 这类固定注记随链接数量重复出现。
   */
  const slots: (ImportCandidate[] | null)[] = texts.map(() => null)
  /** 迁移链接文本的位置登记：第 i 枚二维码占用合并结果的 [start, start+count) 段。 */
  const rawSlots = new Map<number, { start: number; count: number }>()
  /**
   * 批次完整性登记：batch_id → 声明张数（同 id 异形声明取较大者）+ 本次实际收到的张数。
   * 多选整批提供（GA 分批导出的真实形态）时不产生任何注记；只有缺张才在循环后逐批点名 ——
   * 绝不逐枚重复一句「只收到一张」，那在用户把整批都给全时与事实相反。
   */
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
  // 批次缺张逐批点名（放在逐枚告警之后、migrationCandidates 固定注记之前）
  for (const [, claim] of batchClaims) {
    if (claim.size > 1 && claim.seen < claim.size) {
      notes.push(
        `迁移批次声明共 ${claim.size} 张，本次只收到 ${claim.seen} 张：其余几张请一并提供，已收到的条目会照常解析并入`,
      )
    }
  }
  if (allRaws.length > 0) {
    const built = migrationCandidates(allRaws)
    // migrationCandidates 与原始条目一一对应：按登记的（start,count）切回各自文本的位置。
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
