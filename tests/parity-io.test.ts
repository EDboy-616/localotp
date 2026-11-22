/**
 * 导入导出内核 —— 独立第二实现对拍（parity-io）。
 *
 * 立场（与 scripts/selftest.mjs、tests/aegis-node-port.mjs 同源）：本文件是**独立第二实现**，
 * 只 import 生产公开函数做调用，不读 src/core/aegis.ts / src/core/migration.ts 的实现；
 * 全部 Aegis 容器编解码、protobuf 编解码、Base32/Base64、TOTP 在 tests/parity-io-codec.mjs
 * 里按格式要点从零手写（node:crypto 只允许待在 .mjs，沿用仓库 aegis-node-port.mjs 模式）：
 * - Aegis v1：UTF-8 JSON 文本容器（无任何二进制元素），header.slots + header.params 双层
 *   AES-256-GCM（key=32B/nonce=12B/tag=16B，无 AAD），KDF=scrypt N=2^15/r=8/p=1/dkLen=32，
 *   db 为 Base64(带填充) 密文（tag 在 header.params.tag 单独存）；
 * - otpauth-migration：URI = otpauth-migration://offline?data=<标准字母表 Base64，percent 编码>，
 *   protobuf 字段 1=otp_parameters(repeated LEN) 2=version 3=batch_size 4=batch_index 5=batch_id(int32，
 *   可负、按符号扩展 10 字节 varint)；OtpParameters 字段 1=secret(bytes) 2=name 3=issuer(空省略)
 *   4=algorithm(0未指定/1=SHA1/2=SHA256/3=SHA512/4=MD5) 5=digits(0未指定/1=SIX/2=EIGHT)
 *   6=type(0未指定/1=HOTP/2=TOTP) 7=counter(int64 varint，仅 HOTP)；GA 口径外层标量恒显式、
 *   条目内零值/空串省略；未知字段按 wire type 跳过，wire 3/4（groups）拒收。
 *
 * 数据纪律（AGENTS 铁律②③）：种子只用 RFC 6238 附录 B 公开常量与本文件内自造固定随机串；
 * 口令用自造公开常量；日志/断言消息只报长度与对错，不回显口令。
 */
import { describe, expect, it } from 'vitest'

import {
  buildAegisDbJson,
  classifyAegis,
  parseAegisEntries,
  type AegisVaultPort,
  type ImportCandidate,
} from '../src/core/aegis.js'
import {
  decodeMigrationData,
  decodeMigrationUri,
  encodeMigrationUri,
  type MigrationRawEntry,
} from '../src/core/migration.js'
import { createEmptyPayload, makeEntry, validatePayload, type TotpEntry } from '../src/core/schema.js'
import type { HotpAlgo } from '../src/core/hotp.js'
import { totp as coreTotp } from '../src/core/totp.js'
import { createNodeAegisPort } from './aegis-node-port.mjs'
import {
  b64EncodeStd,
  bytesEqual,
  bytesFromHex,
  bytesFromUtf8,
  myAegisDecryptVault,
  myAegisEncryptVault,
  myB32Decode,
  myB32Encode,
  myB64DecodeStrict,
  myTotp,
  pbBuildMigrationPayload,
  pbBuildOtpParams,
  pbParse,
  pbParseOtpParams,
} from './parity-io-codec.mjs'

const nodePort = (): AegisVaultPort => createNodeAegisPort()

/* ============================================================================
 * 五、公开测试数据（RFC 6238 附录 B 常量 + 本文件自造固定随机串，非真实凭据）
 * ========================================================================== */

// RFC 6238 附录 B / RFC 4226 附录 D 公开常量：ASCII "12345678901234567890" 的 Base32。
const RFC6238_B32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
// 自造固定随机字节（hex 常量 → 运行时用我的独立 Base32 编码成 schema 口径的密钥字符串）。
const MINE_10B_HEX = '5a1b2c3d4e5f60718a9b'
const MINE_15B_HEX = 'c0ffee00c0ffee00c0ffee00c0ffee'
const MINE_17B_HEX = '4142434445464748494a4b4c4d4e4f5051'
const MINE_21B_HEX = '0123456789abcdef0123456789abcdef0123456789'
const MINE_26B_HEX = 'deadbeef0123456789abcdefdeadbeef0123456789abcdef0123'

const S_RFC20 = myB32Encode(myB32Decode(RFC6238_B32)) // 用我自己的编解码往返 RFC 常量自证，结果应即原串
const S_MINE_10 = myB32Encode(bytesFromHex(MINE_10B_HEX))
const S_MINE_15 = myB32Encode(bytesFromHex(MINE_15B_HEX))
const S_MINE_17 = myB32Encode(bytesFromHex(MINE_17B_HEX))
const S_MINE_21 = myB32Encode(bytesFromHex(MINE_21B_HEX))
const S_MINE_26 = myB32Encode(bytesFromHex(MINE_26B_HEX))

const PASS_A = 'parity-check-passphrase-01' // 自造公开常量口令（长度 26，不回显）
const NOW_MS = 1_700_000_000_000

const seqUuid = (() => {
  let i = 0
  return () => `00000000-0000-4000-8000-${String(i++).padStart(12, '0')}`
})()

/* ============================================================================
 * 对拍①：生产 Aegis 加密 vault 导出 → 独立 scrypt+AES-GCM 解码 → 与原条目一致
 * ========================================================================== */

interface AegisFileJson {
  version: number
  header: { slots: AegisSlotJson[] | null; params: { nonce: string; tag: string } | null }
  db: string | Record<string, unknown>
}

interface AegisSlotJson {
  type: number
  uuid?: string
  key: string
  key_params: { nonce: string; tag: string }
  n?: number
  r?: number
  p?: number
  salt?: string
  repaired?: boolean
  is_backup?: boolean
}

