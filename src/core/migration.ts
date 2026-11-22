/**
 * otpauth-migration:// —— Google Authenticator 迁移导出（QR 内容）的解码与生成内核。
 *
 * 分层（qistoph/otp_export README「Encapsulation」）：
 *   QR → `otpauth-migration://offline?data=<base64>` → percent-decode → Base64（RFC 4648 §4 标准字母表）
 *      → Protocol Buffers（MigrationPayload）
 *
 * 字段号出处 —— 四份互相独立、字段号完全一致的社区逆向资料（官方
 * google-authenticator-android 仓库经查不含该 proto：仓库 2020-06 归档，导出功能是
 * 之后才上的闭源更新；qistoph ① 自述基于 GA 5.10 反编译）：
 *   ① https://raw.githubusercontent.com/qistoph/otp_export/master/OtpMigration.proto
 *   ② https://raw.githubusercontent.com/dim13/otpauth/master/migration/migration.proto （proto3，含较新的字段 8 unique_id）
 *   ③ https://raw.githubusercontent.com/scito/extract_otp_secrets/master/src/google_auth.proto （Aegis 转抄；digits 声明为 int32 而非枚举，数值一致）
 *   ④ https://alexbakker.me/post/parsing-google-auth-export-qr-code.html （Aegis 作者分析博文）
 * 每个字段注释标明编号与出处；GA 的 wire 写法形态另经 6 条公开向量逐字节对拍实证，
 * 向量与断言见 tests/migration.test.ts（出处逐条标注）。
 *
 * 边界纪律：
 * - 纯内核：零外部依赖、零平台 API（连 percent/UTF-8 都手写）、零随机数、零时钟；
 *   batchId 由调用方注入（app 层用 crypto.getRandomValues 生成，测试注入向量自带值）。
 * - 解码报错只报位置与原因，**不回显输入内容**（data 参数里就是种子）。
 * - 向后兼容：version > 1 照常解析并告警，未知字段按 wire 类型跳过，未知枚举值逐条
 *   点名跳过 —— 绝不静默读错。
 */

import { decodeBase32 } from './base32.js'
import { decodeBase64Standard, encodeBase64Standard } from './base64.js'
import type { HotpAlgo } from './hotp.js'
import type { TotpEntry } from './schema.js'
import { DEFAULT_EPOCH, DEFAULT_PERIOD } from './totp.js'

const SCHEME = 'otpauth-migration://'
const INT32_MIN = -2147483648
const INT32_MAX = 2147483647

// —— 解码侧 ————————————————————————————————————————————————

/** 迁移 payload 里的一条原始条目：字段原样带出，受不受收由 import 层逐条点名决定。 */
export interface MigrationRawEntry {
  /** 字段 2 name：账号标签（string/UTF-8）。GA 习惯写 "Issuer:account"，也可能是裸账号名。 */
  name: string
  /** 字段 3 issuer：为空时 wire 上整个字段省略，此处以 '' 表示。 */
  issuer: string
  /** 字段 1 secret：原始密钥字节（**不是** Base32）。 */
  secret: Uint8Array
  /**
   * 字段 4 algorithm：enum。0/缺省 → 'SHA1'（proto3 零值=未指定=RFC 4226/6238 缺省，
   * dim13 Hash() 的 default 分支同口径）；1→SHA1、2→SHA256、3→SHA512、4→MD5。
   * ≥5 的未知枚举值无法在已知枚举里表达：该条跳过并逐条点名（见 warnings），不静默当 SHA1。
   */
  algo: 'SHA1' | 'SHA256' | 'SHA512' | 'MD5'
  /**
   * 字段 5 digits：enum DigitCount。0/缺省 → 6、1 → 6、2 → 8（dim13 Count() default → 6）；
   * 其它数值原样带出，由 import 层拒收（digits ∉ {6,7,8}）。
   */
  digits: number
  /**
   * 字段 6 type：enum OtpType。0=UNSPECIFIED、1=HOTP、2=TOTP。GA 实测 10/10 条目恒显式写出；
   * 0/缺省 → null（非法条目）：不按 dim13 的 default 回退 TOTP 静默猜，由 import 层逐条点名拒收。
   * ≥3 未知枚举值：该条跳过并逐条点名。
   */
  type: 'HOTP' | 'TOTP' | null
  /** 字段 7 counter：int64（dim13 ② 声明 uint64，wire 兼容），仅 HOTP 有值；缺省 → null。 */
  counter: bigint | null
}

