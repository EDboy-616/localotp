/**
 * Aegis 备份格式（v1）—— 容器分类、明文 db 解析（→ 导入候选）、明文 db 构造（← 导出）。
 *
 * 【出处】字段级口径全部来自官方 master 源码逐文件核对的材料（ask「Aegis 格式要点」）；行号即官方 master 分支。
 *   - 规范：beemdevelopment/Aegis docs/vault.md（L99 纯 UTF-8 JSON；L142-143 header 双 null 即明文备份；L247-259 entries 字段表）
 *   - 参考解密脚本：docs/decrypt.py（两层 AAD=null：L64/L82；公开测试口令：L7）
 *   - 源码：vault/{VaultFile,Vault,VaultEntry,VaultEntryIcon}.java、vault/slots/{Slot,PasswordSlot}.java、
 *     crypto/{CryptoUtils,CryptParameters}.java、crypto/otp/{OtpInfo,TotpInfo,SteamInfo,MotpInfo,YandexInfo}.java、
 *     encoding/{Base32,Hex}.java、importers/AegisImporter.java、ui/tasks/PasswordSlotDecryptTask.java
 *   - 官方公开测试样例（假数据，可公开核验）：app/src/test/resources/com/beemdevelopment/aegis/importers/
 *     aegis_plain.json（7 条假条目；本仓库 tests/fixtures/aegis_plain.public.json 原样入库）
 *
 * 【决定本文件形状的两个格式事实】
 *   1. v1 vault 没有任何二进制元素：无 magic、无长度字段与字节序、不压缩（官方源码 grep gzip/deflate 为空）。
 *      明文备份与加密备份是**同一种 UTF-8 JSON 文本**（文件首字节就是 `{`，vault.md L99），只差
 *      header.slots 与 header.params 是否**同时**为 null（VaultFile.java:144-147 —— 只 null 一个会走
 *      加密分支而解析失败）。所以本格式没有「错 magic」这回事，等价坏输入是「不是 JSON 的文本」，
 *      由 classifyAegis 挡下。
 *   2. 加密原语不在 core 实现（core 纯净铁律④）：scrypt + 双层 AES-256-GCM 全走 AegisVaultPort 注入
 *      （生产 = Rust lotp-aegis 的 aegis_decrypt/aegis_encrypt 两个 IPC 命令，经 src/platform.ts 接线；
 *      测试 = tests/aegis-node-port.mjs 的 node:crypto 注入实现）。core 与 vault.ts 同一立场：
 *      「加密在后端、语义在前端」，密钥永不过界。
 */

import { decodeTotpSecret, normalizeBase32 } from './base32.js'
import { normalizeAlgo, type HotpAlgo } from './hotp.js'
import type { EntryDraft, TotpEntry } from './schema.js'

// ————————————————————————————————————————————————————————————
// 官方口径常量
// ————————————————————————————————————————————————————————————

/** 顶层容器 version：VaultFile.java:17（`public static final byte VERSION = 1`）；fromJson 对 >1 直接拒绝（VaultFile.java:64-66 —— 官方是硬拒不是兼容读）。 */
const AEGIS_VAULT_VERSION = 1

/** 内层 db.version 的当前写出值：Vault.java:15。官方 fromJson 只挡 >3（Vault.java:60-63）；野外可见 1/2/3（官方明文 fixture 实测就是 1），导入不要求 ==3。 */
const AEGIS_DB_VERSION = 3
const AEGIS_DB_VERSION_MAX = 3

/** 导入受理的 digits 域 = 本应用口径（hotp.ts:24-25 MIN_DIGITS/MAX_DIGITS）。Aegis 自身合法域是 1..10（OtpInfo.java:95-98），比本应用宽 —— 官方 fixture 里就有 digits=7 的条目。 */
const IMPORT_MIN_DIGITS = 6
const IMPORT_MAX_DIGITS = 8

/** 文件级失败的 notes 前缀：candidates 为空时 UI 应把 notes 当错误展示（本函数签名按方案钉死为 {candidates, notes}，无 {ok:false} 通道）。 */
const FATAL = '【无法导入】'

/** 官方条目 uuid 是 v4（VaultEntry.java:80-84）；本应用 newEntryId 的 crypto.randomUUID 分支（schema.ts:76）产出同形，可原样复用。 */
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

// ————————————————————————————————————————————————————————————
// 加密端口（注入接口，core 不实现加密原语）
// ————————————————————————————————————————————————————————————