function buildSourceEntries(): TotpEntry[] {
  const base = (over: Partial<Parameters<typeof makeEntry>[0]>): TotpEntry =>
    makeEntry(
      {
        issuer: 'Example Corp',
        accountName: 'alice@example.com',
        secretBase32: S_RFC20,
        algo: 'SHA1',
        digits: 6,
        period: 30,
        ...over,
      },
      NOW_MS,
    )
  return [
    base({}), // SHA1 / 6 / 30，标准形态
    base({ issuer: '', accountName: 'solo', secretBase32: S_MINE_10 }), // 空 issuer
    base({ issuer: 'Seven', accountName: 'seven', secretBase32: S_MINE_15, digits: 7 }), // 7 位
    base({ issuer: 'Sixty', accountName: 'slow', secretBase32: S_MINE_21, period: 60 }), // 60 秒步长
    base({ issuer: 'Sha256', accountName: 'sha256acct', secretBase32: S_MINE_26, algo: 'SHA256' }),
    base({ issuer: 'Sha512', accountName: 'big8', secretBase32: S_MINE_17, algo: 'SHA512', digits: 8 }),
    { ...base({ issuer: 'PinnedCo', accountName: 'keep', secretBase32: S_MINE_10 }), pinned: true, note: '对拍注记' },
    { ...base({ issuer: 'EpochOff', accountName: 'off', secretBase32: S_MINE_15 }), epoch: 30 }, // epoch≠0 → 导出必须点名排除
  ]
}

describe('对拍① 生产 Aegis 导出 → 独立解码', () => {
  it('buildAegisDbJson + port.encryptVault 的容器，独立 scrypt+双层 GCM 解开后条目逐字段一致', async () => {
    const sources = buildSourceEntries()
    const epochOff = sources[7] as TotpEntry
    const built = buildAegisDbJson(sources, { newUuid: seqUuid })
    expect(built.ok, 'buildAegisDbJson 应成功').toBe(true)
    if (!built.ok) return

    // epoch≠0 条目必须被点名排除（Aegis 无 T0/epoch 字段，绝不静默丢参数）
    expect(built.excluded).toHaveLength(1)
    expect(built.excluded[0]?.label).toContain('EpochOff')
    expect(built.excluded[0]?.reason.length).toBeGreaterThan(0)
    expect(built.excluded[0]?.reason.toLowerCase()).toMatch(/epoch|t0/)

    const dbText = JSON.stringify(built.dbJson)
    const file = await nodePort().encryptVault(dbText, PASS_A)

    // —— 独立解码器对容器的结构钉死（官方 v1 口径）——
    const j = JSON.parse(file) as AegisFileJson
    expect(j.version).toBe(1)
    expect(j.header.params).not.toBeNull()
    expect(j.header.slots).toHaveLength(1)
    const slot = (j.header.slots as AegisSlotJson[])[0] as AegisSlotJson
    expect(slot.type).toBe(1)
    expect(slot.is_backup).toBe(true)
    expect(slot.n).toBe(2 ** 15)
    expect(slot.r).toBe(8)
    expect(slot.p).toBe(1)
    expect(slot.salt as string).toMatch(/^[0-9a-f]{64}$/) // salt 32B、小写 hex
    expect(slot.key as string).toMatch(/^[0-9a-f]{64}$/) // 被包裹 master key 密文 32B
    expect(slot.key_params.nonce).toMatch(/^[0-9a-f]{24}$/) // nonce 12B
    expect(slot.key_params.tag).toMatch(/^[0-9a-f]{32}$/) // tag 16B
    expect((j.header.params as { nonce: string; tag: string }).nonce).toMatch(/^[0-9a-f]{24}$/)
    expect((j.header.params as { tag: string }).tag).toMatch(/^[0-9a-f]{32}$/)
    expect(typeof j.db).toBe('string')
    expect(j.db as string).toMatch(/^[A-Za-z0-9+/]+={0,2}$/) // db = 带 padding 的标准 Base64

    expect(classifyAegis(file)).toEqual({ ok: true, kind: 'encrypted', version: 1 })

    // —— 独立解密：与生产解密逐字节一致 ——
    const mine = myAegisDecryptVault(file, PASS_A)
    const theirs = await nodePort().decryptVault(file, PASS_A)
    expect(mine).toBe(theirs)
    expect(mine).toBe(dbText) // 生产解密还原出被加密的确切文本

    // —— 独立解析内层 db：条目逐字段与原条目一致 ——
    const inner = JSON.parse(mine) as { version: number; entries: Record<string, unknown>[] }
    const goodSources = sources.filter((e) => e.epoch === 0)
    expect(inner.entries).toHaveLength(goodSources.length)
    for (const src of goodSources) {
      const e = inner.entries.find((x) => x.uuid === src.id)
      expect(e, `uuid 应复用 TotpEntry.id（${src.issuer}/${src.accountName}）`).toBeDefined()
      if (!e) continue
      expect(e.type).toBe('totp')
      expect(e.name).toBe(src.accountName)
      expect(e.issuer).toBe(src.issuer)
      expect(e.icon).toBeNull()
      expect(((e.favorite as boolean | undefined) ?? false)).toBe(src.pinned)
      expect('note' in e).toBe(src.note !== '')
      if (src.note !== '') expect(e.note).toBe(src.note)
      const info = e.info as Record<string, unknown>
      expect(Object.keys(info).sort()).toEqual(['algo', 'digits', 'period', 'secret'])
      expect(info.secret).toBe(src.secretBase32) // 逐字符一致（⑤）
      expect(info.algo).toBe(src.algo)
      expect(info.digits).toBe(src.digits)
      expect(info.period).toBe(src.period)
    }
    // 被排除的 epoch≠0 条目不得出现在产物里
    expect(inner.entries.find((x) => x.name === epochOff.accountName)).toBeUndefined()
  })

  it('错误口令时独立解密必须失败（GCM 认证），正确口令通过', async () => {
    const sources = buildSourceEntries()
    const built = buildAegisDbJson(sources.slice(0, 1), { newUuid: seqUuid })
    if (!built.ok) throw new Error('buildAegisDbJson 失败')
    const file = await nodePort().encryptVault(JSON.stringify(built.dbJson), PASS_A)
    expect(() => myAegisDecryptVault(file, `${PASS_A}-wrong`)).toThrow()
    expect(myAegisDecryptVault(file, PASS_A)).toBeTruthy()
  })
})