/** 外层 batch 三标量（字段 3/4/5）。roundtrip 重编码需要原 batch_id，UI 也可用它显示「第 x/y 张」。 */
export interface MigrationBatchInfo {
  /** 字段 3 batch_size：本批 QR 总数（int32）。 */
  size: number
  /** 字段 4 batch_index：本批序号，0 起（int32）。 */
  index: number
  /** 字段 5 batch_id：导出会话随机标识（int32，实测可为负）。 */
  id: number
}

export type MigrationDecode =
  | { ok: true; entries: MigrationRawEntry[]; version: number; batch: MigrationBatchInfo; warnings: string[] }
  | { ok: false; error: string }

/** 内部解析错误：只含位置与原因，不含输入内容。 */
class ParseError extends Error {}

function fail(message: string): never {
  throw new ParseError(message)
}

function guard(run: () => MigrationDecode): MigrationDecode {
  try {
    return run()
  } catch (err) {
    if (err instanceof ParseError) return { ok: false, error: err.message }
    throw err
  }
}

/** 手写 varint（wire type 0）读取：最多 10 字节，第 10 字节不得溢出 64 位。 */
function readVarint(buf: Uint8Array, pos: number, end: number): { value: bigint; next: number } {
  let value = 0n
  for (let i = 0; i < 10; i++) {
    const at = pos + i
    if (at >= end) fail(`varint 在偏移 ${at} 处越过缓冲区末尾（疑似截断）`)
    const b = buf[at] as number
    value |= BigInt(b & 0x7f) << BigInt(7 * i)
    if ((b & 0x80) === 0) {
      if (i === 9 && b > 0x01) fail(`varint 在偏移 ${pos} 处超过 64 位上限`)
      return { value, next: at + 1 }
    }
    if (i === 9) fail(`varint 在偏移 ${pos} 处超过 10 字节上限`)
  }
  fail('varint 解析失控（不可达）')
}

type FieldValue = bigint | Uint8Array
type FieldHandler = (field: number, wire: number, value: FieldValue) => void

/**
 * 手写 protobuf wire 遍历：tag = varint（field = tag>>3，wire = tag&7），按 wire 类型读值。
 * 未知字段按 wire 类型跳过（0=varint、1=fixed64le、2=LEN、5=fixed32le）；wire 3/4（group，已废弃）
 * 与 6/7（非法）报错拒绝；一切读取带边界检查，悬空 tag（有 tag 无值）报错。
 */
function walkMessage(buf: Uint8Array, start: number, end: number, onField: FieldHandler): void {
  let pos = start
  while (pos < end) {
    const tag = readVarint(buf, pos, end)
    pos = tag.next
    const field = Number(tag.value >> 3n)
    const wire = Number(tag.value & 7n)
    if (field === 0) fail(`偏移 ${pos} 处出现字段号 0（protobuf 规定字段号 ≥ 1）`)
    switch (wire) {
      case 0: {
        const v = readVarint(buf, pos, end)
        pos = v.next
        onField(field, wire, v.value)
        break
      }
      case 1: {
        if (pos + 8 > end) fail(`fixed64（字段 ${field}）在偏移 ${pos} 处越过缓冲区末尾`)
        onField(field, wire, buf.slice(pos, pos + 8))
        pos += 8
        break
      }
      case 2: {
        const len = readVarint(buf, pos, end)
        pos = len.next
        const n = Number(len.value)
        if (pos + n > end) fail(`LEN 字段（字段 ${field}）声明长度 ${n}，在偏移 ${pos} 处越过缓冲区末尾`)
        onField(field, wire, buf.slice(pos, pos + n))
        pos += n
        break
      }
      case 5: {
        if (pos + 4 > end) fail(`fixed32（字段 ${field}）在偏移 ${pos} 处越过缓冲区末尾`)
        onField(field, wire, buf.slice(pos, pos + 4))
        pos += 4
        break
      }
      case 3:
      case 4:
        fail(`偏移 ${pos} 处出现 wire type ${wire}（protobuf group，已废弃）—— 拒绝解析`)
      default:
        fail(`偏移 ${pos} 处出现非法 wire type ${wire}（字段 ${field}）`)
    }
  }
}