/**
 * Aegis 加密 vault 的加解密端口 —— 注入形状仿 vault.ts 的 VaultBackend / platform.ts 的 ClockNative
 * （`available` 能力位 + 方法；browser 模式 available=false 且方法抛明确错误，同 ClockNative.probe 契约）。
 * 生产实现 = Rust crate lotp-aegis（platform.ts 接线），测试实现 = tests/aegis-node-port.mjs。
 *
 * Rust 侧必须遵守的口径（ask「格式要点」逐条钉死，出处见行内）：
 * - 容器：顶层 {version:1, header:{slots,params}, db}，UTF-8 JSON 文本；无 magic、无压缩（vault.md L99、VaultFile.java:39-49）。
 *   加密时 db 是 Base64（带填充）密文字符串、**不含 tag**（tag 在 header.params.tag；VaultFile.java:69-73）。
 * - KDF：scrypt N=2^15、r=8、p=1、dkLen=32B，salt=32B 随机（vault.md L49-53；CryptoUtils.java:32-37、113-115）。
 * - 口令取**精确 UTF-8 字节**进 scrypt（CryptoUtils.toBytes，CryptoUtils.java:124-130）。
 * - 双层 AES-256-GCM：key=32B、nonce=12B、tag=16B（CryptoUtils.java:27-30）；tag 从密文尾部**拆出**单独存 JSON
 *   （CryptoUtils.java:75-83，Java doFinal 产出 密文‖tag 后再分离）；两层 AAD=null（decrypt.py:64/82 ——
 *   header 不受认证保护，vault.md L89-91 明说「The rest of the file is not」）。
 * - 编码：slot.salt / slot.key / slot.key_params.{nonce,tag} / header.params.{nonce,tag} 全部**小写 hex**
 *   （Hex.java:21；官方 fixture 实测 salt/key=64 hex、nonce=24 hex、tag=32 hex，2018 首版即 hex）；
 *   仅 db 为带 padding 的标准 Base64。
 * - 槽：type 0x00 Raw / 0x01 Password / 0x02 Biometric（Slot.java:29-31，未知类型官方抛错 Slot.java:149-150）。
 *   Password 槽 = {type, uuid, key, key_params, n, r, p, salt, repaired?, is_backup?}（PasswordSlot.java:35-48；
 *   repaired/is_backup 是 vault.md 未记载但代码会写出的字段，读取用 optBoolean 容缺省，Slot.java:142-143）。
 *   biometric 槽包裹密钥在 Android KeyStore，桌面端永远解不开 —— 跳过（vault.md L188-192）。
 *   官方加密导出可能只含 is_backup=true 的 backup 槽（VaultRepository.java:166-169 + SlotList.java:80-95 的
 *   exportable 裁剪）—— **不要**按 is_backup 过滤槽位；多口令槽逐个尝试。
 * - encryptVault 产物口径：单 PasswordSlot（type=1、is_backup=true、repaired=false）、N=2^15/r=8/p=1。
 * - 错误种类：bad-passphrase（错口令）/ corrupt（结构与认证损坏）/ unsupported（版本、槽型）/ invalid（参数缺失）。
 * - 已知边界：口令以 String 过 IPC 与 vault_unlock 同款（platform.ts 头注释，Tauri 既有边界）；
 *   >64 UTF-8 字节口令且 repaired=false 的 toBytesOld 修复口径（PasswordSlotDecryptTask.java:52-65、
 *   CryptoUtils.java:132-137）**不实现**，解不开时报错文案明说这一限制。
 */
export interface AegisVaultPort {
  /** browser 模式为 false：两个方法都抛明确错误（「浏览器模式没有 Aegis 加解密通道…」），同 ClockNative.probe 契约。 */
  readonly available: boolean
  /** 整份 Aegis 容器文本 + 口令 → 内层 db JSON 文本（{version, entries[, groups]}）。密钥不过界。 */
  decryptVault(fileText: string, passphrase: string): Promise<string>
  /** 内层 db JSON 文本 + 口令 → 整份 Aegis 容器文本。密钥不过界。 */
  encryptVault(dbText: string, passphrase: string): Promise<string>
}

// ————————————————————————————————————————————————————————————
// 容器分类
// ————————————————————————————————————————————————————————————

export type AegisClassify =
  | { ok: true; kind: 'plain' | 'encrypted'; version: number }
  | { ok: false; error: string }