/* ============================================================================
 * 对拍②：独立编码器构造 Aegis vault → 生产导入 → 条目一致
 * ========================================================================== */

interface AegisFixture {
  name: string
  entry: Record<string, unknown> // 直接写入 db.entries 的官方口径 JSON
  accept: boolean
  draft?: { issuer: string; accountName: string; secretBase32: string; algo: string; digits: number; period: number }
  rejectReason?: RegExp // 拒收理由必须点名的关键词
}

const aegisInfo = (secret: string, algo: string, digits: number, period: number | undefined): Record<string, unknown> => {
  const info: Record<string, unknown> = { secret, algo, digits }
  if (period !== undefined) info.period = period
  return info
}

function buildAegisFixtures(): AegisFixture[] {
  return [
    {
      name: '标准 SHA1/6/30',
      entry: { type: 'totp', uuid: '4b1adead-beef-4a11-8c0f-0123456789ab', name: 'Alice', issuer: 'Example Corp', icon: null, info: aegisInfo(S_RFC20, 'SHA1', 6, 30), future_field: 123 },
      accept: true,
      draft: { issuer: 'Example Corp', accountName: 'Alice', secretBase32: S_RFC20, algo: 'SHA1', digits: 6, period: 30 },
    },
    {
      name: '空 issuer + 小写密钥字符（导入腿应逐字符保真）',
      entry: { type: 'totp', uuid: seqUuid(), name: 'lowcase', issuer: '', icon: null, info: aegisInfo(S_MINE_15.toLowerCase(), 'SHA1', 6, 30) },
      accept: true,
      draft: { issuer: '', accountName: 'lowcase', secretBase32: S_MINE_15.toLowerCase(), algo: 'SHA1', digits: 6, period: 30 },
    },
    {
      name: '7 位 + note/favorite',
      entry: { type: 'totp', uuid: seqUuid(), name: 'seven', issuer: 'Seven', icon: null, note: '备注', favorite: true, info: aegisInfo(S_MINE_17, 'SHA1', 7, 30) },
      accept: true,
      draft: { issuer: 'Seven', accountName: 'seven', secretBase32: S_MINE_17, algo: 'SHA1', digits: 7, period: 30 },
    },
    {
      name: 'SHA256/6',
      entry: { type: 'totp', uuid: seqUuid(), name: 'sha256acct', issuer: 'Sha256', icon: null, info: aegisInfo(S_MINE_21, 'SHA256', 6, 30) },
      accept: true,
      draft: { issuer: 'Sha256', accountName: 'sha256acct', secretBase32: S_MINE_21, algo: 'SHA256', digits: 6, period: 30 },
    },
    {
      name: 'SHA512/8（8 位在 schema/hotp 支持域内：MIN_DIGITS=6, MAX_DIGITS=8）',
      entry: { type: 'totp', uuid: seqUuid(), name: 'big8', issuer: 'Sha512', icon: null, info: aegisInfo(S_MINE_26, 'SHA512', 8, 30) },
      accept: true,
      draft: { issuer: 'Sha512', accountName: 'big8', secretBase32: S_MINE_26, algo: 'SHA512', digits: 8, period: 30 },
    },
    {
      name: 'SHA256/8（⑦ 争议组合探针：schema 支持域内，应接受）',
      entry: { type: 'totp', uuid: seqUuid(), name: 'sha256big', issuer: 'Sha256Big', icon: null, info: aegisInfo(S_MINE_10, 'SHA256', 8, 30) },
      accept: true,
      draft: { issuer: 'Sha256Big', accountName: 'sha256big', secretBase32: S_MINE_10, algo: 'SHA256', digits: 8, period: 30 },
    },
    {
      name: '60 秒步长（Aegis info.period 可表达，应正常收）',
      entry: { type: 'totp', uuid: seqUuid(), name: 'slow', issuer: 'Sixty', icon: null, info: aegisInfo(S_MINE_10, 'SHA1', 6, 60) },
      accept: true,
      draft: { issuer: 'Sixty', accountName: 'slow', secretBase32: S_MINE_10, algo: 'SHA1', digits: 6, period: 60 },
    },
    { name: '缺 name 键', entry: { type: 'totp', uuid: seqUuid(), issuer: 'NoName', icon: null, info: aegisInfo(S_MINE_10, 'SHA1', 6, 30) }, accept: false, rejectReason: /name|账户|账号/i },
    { name: '缺 issuer 键', entry: { type: 'totp', uuid: seqUuid(), name: 'NoIssuer', icon: null, info: aegisInfo(S_MINE_10, 'SHA1', 6, 30) }, accept: false, rejectReason: /issuer|发行|站点/i },
    { name: 'totp 缺 info.period', entry: { type: 'totp', uuid: seqUuid(), name: 'NoPeriod', issuer: 'X', icon: null, info: aegisInfo(S_MINE_10, 'SHA1', 6, undefined) }, accept: false, rejectReason: /period|步长/i },
    { name: 'hotp', entry: { type: 'hotp', uuid: seqUuid(), name: 'hotp demo', issuer: 'HotpCo', icon: null, info: { secret: S_MINE_10, algo: 'SHA1', digits: 6, counter: 4 } }, accept: false, rejectReason: /hotp|计数器/i },
    { name: 'steam', entry: { type: 'steam', uuid: seqUuid(), name: 'steam', issuer: 'Valve', icon: null, info: aegisInfo(S_MINE_10, 'SHA1', 5, 30) }, accept: false, rejectReason: /steam/i },
    { name: 'motp', entry: { type: 'motp', uuid: seqUuid(), name: 'motp', issuer: 'M', icon: null, info: { secret: S_MINE_10, pin: '1234' } }, accept: false, rejectReason: /motp/i },
    { name: 'yandex', entry: { type: 'yandex', uuid: seqUuid(), name: 'yandex', issuer: 'Y', icon: null, info: { secret: S_MINE_10, pin: '12345678' } }, accept: false, rejectReason: /yandex/i },
    { name: 'MD5 算法', entry: { type: 'totp', uuid: seqUuid(), name: 'md5', issuer: 'Md5Co', icon: null, info: aegisInfo(S_MINE_10, 'MD5', 6, 30) }, accept: false, rejectReason: /md5|算法/i },
    { name: 'digits=9 越界', entry: { type: 'totp', uuid: seqUuid(), name: 'nine', issuer: 'Nine', icon: null, info: aegisInfo(S_MINE_10, 'SHA1', 9, 30) }, accept: false, rejectReason: /digit|位数|位/i },
  ]
}

