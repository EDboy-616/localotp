/**
 * otpauth-migration:// 内核测试。
 *
 * 铁律②口径说明：本文件只使用**公开仓库里的公开演示常量**与**自造合成字节**，不含任何真实凭据。
 * 公开向量出处（逐条标注）：
 *  - 向量一/三/四：https://raw.githubusercontent.com/scito/extract_otp_secrets/master/example_export.txt
 *    （原始密钥为该博客公开演示常量，base32 一族见各测试注释）
 *  - 向量二：https://raw.githubusercontent.com/scito/extract_otp_secrets/master/tests/data/test_plus_problem_export.txt
 *    （scito 合成测试数据，专用于回归「裸 + 被 query 解析器解成空格」的 plus-problem）
 *  以上 URI 与迁移格式核对材料给出的向量逐字符一致（该材料已对 scito 源文件做过逐字符 diff）。
 * 合成字节一律在测试内手工构造（tag/varint 小工厂），种子字节用自造常量，不来自任何真实库。
 *
 * 覆盖：公开向量对拍、roundtrip 字节级比对、字段号钉死、枚举边界、恶意输入矩阵（截断/悬空 tag/
 * LEN 越界/超大 varint/未知字段/group/空批次/URI 与 Base64 拒收面）、编码排除点名、错误文案纪律。
 */
import { describe, expect, it } from 'vitest'

import { decodeBase64Standard, encodeBase64Standard } from '../src/core/base64.js'
import { decodeBase32, encodeBase32 } from '../src/core/base32.js'
import {
  decodeMigrationData,
  decodeMigrationUri,
  encodeMigrationUri,
  type MigrationRawEntry,
} from '../src/core/migration.js'
import { createEmptyPayload, validatePayload, type TotpEntry } from '../src/core/schema.js'

// —— 公开向量（出处见文件头注释）——————————————————————————————————————

/** 向量一：TOTP，issuer=raspberrypi，name=pi@raspberrypi（%2B 形态，padding 0）。 */
const VECTOR_PI =
  'otpauth-migration://offline?data=CjUKEPqlBekzoNEukL7qlsjBCDYSDnBpQHJhc3BiZXJyeXBpGgtyYXNwYmVycnlwaSABKAEwAhABGAEgACjr4JKK%2B%2F%2F%2F%2F%2F8B'
/** 向量二：4×TOTP，裸 + / = / 形态（plus-problem 回归），padding 2。 */
const VECTOR_PLUS_PROBLEM =
  'otpauth-migration://offline?data=ClEKFAciUeGF4aS6IDCvMv99ySZ1ekKsEiVTZXJlbml0eUxhYnM6dGVzdDFAc2VyZW5pdHlsYWJzLmNvLnVrGgxTZXJlbml0eUxhYnMgASgBMAIKUQoUkIY8/fbrHZWTb4CBln18lvqt0HcSJVNlcmVuaXR5TGFiczp0ZXN0MkBzZXJlbml0eWxhYnMuY28udWsaDFNlcmVuaXR5TGFicyABKAEwAgpRChScf+1/Ua4d4gCY0W/7fj9VBkM9PBIlU2VyZW5pdHlMYWJzOnRlc3QzQHNlcmVuaXR5bGFicy5jby51axoMU2VyZW5pdHlMYWJzIAEoATACClEKFG6Qu0ryTSFA/l5rmvTIXtNeb5LtEiVTZXJlbml0eUxhYnM6dGVzdDRAc2VyZW5pdHlsYWJzLmNvLnVrGgxTZXJlbml0eUxhYnMgASgBMAIQARgBIAAogtTa1vz/////AQ=='
/** 向量三：HOTP，name=hotp demo，counter=4，issuer 缺省（%2B/%3D 形态）。 */
const VECTOR_HOTP =
  'otpauth-migration://offline?data=CiUKEPqlBekzoNEukL7qlsjBCDYSCWhvdHAgZGVtbyABKAEwATgEEAEYASAAKNuv15j6%2F%2F%2F%2F%2FwE%3D'
/** 向量四：TOTP，name 含非 ASCII UTF-8（¿äÄéÉ），issuer 缺省（%2B/%3D 形态）。 */
const VECTOR_UTF8 =
  'otpauth-migration://offline?data=CjYKEPqlBekzoNEukL7qlsjBCDYSHGVuY29kaW5nOiDCv8Okw4TDqcOJPyAoZGVtbykgASgBMAIQARgBIAAorfCurv%2F%2F%2F%2F%2F%2FAQ%3D%3D'

/** 向量一的种子：该博客公开演示常量的 Base32（出处：example_export.txt）。整串单行写出——
 * 该公开常量已连同出处注明进 check-no-secret.mjs 的 ALLOWED_BASE32 白名单，不再拆串规避。 */
const PI_SECRET_B32 = '7KSQL2JTUDIS5EF65KLMRQIIGY'

// —— 测试侧小工具（测试文件允许使用全局；被测内核不用它们）——————————————————

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s)

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

