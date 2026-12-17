// GA otpauth-migration：protobuf 手写编解码；严格校验 varint/UTF-8/batch 完整性。
import { decodeBase32 } from './base32.js'
import { decodeBase64Standard, encodeBase64Standard } from './base64.js'
import type { HotpAlgo } from './hotp.js'
import type { TotpEntry } from './schema.js'
import { DEFAULT_EPOCH, DEFAULT_PERIOD } from './totp.js'

const SCHEME = 'otpauth-migration://'
const INT32_MIN = -2147483648
const INT32_MAX = 2147483647

export interface MigrationRawEntry {

  name: string

  issuer: string

  secret: Uint8Array

  algo: 'SHA1' | 'SHA256' | 'SHA512' | 'MD5'

  digits: number

  type: 'HOTP' | 'TOTP' | null

  counter: bigint | null
}

export interface MigrationBatchInfo {

  size: number

  index: number

  id: number
}

export type MigrationDecode =
  | { ok: true; entries: MigrationRawEntry[]; version: number; batch: MigrationBatchInfo; warnings: string[] }
  | { ok: false; error: string }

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

export function decodeMigrationData(dataB64: string): MigrationDecode {
  return guard(() => {
    const decoded = decodeBase64Standard(dataB64.trim())
    if (!decoded.ok) return { ok: false, error: `data 参数 Base64 无效：${decoded.error}` }
    return decodeMigrationBytes(decoded.bytes)
  })
}

function decodeMigrationBytes(bytes: Uint8Array): MigrationDecode {
  const warnings: string[] = []
  const entries: MigrationRawEntry[] = []
  let version = 1
  let versionSeen = false
  let parsedCount = 0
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

  })

  const algoRaw: number = algoNum ?? 0
  let algo: MigrationRawEntry['algo']
  if (algoRaw === 0 || algoRaw === 1) algo = 'SHA1'
  else if (algoRaw === 2) algo = 'SHA256'
  else if (algoRaw === 3) algo = 'SHA512'
  else if (algoRaw === 4) algo = 'MD5'
  else {
    warnings.push(`${ctx}：algorithm 枚举值 ${algoRaw} 无法识别（已知 0–4），该条已跳过`)
    return null
  }

  const digitsRaw: number = digitsNum ?? 0
  const digits = digitsRaw === 0 || digitsRaw === 1 ? 6 : digitsRaw === 2 ? 8 : digitsRaw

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
    secret: secret ?? new Uint8Array(0),
    algo,
    digits,
    type,
    counter,
  }
}

export interface MigrationExclusion {

  label: string
  reason: string
}

export type MigrationEncodeResult =
  | { ok: true; uri: string; dataB64: string; excluded: readonly MigrationExclusion[] }
  | { ok: false; error: string }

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

  const dataEncoded = dataB64.replaceAll('+', '%2B').replaceAll('/', '%2F').replaceAll('=', '%3D')
  return { ok: true, uri: `${SCHEME}offline?data=${dataEncoded}`, dataB64, excluded }
}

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

function buildOuterMessage(entryMsgs: Uint8Array[], batchId: number): Uint8Array {
  const parts: Uint8Array[] = []
  for (const m of entryMsgs) parts.push(lenField(1, m))
  parts.push(varintField(2, 1n))
  parts.push(varintField(3, 1n))
  parts.push(varintField(4, 0n))
  parts.push(varintField(5, BigInt.asUintN(64, BigInt.asIntN(32, BigInt(batchId)))))
  return concat(parts)
}