describe('对拍② 独立 Aegis 编码 → 生产导入', () => {
  it('独立加密容器被生产 classify/decrypt 接受，parseAegisEntries 条目与我的逐字段一致、坏条目点名拒收', async () => {
    const fixtures = buildAegisFixtures()
    const myDb = { version: 1, entries: fixtures.map((f) => f.entry), icons_optimized: true } // 内层 version=1（官方明文 fixture 同款，导入不得要求 ==3）
    const file = myAegisEncryptVault(JSON.stringify(myDb), PASS_A)

    expect(classifyAegis(file)).toEqual({ ok: true, kind: 'encrypted', version: 1 })
    const dbText = await nodePort().decryptVault(file, PASS_A)
    expect(dbText).toBe(JSON.stringify(myDb)) // 生产解密还原出我加密的确切文本（seam 钉死）
    expect(myAegisDecryptVault(file, PASS_A)).toBe(dbText) // 我自己的解密与生产一致

    const { candidates, notes } = parseAegisEntries(dbText, { newUuid: seqUuid })
    expect(Array.isArray(notes)).toBe(true)
    expect(candidates).toHaveLength(fixtures.length)

    const accepted: EntryDraftShape[] = []
    for (let i = 0; i < fixtures.length; i++) {
      const f = fixtures[i] as AegisFixture
      const c = candidates[i] as ImportCandidate
      if (f.accept) {
        expect(c.ok, `第 ${i + 1} 条（${f.name}）应被接受`).toBe(true)
        if (!c.ok) continue
        // 生产 label 口径：issuer 非空 → "Issuer (Name)"；空 issuer → 裸名
        const wantLabel = f.draft!.issuer !== '' ? `${f.draft!.issuer} (${f.draft!.accountName})` : f.draft!.accountName
        expect(c.label).toBe(wantLabel)
        expect(c.draft.issuer).toBe(f.draft!.issuer)
        expect(c.draft.accountName).toBe(f.draft!.accountName)
        const expectedSecret = f.draft!.secretBase32
        if (expectedSecret === expectedSecret.toUpperCase()) {
          expect(c.draft.secretBase32).toBe(expectedSecret) // ⑤ canonical 大写输入逐字符保真
        } else {
          // 生产在 parse 层把非 canonical（小写）密钥规范化为大写——字节不变；canonical 形态上面已逐字符钉死
          expect(c.draft.secretBase32).toBe(expectedSecret.toUpperCase())
          expect(bytesEqual(myB32Decode(c.draft.secretBase32), myB32Decode(expectedSecret)), '小写输入字节恒等').toBe(true)
        }
        expect(c.draft.algo).toBe(f.draft!.algo)
        expect(c.draft.digits).toBe(f.draft!.digits)
        expect(c.draft.period).toBe(f.draft!.period)
        accepted.push(c.draft as EntryDraftShape) // 上述断言已逐项验证字段存在
      } else {
        expect(c.ok, `第 ${i + 1} 条（${f.name}）应被拒收`).toBe(false)
        if (c.ok) continue
        expect(c.reason.length).toBeGreaterThan(0)
        expect(c.reason).toMatch(f.rejectReason as RegExp)
        // 报错不含原始输入（铁律③）：理由里不得出现该条目的密钥字符串
        const info = f.entry.info as Record<string, unknown>
        expect(c.reason.includes(String(info.secret))).toBe(false)
      }
    }

    // schema 侧缝隙：draft → makeEntry → validatePayload 必须构成合法 vault
    const payload = createEmptyPayload(NOW_MS)
    payload.entries = accepted.map((d) => makeEntry(d, NOW_MS))
    const v = validatePayload(payload)
    expect(v.ok, '导入产物必须是合法 vault 负载').toBe(true)
  })

  it('小写密钥全链路（导入→导出往返）：字节恒等，字符按 schema 口径规范化为大写', async () => {
    const lower = S_MINE_21.toLowerCase()
    const myDb = {
      version: 1,
      entries: [{ type: 'totp', uuid: '4b1adead-beef-4a11-8c0f-0123456789ab', name: 'lowcase', issuer: 'RoundTrip', icon: null, info: aegisInfo(lower, 'SHA1', 6, 30) }],
    }
    const file = myAegisEncryptVault(JSON.stringify(myDb), PASS_A)
    const dbText = await nodePort().decryptVault(file, PASS_A)
    const { candidates } = parseAegisEntries(dbText, { newUuid: seqUuid })
    const c0 = candidates[0] as ImportCandidate
    expect(c0.ok).toBe(true)
    if (!c0.ok) return
    // 生产在 parse 层把小写规范化为大写（字节不变；canonical 输入的逐字符保真由 ①② 上文钉死）
    expect(c0.draft.secretBase32).toBe(lower.toUpperCase())

    const entry = makeEntry(c0.draft, NOW_MS) // schema 口径：入库统一大写
    expect(entry.secretBase32).toBe(lower.toUpperCase())
    const built = buildAegisDbJson([entry], { newUuid: seqUuid })
    if (!built.ok) throw new Error('buildAegisDbJson 失败')
    const file2 = await nodePort().encryptVault(JSON.stringify(built.dbJson), PASS_A)
    const inner = JSON.parse(myAegisDecryptVault(file2, PASS_A)) as { entries: { info: { secret: string } }[] }
    expect(inner.entries[0]?.info.secret).toBe(lower.toUpperCase()) // 导出腿：canonical 大写
    expect(bytesEqual(myB32Decode(inner.entries[0]!.info.secret), myB32Decode(lower))).toBe(true) // 端到端字节恒等（⑤）
  })
})