function asLen(field: number, wire: number, value: FieldValue, ctx: string): Uint8Array {
  if (wire !== 2 || typeof value === 'bigint') {
    fail(`${ctx}：字段 ${field} 的 wire 类型异常（期望 LEN=2，实际 ${wire}）`)
  }
  return value as Uint8Array
}

function asVarint(field: number, wire: number, value: FieldValue, ctx: string): bigint {
  if (wire !== 0 || typeof value !== 'bigint') {
    fail(`${ctx}：字段 ${field} 的 wire 类型异常（期望 varint=0，实际 ${wire}）`)
  }
  return value
}

const asInt32 = (v: bigint): number => Number(BigInt.asIntN(32, v))

/** 手写严格 UTF-8 解码：拒绝非法前导字节、坏延续字节、超长、代理区、> U+10FFFF。 */
function utf8Decode(bytes: Uint8Array, ctx: string): string {
  let out = ''
  let i = 0
  while (i < bytes.length) {
    const b0 = bytes[i] as number
    if (b0 < 0x80) {
      out += String.fromCharCode(b0)
      i += 1
      continue
    }
    let cp = 0
    let need = 0
    let min = 0
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      cp = b0 & 0x1f
      need = 1
      min = 0x80
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      cp = b0 & 0x0f
      need = 2
      min = 0x800
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      cp = b0 & 0x07
      need = 3
      min = 0x10000
    } else {
      fail(`${ctx}：UTF-8 序列无效（字节偏移 ${i}）`)
    }
    for (let k = 1; k <= need; k++) {
      const b = bytes[i + k]
      if (b === undefined || (b & 0xc0) !== 0x80) fail(`${ctx}：UTF-8 序列无效（字节偏移 ${i}）`)
      cp = (cp << 6) | (b & 0x3f)
    }
    if (cp < min || (cp >= 0xd800 && cp <= 0xdfff) || cp > 0x10ffff) {
      fail(`${ctx}：UTF-8 序列无效（字节偏移 ${i}）`)
    }
    out += String.fromCodePoint(cp)
    i += need + 1
  }
  return out
}

/**
 * 手写 percent-decode（URI 层）：
 * - `+` **保持原义**（不转空格）—— 野外有两种形态：%2B 大写十六进制（scito example_export.txt）
 *   与裸 + / =（scito tests/data/test_plus_problem_export.txt）；标准 query 解析器会把裸 +
 *   变成空格毁掉 Base64（scito extract_otp_secrets.py:208-213 专门回归此坑）。
 * - 只接受 %XX（十六进制大小写均可）；非法转义按位置报错。
 * - 输出必须全 ASCII：data 参数是 Base64，> 0x7F 说明这不是 data 的合法形态。
 */
function percentDecode(s: string): string {
  const hexVal = (c: string): number | null => {
    const code = c.charCodeAt(0)
    if (code >= 0x30 && code <= 0x39) return code - 0x30
    if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10
    if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10
    return null
  }
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s.charAt(i)
    if (c !== '%') {
      if (c.charCodeAt(0) > 0x7f) fail(`data 参数 percent 解码后含非 ASCII 字符（位置 ${i}）`)
      out += c
      continue
    }
    if (i + 2 >= s.length) fail(`data 参数的 percent 转义无效（位置 ${i}）`)
    const h = hexVal(s.charAt(i + 1))
    const l = hexVal(s.charAt(i + 2))
    if (h === null || l === null) fail(`data 参数的 percent 转义无效（位置 ${i}）`)
    const byte = h * 16 + l
    if (byte > 0x7f) fail(`data 参数 percent 解码后含非 ASCII 字节（位置 ${i}）`)
    out += String.fromCharCode(byte)
    i += 2
  }
  return out
}