function cat(parts: Uint8Array[]): Uint8Array {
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

/** 测试侧 varint 写入（与内核实现无关的独立推导，只用于合成输入字节）。 */
function tv(value: number | bigint): Uint8Array {
  let v = BigInt.asUintN(64, typeof value === 'bigint' ? value : BigInt(value))
  const out: number[] = []
  do {
    let b = Number(v & 0x7fn)
    v >>= 7n
    if (v !== 0n) b |= 0x80
    out.push(b)
  } while (v !== 0n)
  return Uint8Array.from(out)
}

const tag = (field: number, wire: number): Uint8Array => tv(BigInt((field << 3) | wire))
const tvarint = (field: number, value: number | bigint): Uint8Array => cat([tag(field, 0), tv(value)])
const tlen = (field: number, payload: Uint8Array): Uint8Array => cat([tag(field, 2), tv(payload.length), payload])
const tfixed64 = (field: number): Uint8Array => cat([tag(field, 1), new Uint8Array(8)])
const tfixed32 = (field: number): Uint8Array => cat([tag(field, 5), new Uint8Array(4)])

const SECRET16 = hexToBytes('0102030405060708090a0b0c0d0e0f10')
const fSecret = (b: Uint8Array = SECRET16): Uint8Array => tlen(1, b)
const fName = (s: string): Uint8Array => tlen(2, utf8(s))
const fIssuer = (s: string): Uint8Array => tlen(3, utf8(s))
const fAlgo = (n: number): Uint8Array => tvarint(4, BigInt(n))
const fDigits = (n: number): Uint8Array => tvarint(5, BigInt(n))
const fType = (n: number): Uint8Array => tvarint(6, BigInt(n))
const fCounter = (n: bigint): Uint8Array => tvarint(7, n)

interface ScalarOpts {
  version?: number | bigint
  size?: number
  index?: number
  id?: number | bigint
}

function synthPayload(entryMsgs: Uint8Array[], scalars: ScalarOpts = {}, extra: Uint8Array[] = []): Uint8Array {
  const parts: Uint8Array[] = entryMsgs.map((m) => tlen(1, m))
  if (scalars.version !== undefined) parts.push(tvarint(2, BigInt(scalars.version)))
  if (scalars.size !== undefined) parts.push(tvarint(3, BigInt(scalars.size)))
  if (scalars.index !== undefined) parts.push(tvarint(4, BigInt(scalars.index)))
  if (scalars.id !== undefined) parts.push(tvarint(5, BigInt(scalars.id)))
  for (const e of extra) parts.push(e)
  return cat(parts)
}

const synthUri = (bytes: Uint8Array): string =>
  `otpauth-migration://offline?data=${encodeURIComponent(encodeBase64Standard(bytes))}`

function dataParamOf(uri: string): string {
  const at = uri.indexOf('data=')
  if (at < 0) throw new Error('测试向量缺少 data 参数')
  return uri.slice(at + 'data='.length)
}

const dataB64Of = (uri: string): string => decodeURIComponent(dataParamOf(uri))

function dataBytesOf(uri: string): Uint8Array {
  const r = decodeBase64Standard(dataB64Of(uri))
  if (!r.ok) throw new Error(r.error)
  return r.bytes
}

/** 解码合成 payload 并取首条；失败时把错误抛出来让用例显眼地红。 */
function decodeOne(payloadBytes: Uint8Array): MigrationRawEntry {
  const r = decodeMigrationUri(synthUri(payloadBytes))
  if (!r.ok) throw new Error(r.error)
  if (r.entries.length !== 1) throw new Error(`预期 1 条，实际 ${r.entries.length} 条`)
  return r.entries[0] as MigrationRawEntry
}

function decodeFail(payloadBytes: Uint8Array): string {
  const r = decodeMigrationUri(synthUri(payloadBytes))
  if (r.ok) throw new Error('预期解码失败，但成功了')
  return r.error
}

/** 库内条目工厂（schema.ts 的 TotpEntry 形态）。 */
function makeEntry(over: Partial<TotpEntry> = {}): TotpEntry {
  return {
    id: 'test-entry',
    kind: 'totp',
    issuer: 'Demo',
    accountName: 'a@demo.test',
    secretBase32: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', // RFC 6238 附录 B SHA1 演示常量（20 字节）
    algo: 'SHA1',
    digits: 6,
    period: 30,
    epoch: 0,
    note: '',
    pinned: false,
    createdAt: 0,
    updatedAt: 0,
    lastUsedAt: null,
    recoveryHintAckedAt: null,
    ...over,
  }
}

/** 解码原始条目 → 库内条目（roundtrip 用）：按 otpauth.ts 的 label 惯例剥 Issuer: 前缀。 */
function rawToEntry(raw: MigrationRawEntry, over: Partial<TotpEntry> = {}): TotpEntry {
  const issuer = raw.issuer
  const accountName =
    issuer !== '' && raw.name.startsWith(`${issuer}:`) ? raw.name.slice(issuer.length + 1) : raw.name
  return makeEntry({
    issuer,
    accountName,
    secretBase32: encodeBase32(raw.secret),
    algo: raw.algo === 'MD5' ? 'SHA1' : raw.algo,
    digits: raw.digits,
    period: 30,
    epoch: 0,
    ...over,
  })
}

// —— 公开向量解码对拍 ————————————————————————————————————————————

describe('公开向量解码（出处：scito/extract_otp_secrets，见文件头注释）', () => {
  it('向量一：raspberrypi TOTP（%2B 形态），字段与公开 Base32 常量逐字节一致', () => {
    const r = decodeMigrationUri(VECTOR_PI)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.entries).toHaveLength(1)
    const e = r.entries[0] as MigrationRawEntry
    expect(e.name).toBe('pi@raspberrypi')
    expect(e.issuer).toBe('raspberrypi')
    expect(e.type).toBe('TOTP')
    expect(e.algo).toBe('SHA1')
    expect(e.digits).toBe(6)
    expect(e.counter).toBeNull()
    expect(e.secret).toHaveLength(16)
    // 种子只比对长度与逐字节等价，不回显内容（铁律③）
    const expected = decodeBase32(PI_SECRET_B32)
    expect(expected.ok).toBe(true)
    if (expected.ok) expect(Array.from(e.secret)).toEqual(Array.from(expected.bytes))
    expect(r.version).toBe(1)
    expect(r.batch).toEqual({ size: 1, index: 0, id: -1320898453 }) // 负 int32，10 字节符号扩展 varint
    expect(r.warnings).toEqual([])
  })

  it('向量二：裸 +/= 的 plus-problem 形态，4 条 SerenityLabs 条目完整解出', () => {
    const r = decodeMigrationUri(VECTOR_PLUS_PROBLEM)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.entries).toHaveLength(4)
    const names = r.entries.map((e) => e.name)
    expect(names).toEqual([
      'SerenityLabs:test1@serenitylabs.co.uk',
      'SerenityLabs:test2@serenitylabs.co.uk',
      'SerenityLabs:test3@serenitylabs.co.uk',
      'SerenityLabs:test4@serenitylabs.co.uk',
    ])
    for (const e of r.entries) {
      expect(e.issuer).toBe('SerenityLabs')
      expect(e.type).toBe('TOTP')
      expect(e.algo).toBe('SHA1')
      expect(e.digits).toBe(6)
      expect(e.secret).toHaveLength(20)
      expect(e.counter).toBeNull()
    }
    expect(r.version).toBe(1)
    // 4 条目单张 payload：batch_size=1（本批 QR 总数口径的直接证据）
    expect(r.batch).toEqual({ size: 1, index: 0, id: -891901438 })
    expect(r.warnings).toEqual([])
    // data 参数确实含裸 + / =（这就是必须保 + 原义的原因）
    expect(dataParamOf(VECTOR_PLUS_PROBLEM)).toMatch(/[+/=]/)
  })

  it('向量三：HOTP 原样带出（type=HOTP、counter=4、issuer 缺省）——拒绝交给 import 层逐条点名', () => {
    const r = decodeMigrationUri(VECTOR_HOTP)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.entries).toHaveLength(1)
    const e = r.entries[0] as MigrationRawEntry
    expect(e.name).toBe('hotp demo')
    expect(e.issuer).toBe('')
    expect(e.type).toBe('HOTP')
    expect(e.algo).toBe('SHA1')
    expect(e.digits).toBe(6)
    expect(e.counter).toBe(4n)
    expect(e.secret).toHaveLength(16)
    expect(r.version).toBe(1)
    expect(r.batch).toEqual({ size: 1, index: 0, id: -1558849573 })
    expect(r.warnings).toEqual([])
  })

  it('向量四：UTF-8 账号名（¿äÄéÉ）无损解出，issuer 缺省', () => {
    const r = decodeMigrationUri(VECTOR_UTF8)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.entries).toHaveLength(1)
    const e = r.entries[0] as MigrationRawEntry
    expect(e.name).toBe('encoding: ¿äÄéÉ? (demo)')
    expect(e.issuer).toBe('')
    expect(e.type).toBe('TOTP')
    expect(e.secret).toHaveLength(16)
    expect(r.batch).toEqual({ size: 1, index: 0, id: -171198419 })
    expect(r.warnings).toEqual([])
  })

  it('plus-problem 回归：%2B 形态与裸 + 形态解码结果完全一致', () => {
    const bare = decodeMigrationUri(VECTOR_PLUS_PROBLEM)
    const pctUri = `otpauth-migration://offline?data=${dataParamOf(VECTOR_PLUS_PROBLEM)
      .replaceAll('+', '%2B')
      .replaceAll('/', '%2F')
      .replaceAll('=', '%3D')}`
    expect(decodeMigrationUri(pctUri)).toEqual(bare)
  })

  it('decodeMigrationData 与 decodeMigrationUri 等价（裸 Base64 参数口径）', () => {
    expect(decodeMigrationData(dataB64Of(VECTOR_PI))).toEqual(decodeMigrationUri(VECTOR_PI))
    expect(decodeMigrationData(dataB64Of(VECTOR_PLUS_PROBLEM))).toEqual(decodeMigrationUri(VECTOR_PLUS_PROBLEM))
  })

  it('fragment 剥离、scheme/host 大小写不敏感、首尾空白容忍', () => {
    expect(decodeMigrationUri(VECTOR_PI + '#some-fragment')).toEqual(decodeMigrationUri(VECTOR_PI))
    expect(decodeMigrationUri(`OTPAUTH-MIGRATION://OFFLINE?data=${dataParamOf(VECTOR_PI)}`)).toEqual(
      decodeMigrationUri(VECTOR_PI),
    )
    expect(decodeMigrationUri(`  ${VECTOR_PI} \n`)).toEqual(decodeMigrationUri(VECTOR_PI))
  })
})