interface EntryDraftShape {
  issuer: string
  accountName: string
  secretBase32: string
  algo: HotpAlgo
  digits: number
  period: number
}

/* ============================================================================
 * 对拍③：生产 migration 编码 → 独立 protobuf 解码 → 与原条目一致
 * ========================================================================== */

describe('对拍③ 生产 migration 编码 → 独立解码', () => {
  it('URI 形态、batch 负数 int32、条目 wire 字段与原条目一致；period/7位/epoch 条目点名排除', () => {
    const mk = (over: Partial<Parameters<typeof makeEntry>[0]>): TotpEntry =>
      makeEntry(
        { issuer: 'Example Corp', accountName: 'alice@example.com', secretBase32: S_RFC20, algo: 'SHA1', digits: 6, period: 30, ...over },
        NOW_MS,
      )
    const good: TotpEntry[] = [
      mk({}),
      mk({ issuer: '', accountName: 'solo', secretBase32: S_MINE_10 }),
      mk({ issuer: 'Sha256', accountName: 'sha256acct', secretBase32: S_MINE_21, algo: 'SHA256' }),
      mk({ issuer: 'Sha512', accountName: 'big8', secretBase32: S_MINE_26, algo: 'SHA512', digits: 8 }),
      mk({ issuer: '', accountName: '中文账户测试', secretBase32: S_MINE_15 }),
    ]
    const excl: TotpEntry[] = [
      mk({ issuer: 'Seven', accountName: 'seven', secretBase32: S_MINE_17, digits: 7 }), // DigitCount 无 7
      mk({ issuer: 'Sixty', accountName: 'slow', secretBase32: S_MINE_15, period: 60 }), // proto 无 period
      { ...mk({ issuer: 'EpochOff', accountName: 'off', secretBase32: S_MINE_10 }), epoch: 30 }, // proto 无 epoch
    ]
    const batchId = -1320898453 // 公开向量同款负 int32
    const res = encodeMigrationUri([...good, ...excl], { batchId })
    expect(res.ok, 'encodeMigrationUri 应成功').toBe(true)
    if (!res.ok) return

    expect(res.excluded).toHaveLength(3)
    const byReason = (re: RegExp): boolean => res.excluded.some((x) => x.reason.length > 0 && x.reason.toLowerCase().match(re) !== null)
    expect(byReason(/digit|位数|位/)).toBe(true)
    expect(byReason(/period|步长/)).toBe(true)
    expect(byReason(/epoch|t0|历元/)).toBe(true)
    for (const x of res.excluded) expect(x.label.length).toBeGreaterThan(0)

    // —— URI 形态：scheme/host/唯一 data 参数，标准字母表 Base64 经百分号编码 ——
    expect(res.uri.startsWith('otpauth-migration://offline?data=')).toBe(true)
    const dataParam = res.uri.slice('otpauth-migration://offline?data='.length)
    expect(dataParam).toMatch(/^[A-Za-z0-9%]+$/) // + / = 必须百分号编码
    expect(decodeURIComponent(dataParam)).toBe(res.dataB64)

    // —— 独立 protobuf 解码 ——
    const dataBytes = myB64DecodeStrict(decodeURIComponent(dataParam))
    const top = pbParse(dataBytes)
    const entryFields = top.filter((f) => f.field === 1 && f.wire === 2)
    const scalar = (field: number): bigint | null => {
      const f = top.find((x) => x.field === field && x.wire === 0)
      return f ? (f.varint as bigint) : null
    }
    expect(scalar(2)).toBe(1n) // version 恒 1
    expect(scalar(3)).toBe(1n) // batch_size（单码）
    expect(scalar(4)).toBe(0n) // batch_index
    expect(BigInt.asIntN(32, scalar(5) as bigint)).toBe(BigInt(batchId)) // 负 int32 符号扩展 varint 正确
    expect(entryFields).toHaveLength(good.length)

    for (let i = 0; i < good.length; i++) {
      const src = good[i] as TotpEntry
      const w = pbParseOtpParams(entryFields[i]!.bytes as Uint8Array)
      expect(w.unknownFields, `第 ${i + 1} 条不应有未知字段`).toEqual([])
      expect(bytesEqual(w.secret, myB32Decode(src.secretBase32))).toBe(true) // ⑤ 密钥字节保真
      expect(w.secret.length).toBe(myB32Decode(src.secretBase32).length)
      expect(w.name).toBe(src.issuer === '' ? src.accountName : `${src.issuer}:${src.accountName}`) // GA 口径
      if (src.issuer === '') expect(w.issuer).toBeNull()
      else expect(w.issuer).toBe(src.issuer)
      expect(w.type).toBe(2) // TOTP
      expect(w.counter).toBeNull() // TOTP 不写 counter
      expect(w.algorithm).toBe(src.algo === 'SHA1' ? 1 : src.algo === 'SHA256' ? 2 : 3)
      expect(w.digits).toBe(src.digits === 6 ? 1 : 2)
    }
  })

  it('正 batchId 同样成立', () => {
    const e = makeEntry({ issuer: 'Q', accountName: 'sample', secretBase32: S_RFC20, algo: 'SHA1', digits: 6, period: 30 }, NOW_MS)
    const res = encodeMigrationUri([e], { batchId: 1045125660 })
    if (!res.ok) throw new Error('encodeMigrationUri 失败')
    const top = pbParse(myB64DecodeStrict(decodeURIComponent(res.uri.slice('otpauth-migration://offline?data='.length))))
    const f5 = top.find((x) => x.field === 5 && x.wire === 0)
    expect(BigInt.asIntN(32, f5!.varint as bigint)).toBe(1045125660n)
  })
})