/**
 * 解析完整迁移链接。scheme/host 大小写不敏感（RFC 3986 §3.1/3.2.2），fragment 按规范剥离；
 * query 手写解析（不用 URLSearchParams：它会把裸 + 解成空格，正是 plus-problem）；
 * 只接受唯一参数 data，出现重复或未知参数一律报错。
 */
export function decodeMigrationUri(uri: string): MigrationDecode {
  return guard(() => {
    const trimmed = uri.trim()
    if (!trimmed.toLowerCase().startsWith(SCHEME)) {
      return { ok: false, error: '不是 otpauth-migration://offline 迁移链接' }
    }
    const rest = trimmed.slice(SCHEME.length)
    const hashAt = rest.indexOf('#')
    const noFragment = hashAt >= 0 ? rest.slice(0, hashAt) : rest
    const qAt = noFragment.indexOf('?')
    if (qAt < 0) return { ok: false, error: '迁移链接缺少 data 查询参数' }
    if (noFragment.slice(0, qAt).toLowerCase() !== 'offline') {
      return { ok: false, error: '迁移链接的 host 必须是 offline（完整形态 otpauth-migration://offline?data=…）' }
    }
    let dataRaw: string | null = null
    for (const part of noFragment.slice(qAt + 1).split('&')) {
      if (part === '') continue
      const eq = part.indexOf('=')
      const key = eq >= 0 ? part.slice(0, eq) : part
      if (key !== 'data') return { ok: false, error: '迁移链接只接受 data 一个查询参数' }
      if (dataRaw !== null) return { ok: false, error: 'data 查询参数出现多次' }
      dataRaw = eq >= 0 ? part.slice(eq + 1) : ''
    }
    if (dataRaw === null) return { ok: false, error: '迁移链接缺少 data 查询参数' }
    return decodeMigrationData(percentDecode(dataRaw))
  })
}

/** 解码裸 Base64 的 data 参数（UI 层从 .txt/粘贴框拿到已剥离 URL 外壳的内容时用）。 */
export function decodeMigrationData(dataB64: string): MigrationDecode {
  return guard(() => {
    const decoded = decodeBase64Standard(dataB64.trim())
    if (!decoded.ok) return { ok: false, error: `data 参数 Base64 无效：${decoded.error}` }
    return decodeMigrationBytes(decoded.bytes)
  })
}

/**
 * MigrationPayload（外层）字段号与出处：
 *   1 otp_parameters —— repeated OtpParameters（LEN），可重复出现、按出现序追加（①②③）
 *   2 version        —— int32，实测恒为 1（①②③ + 6 条公开向量）
 *   3 batch_size     —— int32，本批 QR 总数（①②③；向量二 4 条目单张 payload 实测仍为 1）
 *   4 batch_index    —— int32，本批序号 0 起（①②③；实测单码导出 0 也显式上 wire）
 *   5 batch_id       —— int32，导出会话随机标识（④ Bakker："batch_id is a unique identifier
 *                       for the export attempt"）；**负值按 10 字节符号扩展 varint 编码**（6 条
 *                       向量的 batch_id 全为负；按 uint64 直读会得到假值，这里用 asIntN(32) 还原）
 *   6+               —— 未见（含未来版本新增）：按 wire 类型跳过
 * version 缺省/0（proto3 零值=未指定）按已知唯一版本 1 解释；>1 照常解析并告警（向后兼容）。
 * 0 条目判为错误而非静默成功（GA 自身不产生空导出；若有条目因未知枚举被跳过，把点名原因带进报错）。
 */