// —— roundtrip：解码 → 以原 batch_id 重编码 → 逐字节比对 ——————————————————

describe('roundtrip —— 解码 → 重编码逐字节比对', () => {
  it('迁移 URI 排除恢复码，完整库 JSON 往返仍保留', () => {
    const withRecovery = makeEntry({ recoveryCodes: 'AbC-0001\nXyZ-0002' })
    const enc = encodeMigrationUri([withRecovery], { batchId: 1 })
    expect(enc.ok).toBe(true)
    if (!enc.ok) return
    expect(enc.uri).not.toContain('AbC-0001')
    expect(enc.uri).not.toContain('XyZ-0002')
    const decoded = decodeMigrationUri(enc.uri)
    expect(JSON.stringify(decoded)).not.toContain('recoveryCodes')
    expect(JSON.stringify(decoded)).not.toContain('AbC-0001')
    const full = { ...createEmptyPayload(), entries: [withRecovery] }
    const validated = validatePayload(JSON.parse(JSON.stringify(full)))
    expect(validated.ok).toBe(true)
    if (validated.ok) expect(validated.payload.entries[0]!.recoveryCodes).toBe('AbC-0001\nXyZ-0002')
  })

  it('向量二 4 条目 byte-identical（dataB64 与原向量解码结果逐字节一致）', () => {
    const d = decodeMigrationUri(VECTOR_PLUS_PROBLEM)
    expect(d.ok).toBe(true)
    if (!d.ok) return
    const enc = encodeMigrationUri(d.entries.map((raw) => rawToEntry(raw)), { batchId: d.batch.id })
    expect(enc.ok).toBe(true)
    if (!enc.ok) return
    expect(enc.excluded).toEqual([])
    expect(enc.dataB64).toBe(dataB64Of(VECTOR_PLUS_PROBLEM))
    expect(decodeMigrationUri(enc.uri)).toEqual(d)
  })

  it('向量四 UTF-8 整条 URI 逐字符一致（含 percent 形态）', () => {
    const d = decodeMigrationUri(VECTOR_UTF8)
    expect(d.ok).toBe(true)
    if (!d.ok) return
    const enc = encodeMigrationUri(d.entries.map((raw) => rawToEntry(raw)), { batchId: d.batch.id })
    expect(enc.ok).toBe(true)
    if (!enc.ok) return
    expect(enc.uri).toBe(VECTOR_UTF8)
  })

  it('向量一语义 roundtrip：GA 历史标签形态（name 不带 issuer 前缀）与本 App 的 Issuer:account 惯例', () => {
    // 向量一的 name=pi@raspberrypi、issuer=raspberrypi 是 GA 早期不带前缀的标签形态；
    // 本 App 导出统一按 otpauth.ts 的 label 惯例写 "Issuer:account"，故该向量是
    // 「字段级一致、非字节一致」—— 重编码后 name=raspberrypi:pi@raspberrypi，其余逐字段一致。
    const d = decodeMigrationUri(VECTOR_PI)
    expect(d.ok).toBe(true)
    if (!d.ok) return
    const enc = encodeMigrationUri(d.entries.map((raw) => rawToEntry(raw)), { batchId: d.batch.id })
    expect(enc.ok).toBe(true)
    if (!enc.ok) return
    expect(enc.dataB64).not.toBe(dataB64Of(VECTOR_PI))
    const re = decodeMigrationUri(enc.uri)
    expect(re.ok).toBe(true)
    if (!re.ok) return
    const e0 = re.entries[0] as MigrationRawEntry
    expect(e0.name).toBe('raspberrypi:pi@raspberrypi')
    expect(e0.issuer).toBe('raspberrypi')
    expect(Array.from(e0.secret)).toEqual(Array.from((d.entries[0] as MigrationRawEntry).secret))
    expect(e0.type).toBe('TOTP')
    expect(e0.algo).toBe('SHA1')
    expect(e0.digits).toBe(6)
    expect(e0.counter).toBeNull()
    expect(re.batch.id).toBe(-1320898453)
    expect(re.warnings).toEqual([])
  })

  it('负 batch_id 按 10 字节符号扩展 varint 编码（GA 的 int32 负值 wire 形态）', () => {
    const enc = encodeMigrationUri([makeEntry()], { batchId: -1 })
    expect(enc.ok).toBe(true)
    if (!enc.ok) return
    const bytes = decodeBase64Standard(enc.dataB64)
    expect(bytes.ok).toBe(true)
    if (!bytes.ok) return
    // 外层尾 17 字节：version=1、batch_size=1、batch_index=0（0 也显式上 wire）、batch_id=-1（10 字节）
    expect(Array.from(bytes.bytes.slice(-17))).toEqual([
      0x10, 0x01, 0x18, 0x01, 0x20, 0x00, 0x28, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01,
    ])
  })
})