/* ============================================================================
 * 对拍④：独立编码器构造 migration data → 生产导入 → 条目一致
 * ========================================================================== */

interface RawExpect {
  name: string
  issuer: string
  secret: Uint8Array
  algo: 'SHA1' | 'SHA256' | 'SHA512' | 'MD5'
  digits: number
  type: 'HOTP' | 'TOTP' | null
  counter: bigint | null
}

function rawFixtures(): { fixtures: MyRawFixture[]; expects: RawExpect[] } {
  const b = (hex: string): Uint8Array => bytesFromHex(hex)
  const fixtures: MyRawFixture[] = [
    { name: 'Example Corp:alice@example.com', issuer: 'Example Corp', secret: b(MINE_10B_HEX), algorithm: 1, digits: 1, type: 2 },
    { name: 'nodigit', issuer: '', secret: b(MINE_15B_HEX), algorithm: null, digits: null, type: 2 }, // 全缺省 → SHA1/6
    { name: 'Sha256:sha256acct', issuer: 'Sha256', secret: b(MINE_21B_HEX), algorithm: 2, digits: 1, type: 2 },
    { name: 'BigAlgo:big8', issuer: 'BigAlgo', secret: b(MINE_26B_HEX), algorithm: 3, digits: 2, type: 2 }, // SHA512/8
    { name: '中文账户：测试', issuer: '', secret: b(MINE_17B_HEX), algorithm: 1, digits: 1, type: 2 }, // UTF-8 名
    { name: 'hotp demo', issuer: 'HotpCo', secret: b(MINE_10B_HEX), algorithm: 1, digits: 1, type: 1, counter: 1234567890123n }, // HOTP + 大 counter
    { name: 'md5 acct', issuer: 'Md5Co', secret: b(MINE_15B_HEX), algorithm: 4, digits: 1, type: 2 }, // MD5 枚举 → 'MD5' 原样带出
    { name: 'weird digits', issuer: '', secret: b(MINE_10B_HEX), algorithm: 1, digits: 3, type: 2 }, // digits=3 原样带出
    { name: 'zero values', issuer: '', secret: b(MINE_15B_HEX), algorithm: 0, digits: 0, type: 2 }, // 枚举 0 = 未指定 → SHA1/6
    { name: 'no type', issuer: '', secret: b(MINE_10B_HEX), algorithm: 1, digits: 1, type: null }, // type 缺省 → null（非法）
    { name: 'with unknown field', issuer: 'U', secret: b(MINE_21B_HEX), algorithm: 1, digits: 1, type: 2, extraLenField: { field: 8, payload: bytesFromUtf8('u1') } }, // unique_id 形态未知字段
  ]
  const expects: RawExpect[] = fixtures.map((f) => ({
    name: f.name,
    issuer: f.issuer,
    secret: f.secret,
    algo: f.algorithm === null || f.algorithm === 0 ? 'SHA1' : f.algorithm === 2 ? 'SHA256' : f.algorithm === 3 ? 'SHA512' : f.algorithm === 4 ? 'MD5' : 'SHA1',
    digits: f.digits === null || f.digits === 0 ? 6 : f.digits === 1 ? 6 : f.digits === 2 ? 8 : (f.digits as number),
    type: f.type === 1 ? 'HOTP' : f.type === 2 ? 'TOTP' : null,
    counter: f.counter !== undefined ? f.counter : null,
  }))
  return { fixtures, expects }
}

interface MyRawFixture {
  name: string
  issuer: string
  secret: Uint8Array
  algorithm: number | null
  digits: number | null
  type: number | null
  counter?: bigint
  extraLenField?: { field: number; payload: Uint8Array }
}