/**
 * 分类整份 Aegis 文件文本。只看结构，不碰 db 内容；明文/加密两分支各自的 db 形状也在这里钉住。
 * 错误文案只报字段与原因，不回拼原始输入（泄密纪律）。
 */
export function classifyAegis(text: string): AegisClassify {
  let root: unknown
  try {
    root = JSON.parse(text)
  } catch {
    // Aegis v1 无 magic（见文件头事实 1）——「错 magic」类坏输入在这里以「不是 JSON」落网
    return { ok: false, error: '文件不是合法 JSON（Aegis v1 是纯 JSON 文本，没有二进制头）' }
  }
  if (typeof root !== 'object' || root === null || Array.isArray(root)) {
    return { ok: false, error: '顶层不是 JSON 对象' }
  }
  const obj = root as Record<string, unknown>

  const version = obj.version
  if (typeof version !== 'number' || !Number.isInteger(version)) {
    return { ok: false, error: '顶层 version 缺失或不是整数' }
  }
  if (version > AEGIS_VAULT_VERSION) {
    return { ok: false, error: `vault 版本 ${version} 不受支持（仅 version ${AEGIS_VAULT_VERSION}；官方对 >1 直接拒绝，VaultFile.java:64-66）` }
  }
  if (version < AEGIS_VAULT_VERSION) {
    return { ok: false, error: `vault 版本 ${version} 非法` }
  }

  const header = obj.header
  if (typeof header !== 'object' || header === null || Array.isArray(header)) {
    return { ok: false, error: 'header 缺失或不是对象' }
  }
  const h = header as Record<string, unknown>
  const slotsNull = h.slots === null
  const paramsNull = h.params === null
  // 明文判定要求 slots 与 params **同时** null（VaultFile.java:144-147）；一 null 一非 null 官方会走加密分支而失败 —— 本应用显式报错，不留歧义。
  if (slotsNull !== paramsNull) {
    return { ok: false, error: 'header.slots 与 header.params 必须同时为 null（明文备份）或同时非 null（加密 vault）' }
  }

  const db = obj.db
  if (slotsNull) {
    // 明文分支：db 是 JSONObject（VaultFile.java:69-73）
    if (typeof db !== 'object' || db === null || Array.isArray(db)) {
      return { ok: false, error: '明文备份的 db 应是 JSON 对象（VaultFile.java:69-73）' }
    }
    return { ok: true, kind: 'plain', version }
  }
  // 加密分支：db 是 Base64 密文字符串（VaultFile.java:69-73）
  if (typeof db !== 'string') {
    return { ok: false, error: '加密 vault 的 db 应是 Base64 密文字符串（VaultFile.java:69-73）' }
  }
  return { ok: true, kind: 'encrypted', version }
}

// ————————————————————————————————————————————————————————————
// 导入：明文 db → 逐条点名的候选
// ————————————————————————————————————————————————————————————

export type ImportCandidate =
  | { ok: true; label: string; draft: EntryDraft }
  | { ok: false; label: string; reason: string }

/** 条目展示名（与 otpauth.ts:116 的 displayName 组装同形）：`issuer (accountName)`，缺一退一，双空退「(未命名)」。 */
function displayLabel(issuer: string, accountName: string): string {
  if (issuer !== '' && accountName !== '') return `${issuer} (${accountName})`
  if (issuer !== '') return issuer
  if (accountName !== '') return accountName
  return '(未命名)'
}

/**
 * 解析内层 db JSON 文本（AegisVaultPort.decryptVault 的输出，或明文文件的 db 序列化文本），
 * 产出逐条点名的导入候选。文件级失败（非 JSON、版本超界、条目列表缺失/为空）表达为
 * candidates = [] + notes 里的「【无法导入】…」条目；条目级失败表达为 ok:false 候选。
 *
 * 拒收清单（方案口径，逐条点名 + 理由，错误文案不含原始输入与种子片段）：
 * hotp / steam / motp / yandex（本应用是纯 TOTP 出码器）、algo=MD5、digits∉{6,7,8}、
 * type 缺失、name 或 issuer 键缺失、totp 缺 info.period/algo/digits、secret 解码失败。
 * 有意比官方严的点：官方对缺 algo/digits 有宽容路径、对非 motp 的 MD5 会**静默改判 SHA1**
 * （OtpInfo.java:117-119）—— 本应用显式点名拒绝，绝不静默改参数。
 * uuid：官方缺失时生成新 uuid（VaultEntry.java:80-84）。EntryDraft 无 uuid 字段（schema.ts 零改动），
 * 条目 id 一律由 planImport/makeEntry 生成 —— 这里仅按官方行为消耗注入点并在 notes 里记录。
 */