// —— 字段号钉死：构造字节级断言 ——————————————————————————————————————

describe('字段号钉死（构造字节级断言）', () => {
  it('单条最小条目编码 → 手写字节字面量逐字节一致', () => {
    const enc = encodeMigrationUri([makeEntry({ issuer: 'A', accountName: 'b', secretBase32: 'GEZDGNBV' })], {
      batchId: 5,
    })
    expect(enc.ok).toBe(true)
    if (!enc.ok) return
    // 期望字节按格式要点手写推导（字段号出处见 migration.ts 注释）：
    //   内层 OtpParameters：1 secret="12345"（GEZDGNBV，RFC 4648 演示向量）| 2 name="A:b" |
    //     3 issuer="A" | 4 algorithm=1 | 5 digits=1 | 6 type=2 → 共 21 字节
    //   外层 MigrationPayload：1 <内层> | 2 version=1 | 3 batch_size=1 | 4 batch_index=0 | 5 batch_id=5
    const expectedHex = '0a150a0531323334351203413a621a01412001280130021001180120002805'
    expect(enc.dataB64).toBe('ChUKBTEyMzQ1EgNBOmIaAUEgASgBMAIQARgBIAAoBQ==')
    expect(enc.uri).toBe('otpauth-migration://offline?data=ChUKBTEyMzQ1EgNBOmIaAUEgASgBMAIQARgBIAAoBQ%3D%3D')
    const decoded = decodeBase64Standard(enc.dataB64)
    expect(decoded.ok).toBe(true)
    if (decoded.ok) expect(Array.from(decoded.bytes)).toEqual(Array.from(hexToBytes(expectedHex)))
  })

  it('字段乱序解析（protobuf 不保证顺序，repeated 依出现序追加）', () => {
    const msg = cat([fType(2), fAlgo(1), fDigits(1), fIssuer('Demo'), fName('user@demo.test'), fSecret()])
    const r = decodeMigrationUri(synthUri(synthPayload([msg], { version: 1, size: 1, index: 0, id: 7 })))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const e = r.entries[0] as MigrationRawEntry
    expect(e.type).toBe('TOTP')
    expect(e.algo).toBe('SHA1')
    expect(e.digits).toBe(6)
    expect(e.issuer).toBe('Demo')
    expect(e.name).toBe('user@demo.test')
    expect(Array.from(e.secret)).toEqual(Array.from(SECRET16))
    expect(r.batch.id).toBe(7)
  })

  it('重复标量字段 last-wins（issuer / version）', () => {
    const msg = cat([fSecret(), fName('x'), fIssuer('First'), fIssuer('Second'), fAlgo(1), fDigits(1), fType(2)])
    const r = decodeMigrationUri(synthUri(synthPayload([msg], { version: 3 }, [tvarint(2, 1n)])))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect((r.entries[0] as MigrationRawEntry).issuer).toBe('Second')
    expect(r.version).toBe(1) // 先写 3 后写 1：last-wins，且 1 不产生版本告警
    expect(r.warnings).toEqual([])
  })
})

// —— 枚举边界 ————————————————————————————————————————————————