function decodeMigrationBytes(bytes: Uint8Array): MigrationDecode {
  const warnings: string[] = []
  const entries: MigrationRawEntry[] = []
  let version = 1
  let versionSeen = false
  let parsedCount = 0 // wire 上第几条 otp_parameters（含被跳过的）—— 点名序号按 wire 位置计
  const batch: MigrationBatchInfo = { size: 1, index: 0, id: 0 }
  try {
    walkMessage(bytes, 0, bytes.length, (field, wire, value) => {
      if (field === 1) {
        const inner = asLen(field, wire, value, 'MigrationPayload')
        const entry = parseOtpParameters(inner, parsedCount, warnings)
        parsedCount += 1
        if (entry !== null) entries.push(entry)
        return
      }
      if (field >= 2 && field <= 5) {
        const n = asInt32(asVarint(field, wire, value, 'MigrationPayload'))
        if (field === 2) {
          version = n
          versionSeen = true
        } else if (field === 3) {
          batch.size = n
        } else if (field === 4) {
          batch.index = n
        } else {
          batch.id = n
        }
        return
      }
      // 字段 ≥ 6：未知字段，按 wire 类型跳过（值丢弃，不报错）
    })
  } catch (err) {
    if (err instanceof ParseError) return { ok: false, error: err.message }
    throw err
  }
  if (versionSeen && version < 0) return { ok: false, error: `payload version 为负值（${version}），无法解释` }
  if (entries.length === 0) {
    return {
      ok: false,
      error:
        warnings.length > 0
          ? `迁移 payload 不含可受理条目：${warnings.join('；')}`
          : '迁移 payload 不含任何条目（空批次不受理：GA 自身不产生空导出）',
    }
  }
  if (version === 0) version = 1
  if (version > 1) {
    warnings.push(`payload version=${version} 高于已知版本 1；已按已知字段解析，未知字段按 wire 类型跳过（向后兼容，不静默读错）`)
  }
  return { ok: true, entries, version, batch, warnings }
}

/**
 * OtpParameters（内层）字段号与出处（①②③ 四份资料一致；wire 事实见公开向量）：
 *   1 secret    —— bytes，原始密钥字节（非 Base32）
 *   2 name      —— string（UTF-8），账号标签
 *   3 issuer    —— string，空串时整个字段不上 wire（以 '' 表示）
 *   4 algorithm —— enum Algorithm：0=UNSPECIFIED、1=SHA1、2=SHA256、3=SHA512、4=MD5
 *   5 digits    —— enum DigitCount：0=UNSPECIFIED、1=SIX(6)、2=EIGHT(8)（③声明为 int32，数值一致）
 *   6 type      —— enum OtpType：0=UNSPECIFIED、1=HOTP、2=TOTP
 *   7 counter   —— int64（②声明 uint64，wire 兼容），仅 HOTP 有值，TOTP 省略
 *   8 unique_id —— string，仅 dim13 ② 记录的较新版 GA 字段，旧导出没有：按未知字段跳过
 */