export function parseAegisEntries(
  dbText: string,
  inject: { newUuid: () => string },
): { candidates: ImportCandidate[]; notes: string[] } {
  const notes: string[] = []

  let root: unknown
  try {
    root = JSON.parse(dbText)
  } catch {
    return { candidates: [], notes: [`${FATAL}内层 db 不是合法 JSON`] }
  }
  if (typeof root !== 'object' || root === null || Array.isArray(root)) {
    return { candidates: [], notes: [`${FATAL}内层 db 不是 JSON 对象`] }
  }
  const db = root as Record<string, unknown>

  const dbVersion = db.version
  if (typeof dbVersion !== 'number' || !Number.isInteger(dbVersion)) {
    return { candidates: [], notes: [`${FATAL}db.version 缺失或不是整数`] }
  }
  if (dbVersion > AEGIS_DB_VERSION_MAX) {
    return { candidates: [], notes: [`${FATAL}db.version ${dbVersion} 超出支持范围（1–${AEGIS_DB_VERSION_MAX}，Vault.java:60-63）`] }
  }
  // 1/2/3 都收（官方明文 fixture 实测就是 version 1；野外可见 1/2/3）。

  const rawEntries = db.entries
  if (!Array.isArray(rawEntries)) {
    return { candidates: [], notes: [`${FATAL}db.entries 缺失或不是数组（Vault.java:65 起，entries 必需）`] }
  }
  if (rawEntries.length === 0) {
    return { candidates: [], notes: [`${FATAL}备份里没有任何条目`] }
  }

  const candidates: ImportCandidate[] = []
  let favorites = 0
  let withGroups = 0
  let withIcons = 0
  let missingUuid = 0
  let shortSeeds = 0

  rawEntries.forEach((raw, i) => {
    const pos = `第 ${i + 1} 条`
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      candidates.push({ ok: false, label: pos, reason: '条目不是对象' })
      return
    }
    const e = raw as Record<string, unknown>

    // type：官方 OtpInfo.fromJson 的 switch 枚举（OtpInfo.java:121-139）："hotp"|"totp"|"steam"|"motp"|"yandex"
    if (typeof e.type !== 'string') {
      candidates.push({ ok: false, label: pos, reason: '缺少 type 字段' })
      return
    }
    if (e.type !== 'totp') {
      const why =
        e.type === 'hotp'
          ? '不支持 HOTP（计数器型），本应用是纯 TOTP 出码器'
          : e.type === 'steam'
            ? '不支持 Steam 类型'
            : e.type === 'motp' || e.type === 'yandex'
              ? `不支持 ${e.type} 类型`
              : '未知条目类型'
      candidates.push({ ok: false, label: pos, reason: why })
      return
    }

    // name/issuer：官方 getString 必需，键缺失则官方也丢弃该条（AegisImporter.java:152-166）。
    // 键存在但为空串时收（本应用 makeEntry 允许空 issuer，schema.ts:100 —— 与录入口径一致）。
    if (typeof e.name !== 'string') {
      candidates.push({ ok: false, label: pos, reason: '缺少 name（账号名）' })
      return
    }
    if (typeof e.issuer !== 'string') {
      candidates.push({ ok: false, label: pos, reason: '缺少 issuer（服务方）' })
      return
    }
    const label = displayLabel(e.issuer, e.name)

    // uuid：官方缺失时生成新 uuid（VaultEntry.java:80-84）。EntryDraft 装不下 uuid（schema.ts 零改动），
    // 导入条目 id 由 planImport/makeEntry 生成 —— 消耗注入点 + notes 记录，不冒装「保留了 uuid」。
    if (typeof e.uuid !== 'string' || e.uuid === '') {
      missingUuid += 1
      inject.newUuid()
    }

    // note/favorite/groups/icon：全部容缺（官方 fixture 的 7 条实测全缺 note/favorite/groups）。
    // note → draft.note；favorite（置顶）与 groups/icon 无法进入 EntryDraft，计数后在 notes 里点名不迁移。
    if (e.favorite === true) favorites += 1
    if (Array.isArray(e.groups) || typeof e.group === 'string') withGroups += 1
    if (e.icon !== null && e.icon !== undefined) withIcons += 1

    // info：官方 OtpInfo.fromJson 必需（OtpInfo.java:45-57）
    if (typeof e.info !== 'object' || e.info === null || Array.isArray(e.info)) {
      candidates.push({ ok: false, label, reason: '缺少 info 对象' })
      return
    }
    const info = e.info as Record<string, unknown>

    // info.secret：Base32 无填充（Base32.java:21-22 omitPadding，解码端先 toUpperCase）
    const secretRaw = typeof info.secret === 'string' ? info.secret : ''
    if (secretRaw === '') {
      candidates.push({ ok: false, label, reason: 'info.secret 缺失' })
      return
    }
    const secret = normalizeBase32(secretRaw)
    const decoded = decodeTotpSecret(secret)
    if (!decoded.ok) {
      candidates.push({ ok: false, label, reason: `密钥无效：${decoded.error}` })
      return
    }
    if (decoded.bytes.length < 20) shortSeeds += 1

    // info.period：totp 必需（TotpInfo.java:50-58 + OtpInfo.java:123 getInt）
    const period = info.period
    if (typeof period !== 'number' || !Number.isFinite(period)) {
      candidates.push({ ok: false, label, reason: 'totp 缺少 info.period' })
      return
    }
    if (!Number.isInteger(period) || period <= 0) {
      candidates.push({ ok: false, label, reason: 'info.period 不是正整数秒' })
      return
    }

    // info.algo：官方一律大写标准形（OtpInfo.java:87）。MD5 是 Aegis 合法枚举但本应用不支持
    // （hotp.ts:16 HOTP_ALGOS 无 MD5）—— 点名拒绝，不学官方的静默改判（OtpInfo.java:117-119）。
    const algoRaw = typeof info.algo === 'string' ? info.algo : undefined
    if (algoRaw === undefined) {
      candidates.push({ ok: false, label, reason: 'totp 缺少 info.algo' })
      return
    }
    if (algoRaw.toUpperCase() === 'MD5') {
      candidates.push({
        ok: false,
        label,
        reason: '算法不受支持：MD5（Aegis 支持，官方导入会静默改判 SHA1；本应用显式拒绝，不静默改参数）',
      })
      return
    }
    let algo: HotpAlgo
    try {
      algo = normalizeAlgo(algoRaw)
    } catch {
      candidates.push({ ok: false, label, reason: '算法不受支持（仅 SHA1/SHA256/SHA512）' })
      return
    }

    // info.digits：Aegis 合法域 1..10（OtpInfo.java:95-98）；本应用口径 6..8（hotp.ts:24-25），域外逐条点名拒收。
    const digits = info.digits
    if (typeof digits !== 'number' || !Number.isFinite(digits)) {
      candidates.push({ ok: false, label, reason: 'totp 缺少 info.digits' })
      return
    }
    if (!Number.isInteger(digits) || digits < IMPORT_MIN_DIGITS || digits > IMPORT_MAX_DIGITS) {
      candidates.push({ ok: false, label, reason: `位数 ${digits} 不在支持范围（${IMPORT_MIN_DIGITS}/${IMPORT_MAX_DIGITS - 1}/${IMPORT_MAX_DIGITS}）` })
      return
    }

    const draft: EntryDraft = {
      issuer: e.issuer.trim(),
      accountName: e.name.trim(),
      secretBase32: secret,
      algo,
      digits,
      period,
    }
    const note = typeof e.note === 'string' ? e.note.trim() : ''
    if (note !== '') draft.note = note // 可选字段（官方 optString 默认 ""，VaultEntry.java:91）
    candidates.push({ ok: true, label, draft })
  })

  if (favorites > 0) notes.push(`有 ${favorites} 条的置顶标记（favorite）不迁移：导入条目一律默认不置顶`)
  if (withGroups > 0) notes.push(`有 ${withGroups} 条带群组/分组信息，不迁移（本应用不支持群组；旧版单数 group 字段同此，VaultEntry.java:102-104）`)
  if (withIcons > 0) notes.push(`有 ${withIcons} 条带图标，不迁移`)
  if (missingUuid > 0) notes.push(`有 ${missingUuid} 条缺少 uuid，已按官方行为补占位（VaultEntry.java:80-84）；条目 id 以导入时新生成的为准`)
  if (shortSeeds > 0) notes.push(`有 ${shortSeeds} 条的种子短于 RFC 4231 推荐的 160 位（在 80 位受理下限之上，照常导入）`)

  return { candidates, notes }
}