describe('枚举边界', () => {
  const baseEntry = (...rest: Uint8Array[]): Uint8Array => cat([fSecret(), fName('u'), ...rest, fType(2)])

  it('algorithm：0/缺省→SHA1、2→SHA256、3→SHA512、4→MD5（MD5 原样带出，由 import 层点名拒收）', () => {
    expect(decodeOne(synthPayload([baseEntry(fAlgo(0))])).algo).toBe('SHA1')
    expect(decodeOne(synthPayload([baseEntry()])).algo).toBe('SHA1') // 字段 4 缺省
    expect(decodeOne(synthPayload([baseEntry(fAlgo(1))])).algo).toBe('SHA1')
    expect(decodeOne(synthPayload([baseEntry(fAlgo(2))])).algo).toBe('SHA256')
    expect(decodeOne(synthPayload([baseEntry(fAlgo(3))])).algo).toBe('SHA512')
    expect(decodeOne(synthPayload([baseEntry(fAlgo(4))])).algo).toBe('MD5')
  })

  it('algorithm ≥5：逐条点名跳过、其余照常；整批只剩坏条目时报错并带点名原因', () => {
    const good = baseEntry(fAlgo(1), fDigits(1))
    const bad = cat([fSecret(), fName('u'), fAlgo(5), fDigits(1), fType(2)])
    const r = decodeMigrationUri(synthUri(synthPayload([good, bad], { version: 1 })))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.entries).toHaveLength(1)
    expect(r.entries[0] as MigrationRawEntry).toMatchObject({ name: 'u' })
    expect(r.warnings).toHaveLength(1)
    expect(r.warnings[0]).toContain('otp_parameters[1]')
    expect(r.warnings[0]).toContain('枚举值 5')
    // 连续两条坏条目：点名序号按 wire 位置计（[1] 与 [2]），不按已接受条数
    const r2 = decodeMigrationUri(synthUri(synthPayload([good, bad, bad], { version: 1 })))
    expect(r2.ok).toBe(true)
    if (!r2.ok) return
    expect(r2.warnings[0]).toContain('otp_parameters[1]')
    expect(r2.warnings[1]).toContain('otp_parameters[2]')
    // 整批只有坏条目：整体报错，报错里保留点名原因
    const err = decodeFail(synthPayload([bad], { version: 1 }))
    expect(err).toContain('otp_parameters[0]')
    expect(err).toContain('枚举值 5')
  })

  it('digits：0/缺省/1→6、2→8、其它数值原样带出（由 import 层拒收）', () => {
    expect(decodeOne(synthPayload([baseEntry(fDigits(0))])).digits).toBe(6)
    expect(decodeOne(synthPayload([baseEntry()])).digits).toBe(6) // 字段 5 缺省
    expect(decodeOne(synthPayload([baseEntry(fDigits(1))])).digits).toBe(6)
    expect(decodeOne(synthPayload([baseEntry(fDigits(2))])).digits).toBe(8)
    expect(decodeOne(synthPayload([baseEntry(fDigits(3))])).digits).toBe(3)
    expect(decodeOne(synthPayload([baseEntry(fDigits(7))])).digits).toBe(7)
    expect(decodeOne(synthPayload([baseEntry(fDigits(9))])).digits).toBe(9)
  })

  it('OtpType：0/缺省→null（非法条目，不静默回退 TOTP）、1→HOTP、2→TOTP、≥3 点名跳过', () => {
    const noType = cat([fSecret(), fName('u'), fAlgo(1), fDigits(1)])
    expect(decodeOne(synthPayload([noType])).type).toBeNull()
    // 显式构造（不经 baseEntry —— 它会追加 type=2，重复字段 last-wins 会盖掉边界值）
    expect(decodeOne(synthPayload([cat([fSecret(), fName('u'), fAlgo(1), fDigits(1), fType(0)])])).type).toBeNull()
    expect(decodeOne(synthPayload([cat([fSecret(), fName('u'), fAlgo(1), fDigits(1), fType(1)])])).type).toBe('HOTP')
    expect(decodeOne(synthPayload([cat([fSecret(), fName('u'), fAlgo(1), fDigits(1), fType(2)])])).type).toBe('TOTP')
    const bad = cat([fSecret(), fName('u'), fAlgo(1), fDigits(1), fType(3)])
    const r = decodeMigrationUri(synthUri(synthPayload([baseEntry(fType(2)), bad], { version: 1 })))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.entries).toHaveLength(1)
    expect(r.warnings[0]).toContain('otp_parameters[1]')
    expect(r.warnings[0]).toContain('OtpType')
  })

  it('counter：缺省→null、0 为 0n（区分缺省与零）、uint64 上限可带出、TOTP 带 counter 也原样带出', () => {
    expect(decodeOne(synthPayload([baseEntry(fType(2))])).counter).toBeNull()
    expect(decodeOne(synthPayload([baseEntry(fType(1), fCounter(0n))])).counter).toBe(0n)
    expect(decodeOne(synthPayload([baseEntry(fType(1), fCounter(18446744073709551615n))])).counter).toBe(
      18446744073709551615n,
    )
    expect(decodeOne(synthPayload([baseEntry(fType(2), fCounter(4n))])).counter).toBe(4n)
  })

  it('version：>1 告警并照常解析（向后兼容）、0/缺省按 1 解释、负值报错', () => {
    const r2 = decodeMigrationUri(synthUri(synthPayload([cat([fSecret(), fName('u'), fAlgo(1), fDigits(1), fType(2)])], { version: 2 })))
    expect(r2.ok).toBe(true)
    if (!r2.ok) return
    expect(r2.version).toBe(2)
    expect(r2.warnings).toHaveLength(1)
    expect(r2.warnings[0]).toContain('version=2')
    expect(r2.entries).toHaveLength(1)
    const rNone = decodeMigrationUri(synthUri(synthPayload([cat([fSecret(), fName('u'), fType(2)])])))
    expect(rNone.ok).toBe(true)
    if (rNone.ok) expect(rNone.version).toBe(1)
    const rZero = decodeMigrationUri(synthUri(synthPayload([cat([fSecret(), fName('u'), fType(2)])], { version: 0 })))
    expect(rZero.ok).toBe(true)
    if (rZero.ok) expect(rZero.version).toBe(1)
    expect(decodeFail(synthPayload([cat([fSecret(), fName('u'), fType(2)])], { version: -1 }))).toContain(
      'version 为负值',
    )
  })

  it('batch 标量按 int32 解释：正上界、负下界、非符号扩展的超界值按低 32 位截断（protobuf int32 语义）', () => {
    const withId = (id: number | bigint) => {
      const r = decodeMigrationUri(synthUri(synthPayload([cat([fSecret(), fName('u'), fType(2)])], { id })))
      return r.ok ? r : null
    }
    const rMax = withId(2147483647)
    if (rMax) expect(rMax.batch.id).toBe(2147483647)
    const rMin = decodeMigrationUri(synthUri(synthPayload([cat([fSecret(), fName('u'), fType(2)])], { id: -2147483648 })))
    if (rMin.ok) expect(rMin.batch.id).toBe(-2147483648)
    // varint 4000000000（5 字节、非符号扩展）：按 int32 截断 = -294967296（与主流 protobuf 解析器一致）
    const rTrunc = decodeMigrationUri(synthUri(synthPayload([cat([fSecret(), fName('u'), fType(2)])], { id: 4000000000 })))
    if (rTrunc.ok) expect(rTrunc.batch.id).toBe(-294967296)
  })
})

// —— 恶意输入矩阵 ————————————————————————————————————————————————