function parseOtpParameters(buf: Uint8Array, index: number, warnings: string[]): MigrationRawEntry | null {
  const ctx = `otp_parameters[${index}]`
  let secret: Uint8Array | null = null
  let name = ''
  let issuer = ''
  let algoNum: number | null = null
  let digitsNum: number | null = null
  let typeNum: number | null = null
  let counter: bigint | null = null

  walkMessage(buf, 0, buf.length, (field, wire, value) => {
    if (field === 1) {
      secret = asLen(field, wire, value, ctx)
      return
    }
    if (field === 2 || field === 3) {
      const text = utf8Decode(asLen(field, wire, value, ctx), `${ctx} 字段 ${field}（${field === 2 ? 'name' : 'issuer'}）`)
      if (field === 2) name = text
      else issuer = text
      return
    }
    if (field >= 4 && field <= 6) {
      const n = asInt32(asVarint(field, wire, value, ctx))
      if (field === 4) algoNum = n
      else if (field === 5) digitsNum = n
      else typeNum = n
      return
    }
    if (field === 7) {
      counter = asVarint(field, wire, value, ctx)
      return
    }
    // 字段 ≥ 8：未知字段（含 unique_id），按 wire 类型跳过
  })

  // algorithm：0/缺省 → SHA1（未指定即 RFC 缺省，dim13 Hash() default 分支同口径）；4 → MD5 原样带出由
  // import 层点名拒收（core 的 HOTP_ALGOS 收 SHA1/SHA256/SHA512）。≥5 未知枚举值无法表达也绝不静默当
  // SHA1 读 —— 该条跳过并逐条点名（警告含条目序号与枚举值），其余条目照常解析。
  const algoRaw: number = algoNum ?? 0 // 显式注 number：闭包内赋值会让 CFA 把右侧窄成字面量 0
  let algo: MigrationRawEntry['algo']
  if (algoRaw === 0 || algoRaw === 1) algo = 'SHA1'
  else if (algoRaw === 2) algo = 'SHA256'
  else if (algoRaw === 3) algo = 'SHA512'
  else if (algoRaw === 4) algo = 'MD5'
  else {
    warnings.push(`${ctx}：algorithm 枚举值 ${algoRaw} 无法识别（已知 0–4），该条已跳过`)
    return null
  }

  // digits：0/缺省/1 → 6，2 → 8；其它数值原样带出由 import 层拒收（digits ∉ {6,7,8}）。
  const digitsRaw: number = digitsNum ?? 0
  const digits = digitsRaw === 0 || digitsRaw === 1 ? 6 : digitsRaw === 2 ? 8 : digitsRaw

  // type：0/缺省 → null（非法条目，交 import 层逐条点名拒收 —— 不按 dim13 的 default 静默回退 TOTP）。
  // ≥3 未知枚举值：同 algorithm，跳过并点名。
  const typeRaw: number = typeNum ?? 0
  let type: MigrationRawEntry['type']
  if (typeRaw === 1) type = 'HOTP'
  else if (typeRaw === 2) type = 'TOTP'
  else if (typeRaw === 0) type = null
  else {
    warnings.push(`${ctx}：OtpType 枚举值 ${typeRaw} 无法识别（已知 0–2），该条已跳过`)
    return null
  }

  return {
    name,
    issuer,
    secret: secret ?? new Uint8Array(0), // 字段 1 缺省 = proto3 空字节；import 层按空密钥拒收
    algo,
    digits,
    type,
    counter,
  }
}

// —— 编码侧 ————————————————————————————————————————————————

export interface MigrationExclusion {
  /** 条目显示名，惯例与 otpauth.ts 的 displayName 一致：`issuer (account)`。 */
  label: string
  reason: string
}

export type MigrationEncodeResult =
  | { ok: true; uri: string; dataB64: string; excluded: readonly MigrationExclusion[] }
  | { ok: false; error: string }

/**
 * 由库内 TOTP 条目生成迁移链接（GA-style 编码器）。
 *
 * GA 的 wire 形态不是规范 proto3：外层标量 version/batch_size/batch_index/batch_id 恒显式写出
 * （batch_index=0 也在 wire 上，6 条向量实测），条目内零值/空串按 proto3 省略 —— 要和 GA 输出
 * 字节一致必须照此写（规范 proto3 重编码语义等价但非字节一致）。字段顺序按编号升序（实践形态）。
 *
 * Blocker-1 口径：目标格式表达不了的参数（epoch≠0、period≠30、digits∉{6,8}）**不进 payload**，
 * 逐条进 excluded（label+reason）点名 —— 绝不静默丢参数；条目在本 App 内仍正常出码，但备份里
 * 没有它们，UI 必须在用户显式勾选知悉后才放行保存/复制。
 *
 * batchId 必传注入（app 层用 crypto.getRandomValues(new Int32Array(1)) 生成，可为负；
 * int32 越界或非整数报错）。本函数一次只产出一张 payload（单码）：batch_size=1、batch_index=0。
 */