// ————————————————————————————————————————————————————————————
// 导出：TotpEntry[] → 明文 db JSON（加密由 AegisVaultPort 接手）
// ————————————————————————————————————————————————————————————

export interface AegisExcluded {
  label: string
  reason: string
}

export type AegisDbBuild =
  | { ok: true; dbJson: unknown; excluded: ReadonlyArray<AegisExcluded> }
  | { ok: false; error: string }

/**
 * 由本应用条目构造 Aegis 内层 db JSON（AegisVaultPort.encryptVault 的输入）。
 *
 * 排除口径（绝不静默丢参数）：
 * - epoch ≠ 0 → excluded 逐条点名：Aegis 的 OtpInfo/TotpInfo 只有 secret/algo/digits/period 四键，
 *   没有 T0/epoch 字段（OtpInfo.java:45-57、TotpInfo.java:50-58），硬写出去会令对端按 T0=0 起算而错码。
 * - digits=7、period≠30 对 Aegis **可表达**（digits 合法域 1..10、period 任意正整数秒），正常写出；
 *   它们只在 Google 迁移格式（src/core/migration.ts）的排除清单里。
 *
 * 字段口径（逐条出处）：
 * - type 恒 "totp"（OtpInfo.java:121-139 枚举）
 * - uuid：官方是 v4（VaultEntry.java:80-84）。本应用 id 为 v4 形态时原样复用（schema.ts:76 的
 *   crypto.randomUUID 分支）；否则（`e_…` 兜底形态）经 inject.newUuid 换标准 UUID
 * - name=accountName、issuer=issuer：必写（缺也写空串，官方 getString 语义）
 * - icon 恒 null：官方 toJson 无条件写（官方 fixture 实测 "icon": null），本应用无图标数据
 * - info：secret = TotpEntry.secretBase32 原样（Base32 无填充大写，Base32.java:21-22；schema.ts:21）；
 *   algo 大写标准形（OtpInfo.java:87）；digits（1..10，OtpInfo.java:95-98）；period 秒（TotpInfo.java:50-58）
 * - note：非空才写（官方 optString 默认 ""，VaultEntry.java:91）
 * - favorite：pinned=true 才写（官方 optBoolean 默认 false，VaultEntry.java:92）—— favorite ↔ pinned
 * - db 顶层：{version: 3, entries}（Vault.java:15 当前值；groups 不写 —— 本应用无群组，官方 fixture
 *   实测 groups 可缺；官方 toJson 还会写 icons_optimized（Vault.java:46），那是图标优化标记，无图标不写）
 * - 全部条目被排除时返回 ok:true + entries:[] —— 排除是否放行由 UI 的显式知悉勾选决定，core 不替代决策
 */