describe('恶意输入矩阵', () => {
  it('URI 层拒收面（错误不回显输入）', () => {
    const cases: Array<[string, RegExp]> = [
      ['https://example.com', /迁移链接/],
      ['otpauth://offline?data=QUJD', /迁移链接/],
      ['otpauth-migration://foo?data=QUJD', /offline/],
      ['otpauth-migration://offline/data?data=QUJD', /offline/],
      ['otpauth-migration://offline', /data 查询参数/],
      ['otpauth-migration://offline?foo=1', /只接受 data/],
      ['otpauth-migration://offline?foo=1&data=QUJD', /只接受 data/],
      ['otpauth-migration://offline?data=QUJD&data=QUJD', /出现多次/],
      ['otpauth-migration://offline?data=%2', /percent/],
      ['otpauth-migration://offline?data=%G1', /percent/],
      ['otpauth-migration://offline?data=', /不含任何条目/],
      ['otpauth-migration://offline?data=%C3%A9', /非 ASCII/],
    ]
    for (const [input, pattern] of cases) {
      const r = decodeMigrationUri(input)
      expect(r.ok, input).toBe(false)
      if (!r.ok) expect(r.error).toMatch(pattern)
    }
  })

  it('Base64 层拒收面：长度 %4、padding 位置、字母表（含 URL-safe 字符不收）', () => {
    const cases: Array<[string, RegExp]> = [
      ['ABC', /4 的倍数/],
      ['ABCDE', /4 的倍数/],
      ['AB*=', /字母表/],
      ['AB=C', /之后又出现数据字符/],
      ['A===', /padding 最多 2/],
      ['====', /padding/], // 4 个 '='：先命中「最多 2 个」判据，同样是拒收
      ['AB-C', /字母表/], // RFC 4648 §5 URL-safe 变体不在口径内
    ]
    for (const [input, pattern] of cases) {
      const r = decodeMigrationData(input)
      expect(r.ok, input).toBe(false)
      if (!r.ok) expect(r.error).toMatch(pattern)
    }
    // 正向 sanity：RFC 4648 §10 演示向量
    expect(decodeBase64Standard('QUJD').ok).toBe(true)
    const ab = decodeBase64Standard('AB==')
    expect(ab.ok).toBe(true)
    if (ab.ok) expect(ab.bytes).toHaveLength(1)
  })

  it('protobuf 截断：从每个截断点重建 data，要么干净报错、要么条目不增——绝不 fabricated、绝不抛异常', () => {
    const full = dataBytesOf(VECTOR_PLUS_PROBLEM)
    expect(full.length).toBeGreaterThan(100)
    for (let n = 0; n <= full.length; n++) {
      const r = decodeMigrationData(encodeBase64Standard(full.slice(0, n)))
      if (r.ok) {
        expect(r.entries.length, `截断点 ${n}`).toBeLessThanOrEqual(4)
        // 4 条全在而整体 ok，只可能是「条目完整、外层标量被截断」（batch 回落缺省值）或完整 payload；
        // 任何字段内部被切断都必须报错，绝不带出伪造条目
        if (r.entries.length === 4) expect([0, -891901438], `截断点 ${n}`).toContain(r.batch.id)
        expect(r.warnings, `截断点 ${n}`).toEqual([])
      } else {
        expect(r.error.length, `截断点 ${n}`).toBeGreaterThan(0)
      }
    }
    // 指定位置的报错内容：悬空 tag（有 tag 无值）
    const dangling = decodeMigrationData(encodeBase64Standard(full.slice(0, full.length - 5)))
    expect(dangling.ok).toBe(false)
    if (!dangling.ok) expect(dangling.error).toMatch(/截断/)
    // 中段 LEN 声明越界
    const overflow = decodeMigrationData(encodeBase64Standard(cat([new Uint8Array([0x0a]), tv(1000n)])))
    expect(overflow.ok).toBe(false)
    if (!overflow.ok) expect(overflow.error).toMatch(/LEN.*越过/)
    // 10 字节声明长度的 LEN（巨大值 2^63）：只报越界，不做分配
    const hugeLen = decodeMigrationData(encodeBase64Standard(cat([new Uint8Array([0x0a]), tv(0x8000000000000000n)])))
    expect(hugeLen.ok).toBe(false)
    if (!hugeLen.ok) expect(hugeLen.error).toMatch(/LEN.*越过/)
  })

  it('超大 varint：第 10 字节溢出 / 超过 10 字节 / 有效 64 位上界', () => {
    // 字段 5（batch_id）tag 后跟 9×0x80 + 0x02：10 字节读完但第 10 字节 > 0x01 → 超过 64 位
    const over64 = decodeFail(synthPayload([], {}, [cat([tag(5, 0), new Uint8Array(9).fill(0x80), new Uint8Array([0x02])])]))
    expect(over64).toMatch(/超过 64 位/)
    // 11 字节 varint → 超过 10 字节上限（第 10 字节仍带 MSB）
    const tooLong = decodeFail(synthPayload([], {}, [cat([tag(6, 0), new Uint8Array(10).fill(0x80), new Uint8Array([0x01])])]))
    expect(tooLong).toMatch(/超过 10 字节/)
    // 合法 10 字节 varint（uint64 上界）作为 counter 可带出
    const okMsg = cat([fSecret(), fName('u'), fAlgo(1), fDigits(1), fType(1), fCounter(18446744073709551615n)])
    const r = decodeMigrationUri(synthUri(synthPayload([okMsg], { version: 1 })))
    expect(r.ok).toBe(true)
    if (r.ok) expect((r.entries[0] as MigrationRawEntry).counter).toBe(18446744073709551615n)
  })

  it('wire 3/4（group，已废弃）与非法 wire type、字段号 0 一律拒绝', () => {
    expect(decodeFail(synthPayload([], {}, [new Uint8Array([0x0b])]))).toMatch(/wire type 3/)
    expect(decodeFail(synthPayload([], {}, [new Uint8Array([0x0c])]))).toMatch(/wire type 4/)
    expect(decodeFail(synthPayload([], {}, [new Uint8Array([0x36])]))).toMatch(/非法 wire type 6/)
    expect(decodeFail(synthPayload([], {}, [new Uint8Array([0x00])]))).toMatch(/字段号 0/)
  })

  it('未知字段按 wire 类型跳过：外层字段 6-9、内层字段 8 unique_id 与 9-11', () => {
    const outerExtras = [tvarint(6, 300n), tfixed64(7), tlen(8, utf8('outer-unknown')), tfixed32(9)]
    const r = decodeMigrationUri(
      synthUri(synthPayload([cat([fSecret(), fName('u'), fAlgo(1), fDigits(1), fType(2)])], { version: 1, id: 1 }, outerExtras)),
    )
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.entries).toHaveLength(1)
    expect((r.entries[0] as MigrationRawEntry).name).toBe('u')
    expect(r.warnings).toEqual([])
    // 内层未知字段：字段 8 即 dim13 ② 记录的 unique_id（新版 GA 才有）
    const innerExtras = [tlen(8, utf8('unique-id-value')), tvarint(9, 1n), tfixed64(10), tfixed32(11)]
    const e = decodeOne(synthPayload([cat([fSecret(), fName('u'), fAlgo(1), fDigits(1), fType(2), ...innerExtras])], { version: 1 }))
    expect(e.name).toBe('u')
    expect(e.type).toBe('TOTP')
  })

  it('空批次：data 为空、只有外层标量、完全空字节 → 一律报错不静默成功', () => {
    expect(decodeMigrationData('')).toMatchObject({ ok: false })
    const r1 = decodeMigrationData('')
    if (!r1.ok) expect(r1.error).toMatch(/不含任何条目/)
    expect(decodeFail(synthPayload([], { version: 1, size: 1, index: 0, id: 5 }))).toMatch(/不含任何条目/)
    const r2 = decodeMigrationUri(synthUri(new Uint8Array(0)))
    expect(r2.ok).toBe(false)
    if (!r2.ok) expect(r2.error).toMatch(/不含任何条目/)
  })

  it('错误文案纪律：所有报错只含位置与原因，不含输入片段（data/种子）', () => {
    const sample = dataB64Of(VECTOR_PLUS_PROBLEM).slice(0, 32)
    const runs64 = /[A-Za-z0-9+/=]{24,}/
    const runs32 = /[A-Z2-7]{20,}/
    const errors: string[] = []
    const push = (r: { ok: boolean; error?: string }): void => {
      if (!r.ok && r.error) errors.push(r.error)
    }
    for (const bad of [
      'https://example.com',
      'otpauth-migration://foo?data=QUJD',
      'otpauth-migration://offline?data=%2',
      'otpauth-migration://offline?data=%C3%A9',
      'otpauth-migration://offline?data=',
      'otpauth-migration://offline?data=AB=C',
    ]) {
      push(decodeMigrationUri(bad))
    }
    push(decodeMigrationData('ABC'))
    push(decodeMigrationData('AB-C'))
    push(decodeMigrationUri(synthUri(synthPayload([], {}, [new Uint8Array([0x0b])]))))
    push(decodeMigrationUri(synthUri(synthPayload([], {}, [cat([new Uint8Array([0x0a]), tv(1000n)])]))))
    push(decodeMigrationUri(synthUri(synthPayload([cat([fSecret(), fName('u'), fAlgo(5)])], { version: 1 }))))
    push(decodeMigrationUri(synthUri(synthPayload([cat([fSecret(), fName('u'), fType(7)])], { version: 1 }))))
    push(decodeMigrationUri(synthUri(synthPayload([cat([fSecret(), tlen(2, new Uint8Array([0xff, 0xfe]))])], { version: 1 }))))
    push(decodeMigrationUri(synthUri(cat([new Uint8Array([0x0a]), tv(0x8000000000000000n)]))))
    for (const msg of errors) {
      expect(runs64.test(msg), msg).toBe(false)
      expect(runs32.test(msg), msg).toBe(false)
      expect(msg).not.toContain(sample)
      expect(msg).not.toContain(PI_SECRET_B32)
    }
    expect(errors.length).toBeGreaterThan(8)
  })
})