export function encodeMigrationUri(entries: readonly TotpEntry[], opts: { batchId: number }): MigrationEncodeResult {
  const batchId = opts.batchId
  if (!Number.isInteger(batchId) || batchId < INT32_MIN || batchId > INT32_MAX) {
    return { ok: false, error: 'batchId 必须是 32 位有符号整数（由调用方注入）' }
  }
  if (entries.length === 0) return { ok: false, error: '没有条目可导出' }

  const excluded: MigrationExclusion[] = []
  const entryMsgs: Uint8Array[] = []
  for (const entry of entries) {
    const issuer = entry.issuer.trim()
    const account = entry.accountName.trim()
    const label = issuer !== '' && account !== '' ? `${issuer} (${account})` : issuer !== '' ? issuer : account

    const reasons: string[] = []
    if (entry.epoch !== DEFAULT_EPOCH) {
      reasons.push('迁移格式没有 epoch（T0）字段，导出后对端会按 1970-01-01 起算、出的码全错')
    }
    if (entry.period !== DEFAULT_PERIOD) {
      reasons.push('迁移格式没有 period 字段（Google Authenticator 固定 30 秒步长）')
    }
    if (entry.digits !== 6 && entry.digits !== 8) {
      reasons.push('迁移格式的位数枚举 DigitCount 只有 6 / 8 两档，其它位数不可表达')
    }
    const decodedSecret = decodeBase32(entry.secretBase32)
    if (!decodedSecret.ok) reasons.push('secretBase32 不是合法 Base32，无法写入迁移格式')
    else if (decodedSecret.bytes.length === 0) reasons.push('secretBase32 解码后为空字节，无法写入迁移格式')
    if (reasons.length > 0) {
      excluded.push({ label, reason: reasons.join('；') })
      continue
    }
    const secretBytes = decodedSecret.ok ? decodedSecret.bytes : new Uint8Array(0)

    // name 惯例与 buildOtpauthUri（otpauth.ts 的 label 惯例）一致：issuer+account → "Issuer:account"，
    // 否则单边；两边皆空 → 省略字段 2。
    const name = issuer !== '' && account !== '' ? `${issuer}:${account}` : account !== '' ? account : issuer
    let nameBytes: Uint8Array
    let issuerBytes: Uint8Array | null
    try {
      nameBytes = name === '' ? new Uint8Array(0) : utf8Encode(name, `条目「${label}」的账号名`)
      issuerBytes = issuer === '' ? new Uint8Array(0) : utf8Encode(issuer, `条目「${label}」的 issuer`)
    } catch (err) {
      excluded.push({ label, reason: err instanceof Error ? err.message : String(err) })
      continue
    }
    entryMsgs.push(buildOtpParametersMessage(secretBytes, nameBytes, issuerBytes, entry.algo, entry.digits))
  }

  if (entryMsgs.length === 0) {
    return { ok: false, error: `全部 ${excluded.length} 条都被排除，没有条目可写入迁移 payload` }
  }

  const payload = buildOuterMessage(entryMsgs, batchId)
  const dataB64 = encodeBase64Standard(payload)
  // percent 形态与野外导出一致：+ → %2B、/ → %2F、= → %3D（大写十六进制，scito example_export.txt 同款）
  const dataEncoded = dataB64.replaceAll('+', '%2B').replaceAll('/', '%2F').replaceAll('=', '%3D')
  return { ok: true, uri: `${SCHEME}offline?data=${dataEncoded}`, dataB64, excluded }
}

/** 手写严格 UTF-8 编码：拒绝孤立代理项（非法 Unicode 标量值）。 */
function utf8Encode(s: string, ctx: string): Uint8Array {
  const out: number[] = []
  for (const ch of s) {
    const cp = ch.codePointAt(0) as number
    if (cp >= 0xd800 && cp <= 0xdfff) fail(`${ctx}：含孤立代理项，无法按 UTF-8 写入`)
    if (cp < 0x80) out.push(cp)
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f))
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f))
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f))
  }
  return Uint8Array.from(out)
}