export function buildAegisDbJson(
  entries: readonly TotpEntry[],
  inject: { newUuid: () => string },
): AegisDbBuild {
  const out: Record<string, unknown>[] = []
  const excluded: AegisExcluded[] = []

  for (const entry of entries) {
    if (entry.epoch !== 0) {
      excluded.push({
        label: displayLabel(entry.issuer, entry.accountName),
        reason: `epoch（T0）= ${entry.epoch} 秒：Aegis 格式没有 T0/epoch 字段，导出会令对端从 Unix 纪元起算而错码`,
      })
      continue
    }
    const json: Record<string, unknown> = {
      type: 'totp',
      uuid: UUID_V4_RE.test(entry.id) ? entry.id : inject.newUuid(),
      name: entry.accountName,
      issuer: entry.issuer,
      icon: null,
      info: {
        secret: entry.secretBase32,
        algo: entry.algo,
        digits: entry.digits,
        period: entry.period,
      },
    }
    if (entry.note !== '') json.note = entry.note
    if (entry.pinned) json.favorite = true
    out.push(json)
  }

  return { ok: true, dbJson: { version: AEGIS_DB_VERSION, entries: out }, excluded }
}

/**
 * 明文 Aegis 备份文件文本：与加密 vault 同一容器、header 双 null（vault.md L142-143；VaultFile.java:144-147）。
 * VaultFile.toBytes() = obj.toString(4) 的 UTF-8 字节（VaultFile.java:51-60）—— 缩进 4、无尾随换行。
 */
export function buildAegisPlainFile(dbJson: unknown): string {
  return JSON.stringify(
    {
      version: AEGIS_VAULT_VERSION,
      header: { slots: null, params: null },
      db: dbJson,
    },
    null,
    4,
  )
}