// —— encodeMigrationUri：GA-style 编码与排除点名 ————————————————————————————

describe('encodeMigrationUri —— 排除点名（Blocker-1 口径）', () => {
  it('epoch≠0 / period≠30 / digits=7 逐条进 excluded，理由点名格式限制', () => {
    const clean = makeEntry({ issuer: 'Keep', accountName: 'k' })
    // epoch≠0：迁移格式没有 T0 字段
    const encEpoch = encodeMigrationUri([makeEntry({ issuer: 'Old', accountName: 'x', epoch: 1234567890 }), clean], {
      batchId: 1,
    })
    expect(encEpoch.ok).toBe(true)
    if (!encEpoch.ok) return
    expect(encEpoch.excluded).toHaveLength(1)
    expect(encEpoch.excluded[0]).toMatchObject({ label: 'Old (x)' })
    expect(encEpoch.excluded[0]?.reason).toContain('epoch')
    expect(decodeMigrationUri(encEpoch.uri)).toMatchObject({ ok: true })

    // period≠30：迁移格式无 period 字段（GA 固定 30 秒）
    const encPeriod = encodeMigrationUri([makeEntry({ issuer: 'Slow', accountName: 's', period: 60 }), clean], {
      batchId: 1,
    })
    expect(encPeriod.ok).toBe(true)
    if (!encPeriod.ok) return
    expect(encPeriod.excluded).toHaveLength(1)
    expect(encPeriod.excluded[0]?.reason).toContain('period')
    expect(encPeriod.excluded[0]?.reason).toContain('30 秒')

    // digits=7：DigitCount 枚举只有 6/8
    const encDigits = encodeMigrationUri([makeEntry({ issuer: 'Odd', accountName: 'd', digits: 7 }), clean], {
      batchId: 1,
    })
    expect(encDigits.ok).toBe(true)
    if (!encDigits.ok) return
    expect(encDigits.excluded).toHaveLength(1)
    expect(encDigits.excluded[0]?.reason).toContain('6 / 8')

    // 唯一条目被排除 → 整体报错
    const solo = encodeMigrationUri([makeEntry({ digits: 7 })], { batchId: 1 })
    expect(solo.ok).toBe(false)
    if (!solo.ok) expect(solo.error).toMatch(/全部.*排除|没有条目/)
  })

  it('多项违规合并为一条点名（分号连接），payload 不含被排除条目', () => {
    const multiBad = makeEntry({ issuer: 'Multi', accountName: 'm', epoch: 1, period: 60, digits: 7 })
    const clean = makeEntry({ issuer: 'Keep', accountName: 'k' })
    const enc = encodeMigrationUri([multiBad, clean], { batchId: 1 })
    expect(enc.ok).toBe(true)
    if (!enc.ok) return
    expect(enc.excluded).toHaveLength(1)
    const reason = enc.excluded[0]?.reason ?? ''
    expect(reason).toContain('epoch')
    expect(reason).toContain('30 秒')
    expect(reason).toContain('6 / 8')
    const re = decodeMigrationUri(enc.uri)
    expect(re.ok).toBe(true)
    if (re.ok) expect(re.entries).toHaveLength(1)
  })

  it('混合批次：payload 只含可表达条目，excluded 逐条点名（label = issuer (account)）', () => {
    const clean = makeEntry({ issuer: 'GitHub', accountName: 'a@b.c' })
    const exclEpoch = makeEntry({ issuer: 'Old', accountName: 'x@y.z', epoch: 1234567890 })
    const exclDigits = makeEntry({ issuer: 'Bank', accountName: 'z@w.v', digits: 7 })
    const enc = encodeMigrationUri([clean, exclEpoch, makeEntry({ issuer: 'Other', accountName: 'o@p.q' }), exclDigits], {
      batchId: 42,
    })
    expect(enc.ok).toBe(true)
    if (!enc.ok) return
    expect(enc.excluded).toHaveLength(2)
    expect(enc.excluded[0]).toMatchObject({ label: 'Old (x@y.z)' })
    expect(enc.excluded[0]?.reason).toContain('epoch')
    expect(enc.excluded[1]).toMatchObject({ label: 'Bank (z@w.v)' })
    expect(enc.excluded[1]?.reason).toContain('6 / 8')
    const re = decodeMigrationUri(enc.uri)
    expect(re.ok).toBe(true)
    if (!re.ok) return
    expect(re.entries).toHaveLength(2)
    expect((re.entries[0] as MigrationRawEntry).name).toBe('GitHub:a@b.c')
    expect((re.entries[1] as MigrationRawEntry).name).toBe('Other:o@p.q')
    expect(re.batch).toEqual({ size: 1, index: 0, id: 42 })
    expect(re.warnings).toEqual([])
  })

  it('全部被排除 / 空输入 → 报错', () => {
    const all = encodeMigrationUri([makeEntry({ digits: 7 }), makeEntry({ period: 60 })], { batchId: 1 })
    expect(all.ok).toBe(false)
    if (!all.ok) expect(all.error).toMatch(/全部.*排除|没有条目/)
    expect(encodeMigrationUri([], { batchId: 1 })).toMatchObject({ ok: false })
    const empty = encodeMigrationUri([], { batchId: 1 })
    if (!empty.ok) expect(empty.error).toContain('没有条目可导出')
  })

  it('batchId 注入校验：必须 32 位整数（可为负、可为 0）', () => {
    for (const bad of [1.5, NaN, Infinity, 2147483648, -2147483649]) {
      expect(encodeMigrationUri([makeEntry()], { batchId: bad }).ok).toBe(false)
    }
    for (const good of [-2147483648, 0, 2147483647]) {
      const r = encodeMigrationUri([makeEntry()], { batchId: good })
      expect(r.ok).toBe(true)
      if (r.ok) {
        const re = decodeMigrationUri(r.uri)
        if (re.ok) expect(re.batch.id).toBe(good)
      }
    }
  })

  it('SHA256 / SHA512 / 8 位条目正常写出并可回读', () => {
    for (const algo of ['SHA256', 'SHA512'] as const) {
      const enc = encodeMigrationUri([makeEntry({ algo })], { batchId: 1 })
      expect(enc.ok).toBe(true)
      if (!enc.ok) return
      expect(enc.excluded).toEqual([])
      const re = decodeMigrationUri(enc.uri)
      expect(re.ok).toBe(true)
      if (re.ok) expect((re.entries[0] as MigrationRawEntry).algo).toBe(algo)
    }
    const enc8 = encodeMigrationUri([makeEntry({ digits: 8 })], { batchId: 1 })
    expect(enc8.ok).toBe(true)
    if (enc8.ok) {
      expect(enc8.excluded).toEqual([])
      const re = decodeMigrationUri(enc8.uri)
      if (re.ok) expect((re.entries[0] as MigrationRawEntry).digits).toBe(8)
    }
  })

  it('无 issuer 条目：label 用账号名、name 不带前缀、issuer 字段不上 wire', () => {
    const enc = encodeMigrationUri([makeEntry({ issuer: '', accountName: 'solo' })], { batchId: 1 })
    expect(enc.ok).toBe(true)
    if (!enc.ok) return
    expect(enc.excluded).toEqual([])
    const re = decodeMigrationUri(enc.uri)
    expect(re.ok).toBe(true)
    if (!re.ok) return
    const e = re.entries[0] as MigrationRawEntry
    expect(e.name).toBe('solo')
    expect(e.issuer).toBe('')
  })
})