function writeVarint(value: bigint): Uint8Array {
  const out: number[] = []
  let v = BigInt.asUintN(64, value)
  do {
    let byte = Number(v & 0x7fn)
    v >>= 7n
    if (v !== 0n) byte |= 0x80
    out.push(byte)
  } while (v !== 0n)
  return Uint8Array.from(out)
}

function tagBytes(field: number, wire: number): Uint8Array {
  return writeVarint(BigInt((field << 3) | wire))
}

function varintField(field: number, value: bigint): Uint8Array {
  return concat([tagBytes(field, 0), writeVarint(value)])
}

function lenField(field: number, payload: Uint8Array): Uint8Array {
  return concat([tagBytes(field, 2), writeVarint(BigInt(payload.length)), payload])
}

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0
  for (const p of parts) total += p.length
  const out = new Uint8Array(total)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/**
 * OtpParameters（内层）编码。字段号与出处：
 *   1 secret    —— bytes（①②③）
 *   2 name      —— string（①②③）；空串省略（proto3 零值）
 *   3 issuer    —— string（①②③）；空串省略（6 条向量实测 issuer 缺省的条目无字段 3）
 *   4 algorithm —— enum：SHA1→1、SHA256→2、SHA512→3（①②③）。MD5 不可能到达这里：
 *                  TotpEntry.algo 类型上就是 HotpAlgo（core 不支持 MD5）
 *   5 digits    —— enum DigitCount：6→1(SIX)、8→2(EIGHT)（①②③；7 已在上层被排除点名）
 *   6 type      —— enum OtpType：恒 2=TOTP（①②③）。HOTP=1 在导出侧不存在：TotpEntry.kind 固定 'totp'，
 *                  本 App 不保管计数器型条目（导入侧收到 HOTP 由 import 层点名拒收）
 *   7 counter   —— 省略：仅 HOTP 有值（①②③）
 */
function buildOtpParametersMessage(
  secret: Uint8Array,
  name: Uint8Array,
  issuer: Uint8Array,
  algo: HotpAlgo,
  digits: number,
): Uint8Array {
  const parts: Uint8Array[] = []
  parts.push(lenField(1, secret))
  if (name.length > 0) parts.push(lenField(2, name))
  if (issuer.length > 0) parts.push(lenField(3, issuer))
  parts.push(varintField(4, BigInt(algo === 'SHA256' ? 2 : algo === 'SHA512' ? 3 : 1)))
  parts.push(varintField(5, BigInt(digits === 8 ? 2 : 1)))
  parts.push(varintField(6, 2n))
  return concat(parts)
}

/**
 * MigrationPayload（外层）编码 —— 外层标量恒显式写出（GA wire 形态，见 encodeMigrationUri 注释）。
 * 字段号与出处：
 *   1 otp_parameters —— repeated（LEN），按输入序逐条写出（①②③）
 *   2 version        —— int32，恒 1（①②③ + 向量实测）
 *   3 batch_size     —— int32，本批 QR 总数：本函数一次只产出一张 payload（单码）→ 恒 1（向量二 4 条目仍为 1）
 *   4 batch_index    —— int32，0 起：单码 → 恒 0，且 0 也显式上 wire（向量实测）
 *   5 batch_id       —— int32（④）：负值按 10 字节符号扩展 varint（6 条向量 batch_id 全为负）
 */
function buildOuterMessage(entryMsgs: Uint8Array[], batchId: number): Uint8Array {
  const parts: Uint8Array[] = []
  for (const m of entryMsgs) parts.push(lenField(1, m))
  parts.push(varintField(2, 1n))
  parts.push(varintField(3, 1n))
  parts.push(varintField(4, 0n))
  parts.push(varintField(5, BigInt.asUintN(64, BigInt.asIntN(32, BigInt(batchId)))))
  return concat(parts)
}