describe('对拍④ 独立 migration 编码 → 生产导入', () => {
  it('decodeMigrationUri 与 decodeMigrationData 均还原我的条目；负 batchId、未知字段干净跳过', () => {
    const { fixtures, expects } = rawFixtures()
    const batchId = -1320898453
    const dataB64 = b64EncodeStd(pbBuildMigrationPayload(fixtures, 1, batchId))
    const uri = `otpauth-migration://offline?data=${encodeURIComponent(dataB64)}`

    const viaUri = decodeMigrationUri(uri)
    const viaData = decodeMigrationData(dataB64)
    expect(viaUri.ok, `decodeMigrationUri 应成功：${viaUri.ok ? '' : viaUri.error}`).toBe(true)
    expect(viaData.ok, `decodeMigrationData 应成功：${viaData.ok ? '' : viaData.error}`).toBe(true)
    if (!viaUri.ok || !viaData.ok) return

    expect(viaUri.version).toBe(1)
    expect(viaUri.batch.id).toBe(batchId) // 负 int32 varint 正确解码
    expect(viaUri.batch.size).toBe(1)
    expect(viaUri.batch.index).toBe(0)
    expect(viaUri.entries).toHaveLength(expects.length)
    expect(viaUri.entries).toEqual(viaData.entries) // 两条入口一致

    for (let i = 0; i < expects.length; i++) {
      const e = expects[i] as RawExpect
      const r = viaUri.entries[i] as MigrationRawEntry
      expect(r.name).toBe(e.name)
      expect(r.issuer).toBe(e.issuer)
      expect(bytesEqual(r.secret, e.secret), `第 ${i + 1} 条 secret 字节保真（长度 ${r.secret.length} vs ${e.secret.length}）`).toBe(true)
      expect(r.algo).toBe(e.algo)
      expect(r.digits).toBe(e.digits)
      expect(r.type).toBe(e.type)
      expect(r.counter).toBe(e.counter)
    }
    expect(viaUri.warnings).toHaveLength(0)
  })

  it('version=2 payload：照常解析并告警（向后兼容，不静默读错）', () => {
    const { fixtures } = rawFixtures()
    const dataB64 = b64EncodeStd(pbBuildMigrationPayload(fixtures.slice(0, 1), 2, 1045125660))
    const res = decodeMigrationData(dataB64)
    expect(res.ok, 'version>1 应照常解析（向后兼容铁律）').toBe(true)
    if (!res.ok) return
    expect(res.version).toBe(2)
    expect(res.warnings.length).toBeGreaterThan(0)
    expect(res.warnings.join('\n').toLowerCase()).toMatch(/version|版本/)
    expect(res.entries).toHaveLength(1)
  })

  it('截断/悬空 tag/wire-3 groups：干净报错或条目完好，绝不静默解析错', () => {
    const { fixtures } = rawFixtures()
    const full = pbBuildMigrationPayload(fixtures.slice(0, 2), 1, -1320898453)
    const truncated = decodeMigrationData(b64EncodeStd(full.slice(0, Math.floor(full.length / 2))))
    expect(truncated.ok, '半截 payload 必须失败').toBe(false)
    const dangling = decodeMigrationData(b64EncodeStd(Uint8Array.from([...full, 0x30]))) // 悬空 tag（field 6 wire 0，无值）
    expect(dangling.ok, '悬空 tag 必须失败').toBe(false)

    // wire 3（groups，已废弃）：tag 0x15 = field 3 wire 3，插在两个条目之间——
    // 无论生产拒收还是跳过，好条目不得被吞
    const e0 = pbBuildOtpParams(fixtures[0] as MyRawFixture)
    const e1 = pbBuildOtpParams(fixtures[1] as MyRawFixture)
    const bytes = Uint8Array.from([...e0, 0x15, ...e1])
    const res = decodeMigrationData(b64EncodeStd(bytes))
    if (res.ok) expect(res.entries).toHaveLength(2)
    else expect(res.error.length).toBeGreaterThan(0)
  })

  it('空批次不受理（GA 自身不产生空导出）', () => {
    const res = decodeMigrationData('')
    expect(res.ok).toBe(false)
  })
})

/* ============================================================================
 * ⑤ 密钥保真：跨容器链 migration 字节 → Base32 → Aegis 字符串 → 字节
 * ========================================================================== */

describe('⑤ 密钥字节保真（防 Base32/hex 往返走样）', () => {
  it('migration 密钥字节 → schema Base32 → Aegis info.secret → 独立解码回字节，逐字节一致', async () => {
    const { fixtures } = rawFixtures()
    const src = fixtures[2] as MyRawFixture // 自造 21 字节（奇数长度，尾巴位敏感）
    const dataB64 = b64EncodeStd(pbBuildMigrationPayload([src], 1, -1320898453))
    const dec = decodeMigrationData(dataB64)
    if (!dec.ok) throw new Error('decodeMigrationData 失败')
    const raw = dec.entries[0] as MigrationRawEntry
    expect(bytesEqual(raw.secret, src.secret), 'migration 腿字节保真').toBe(true)

    const b32 = myB32Encode(raw.secret)
    const entry = makeEntry({ issuer: 'Chain', accountName: 'cross', secretBase32: b32, algo: 'SHA256', digits: 6, period: 30 }, NOW_MS)
    const built = buildAegisDbJson([entry], { newUuid: seqUuid })
    if (!built.ok) throw new Error('buildAegisDbJson 失败')
    const file = await nodePort().encryptVault(JSON.stringify(built.dbJson), PASS_A)
    const inner = JSON.parse(myAegisDecryptVault(file, PASS_A)) as { entries: { info: { secret: string } }[] }
    const round = (inner.entries[0] as { info: { secret: string } }).info.secret
    expect(round).toBe(entry.secretBase32) // 字符级一致
    expect(bytesEqual(myB32Decode(round), src.secret), '端到端字节保真').toBe(true)
  })
})

/* ============================================================================
 * ⑥ 出码等价：导入条目（同一密钥）喂 core TOTP vs 独立 RFC 6238 实现，固定时间步必须同码
 * ========================================================================== */

// RFC 6238 附录 B 公开常量（ASCII 种子）与官方向量（8 位）——先钉死我自己的实现。
const RFC_KEY_SHA1 = bytesFromUtf8('12345678901234567890')
const RFC_KEY_SHA256 = bytesFromUtf8('12345678901234567890123456789012')
const RFC_KEY_SHA512 = bytesFromUtf8('1234567890123456789012345678901234567890123456789012345678901234')
// RFC 6238 附录 B SHA1 表共 6 行（unix 59 … 20000000000；无 T=30000000000 行，已对照 RFC 原文核实）
const RFC_TIMES_SHA1: Array<[number, string]> = [
  [59, '94287082'],
  [1111111109, '07081804'],
  [1111111111, '14050471'],
  [1234567890, '89005924'],
  [2000000000, '69279037'],
  [20000000000, '65353130'],
]