// —— encode → decode 往返（确定性组合矩阵）———————————————————————————

describe('encode → decode 往返（确定性组合矩阵）', () => {
  it('3 算法 × 2 位数 × 有无 issuer = 12 组合，字段全部一致', () => {
    for (const algo of ['SHA1', 'SHA256', 'SHA512'] as const) {
      for (const digits of [6, 8] as const) {
        for (const withIssuer of [true, false]) {
          const entry = makeEntry({ algo, digits, issuer: withIssuer ? 'I' : '', accountName: 'acct' })
          const enc = encodeMigrationUri([entry], { batchId: 7 })
          expect(enc.ok, `${algo}/${digits}/${withIssuer}`).toBe(true)
          if (!enc.ok) return
          expect(enc.excluded).toEqual([])
          const re = decodeMigrationUri(enc.uri)
          expect(re.ok, `${algo}/${digits}/${withIssuer}`).toBe(true)
          if (!re.ok) return
          const e = re.entries[0] as MigrationRawEntry
          expect(e.algo).toBe(algo)
          expect(e.digits).toBe(digits)
          expect(e.type).toBe('TOTP')
          expect(e.counter).toBeNull()
          expect(e.issuer).toBe(withIssuer ? 'I' : '')
          expect(e.name).toBe(withIssuer ? 'I:acct' : 'acct')
          expect(encodeBase32(e.secret)).toBe(entry.secretBase32)
          expect(re.batch.id).toBe(7)
          expect(re.warnings).toEqual([])
        }
      }
    }
  })
})