describe('⑥ 出码等价', () => {
  it('锚点：独立 TOTP 实现符合 RFC 6238 附录 B 官方向量（SHA1 全表 + SHA256/SHA512 T=59）', () => {
    for (const [t, want] of RFC_TIMES_SHA1) {
      expect(myTotp(RFC_KEY_SHA1, t, { digits: 8, algo: 'SHA1' })).toBe(want)
    }
    expect(myTotp(RFC_KEY_SHA256, 59, { digits: 8, algo: 'SHA256' })).toBe('46119246')
    expect(myTotp(RFC_KEY_SHA512, 59, { digits: 8, algo: 'SHA512' })).toBe('90693936')
  })

  it('core TOTP 与独立实现：Aegis 导入条目（SHA1/SHA256/SHA512 × 6/7/8 位）固定时间步同码', async () => {
    const fixtures = buildAegisFixtures().filter((f) => f.accept && f.draft)
    const entries = fixtures.map((f) => makeEntry(f.draft as EntryDraftShape, NOW_MS))
    const times = [59, 60, 1111111109, 1234567890, 2000000000, 4102444800] // 含步长边界 59/60 与 2038 年后
    for (const entry of entries) {
      const key = myB32Decode(entry.secretBase32)
      for (const t of times) {
        const mine = myTotp(key, t, { digits: entry.digits, algo: entry.algo as 'SHA1' | 'SHA256' | 'SHA512', period: entry.period, epoch: entry.epoch })
        const theirs = await coreTotp(key, t * 1000, { digits: entry.digits, algo: entry.algo as 'SHA1' | 'SHA256' | 'SHA512', period: entry.period, epoch: entry.epoch })
        expect(theirs, `${entry.algo}/${entry.digits}位 t=${t}`).toBe(mine)
        expect(theirs).toHaveLength(entry.digits)
      }
    }
  })

  it('core TOTP 与独立实现：migration 导入条目（同一原始字节密钥）固定时间步同码', async () => {
    const { fixtures, expects } = rawFixtures()
    const dataB64 = b64EncodeStd(pbBuildMigrationPayload(fixtures, 1, -1320898453))
    const dec = decodeMigrationData(dataB64)
    if (!dec.ok) throw new Error('decodeMigrationData 失败')
    const times = [59, 1111111109, 2000000000]
    for (let i = 0; i < expects.length; i++) {
      const raw = dec.entries[i] as MigrationRawEntry
      if (raw.type !== 'TOTP') continue // HOTP/非法类型不进出码对拍（导入层本就拒收）
      if (raw.algo === 'MD5') continue // schema 无 MD5（导入层本就拒收），出码域只有 SHA1/256/512
      if (raw.digits < 6 || raw.digits > 8) continue // digits=3 等超出 schema 支持域，导入层本就拒收，coreTotp 按 assertDigits 抛错
      const algo = raw.algo as 'SHA1' | 'SHA256' | 'SHA512'
      for (const t of times) {
        const mine = myTotp(raw.secret, t, { digits: raw.digits, algo })
        const theirs = await coreTotp(raw.secret, t * 1000, { digits: raw.digits, algo })
        expect(theirs, `migration 第 ${i + 1} 条 ${raw.algo}/${raw.digits}位 t=${t}`).toBe(mine)
      }
    }
  })
})

/* ============================================================================
 * ⑦ 参数还原与拒收点名
 * ========================================================================== */

describe('⑦ 参数还原', () => {
  it('migration 链接不携带 period/epoch：schema 唯一权威的缺省链 = 30s / epoch 0 / 6 位 / SHA1', () => {
    // decode 层：MigrationRawEntry 无 period/epoch 字段（proto 无此字段，架构上不可能带）
    const { fixtures } = rawFixtures()
    const dec = decodeMigrationData(b64EncodeStd(pbBuildMigrationPayload([fixtures[1] as MyRawFixture], 1, 1)))
    if (!dec.ok) throw new Error('decodeMigrationData 失败')
    const raw = dec.entries[0] as MigrationRawEntry
    expect(Object.keys(raw)).not.toContain('period')
    expect(Object.keys(raw)).not.toContain('epoch')
    expect(raw.algo).toBe('SHA1') // 枚举 0/缺省 → SHA1
    expect(raw.digits).toBe(6) // 枚举 0/缺省 → 6

    // schema 层：draft 不带 period/epoch → makeEntry 缺省 30s / epoch 0（链接→入库的缺省链）
    const entry = makeEntry({ issuer: 'D', accountName: 'd', secretBase32: S_RFC20, algo: 'SHA1', digits: 6 }, NOW_MS)
    expect(entry.period).toBe(30)
    expect(entry.epoch).toBe(0)

    // 出口不变式：period≠30 的条目绝不静默进链接——要么被点名排除，要么整个导出被点名拒绝
    // （实测：全部条目被排除时 encodeMigrationUri 返回 ok:false +「全部 N 条都被排除」点名错误）
    const e60 = makeEntry({ issuer: 'S', accountName: 's', secretBase32: S_RFC20, algo: 'SHA1', digits: 6, period: 60 }, NOW_MS)
    const res = encodeMigrationUri([e60], { batchId: 1 })
    expect(res.ok === false || res.excluded.length > 0, 'period≠30 不得静默丢失').toBe(true)
    if (res.ok) {
      expect(res.excluded[0]?.reason.toLowerCase()).toMatch(/period|步长/)
    } else {
      expect(res.error.toLowerCase()).toMatch(/排除|period|步长/)
    }
  })

  it('枚举映射：digits 1→6 / 2→8 / 3 原样，algorithm 2→SHA256 / 3→SHA512 / 4→MD5 原样带出，type 0/缺省→null', () => {
    const { fixtures, expects } = rawFixtures()
    const dec = decodeMigrationData(b64EncodeStd(pbBuildMigrationPayload(fixtures, 1, 1)))
    if (!dec.ok) throw new Error('decodeMigrationData 失败')
    for (let i = 0; i < expects.length; i++) {
      const e = expects[i] as RawExpect
      const r = dec.entries[i] as MigrationRawEntry
      expect(r.digits, `第 ${i + 1} 条 digits`).toBe(e.digits)
      expect(r.algo, `第 ${i + 1} 条 algo`).toBe(e.algo)
      expect(r.type, `第 ${i + 1} 条 type`).toBe(e.type)
    }
  })
})
