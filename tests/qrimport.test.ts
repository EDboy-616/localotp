/**
 * 二维码识别测试（src/core/qrimport.ts 路由内核 + src/qrdecode.ts 解码通道，v1.1 第 2 项）。
 *
 * 铁律②口径说明：本文件不含任何真实凭据，种子只有两类公开来源：
 *  - RFC 6238 附录 B 表 1 的官方演示常量（Base32 `GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ` 一族，
 *    即 "12345678901234567890…1234"，tests/schema.test.ts / tests/import.test.ts 同款），
 *    由本文件自拼成 otpauth:// 链接（拼接惯例与 src/core/otpauth.ts 的 buildOtpauthUri 一致）；
 *  - scito/extract_otp_secrets 公开仓库的公开演示导出向量，出处逐条注明：
 *      · VECTOR_PI（raspberrypi 演示条目，TOTP）
 *        https://raw.githubusercontent.com/scito/extract_otp_secrets/master/example_export.txt
 *      · VECTOR_PLUS_PROBLEM（4×TOTP 合成批次）
 *        https://raw.githubusercontent.com/scito/extract_otp_secrets/master/tests/data/test_plus_problem_export.txt
 *      · VECTOR_HOTP（hotp demo，HOTP）
 *        https://raw.githubusercontent.com/scito/extract_otp_secrets/master/example_export.txt
 *    与 tests/migration.test.ts 文件头给出的向量逐字符一致。
 *
 * fixtures/otpauth-rfc-demo.public.png：RFC 6238 官方向量种子编成 otpauth:// 链接的二维码
 * PNG（内容即下方 RFC_OTPAUTH_URI，非真实凭据）。生成口径（一次性执行后随本测试入库）：
 *   node -e "require('qrcode').toFile('tests/fixtures/otpauth-rfc-demo.public.png',
 *     '<RFC_OTPAUTH_URI>', {errorCorrectionLevel:'M', margin:4, width:240})"
 *
 * wasm 自托管（vitest node 环境）：QrDecodeDeps.loadWasmBinary 注入 node:fs 读出的
 * node_modules/zxing-wasm/dist/reader/zxing_reader.wasm（官方 README「Serving via Web or CDN」
 * 方案 2 的口径；node 的 fetch 不吃 file://，生产路径的同源 fetch 由真窗口 io-check /
 * release-check 覆盖）。
 *
 * 覆盖：qrcode 编码 → zxing 解码往返（RFC otpauth / scito 迁移 / fixture PNG / 同图多码 /
 * ImageData 鸭子类型）、decodeQrImages 多图与失败语义（读不出图 vs 没有 QR）、SHA-256 校验
 * 拒绝工作、candidatesFromQrTexts 路由（迁移多码合并、otpauth 候选与 parseOtpauthUri 同字段、
 * 非 otpauth 文本逐条拒收、HOTP/Steam 拒收、issuer 不一致告警、顺序保持）、
 * planImport 同语义（查重键与 Aegis/迁移路径一致、同批重复 → duplicateOf）。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

import { create } from 'qrcode'
import type { ReadResult } from 'zxing-wasm/reader'
import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader'

import { encodeBase64Standard } from '../src/core/base64.js'
import type { ImportRow } from '../src/core/import.js'
import { migrationCandidates, planImport } from '../src/core/import.js'
import { decodeMigrationUri } from '../src/core/migration.js'
import { parseOtpauthUri } from '../src/core/otpauth.js'
import { candidatesFromQrTexts } from '../src/core/qrimport.js'
import { decodeQrImages } from '../src/qrdecode.js'

// —— 公开常量（出处见文件头）———————————————————————————————————————————

/** RFC 6238 附录 B 表 1 公开演示常量（"12345678901234567890" 的 Base32，SHA1 那组 20 字节）。 */
const RFC_6238_B32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
/** 同一族的 SHA512 那组（64 字节 "1234…1234" 的 Base32），供同图多码用。 */
const RFC_6238_B32_SHA512 =
  'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA'

/** RFC 向量自拼的 otpauth:// 链接。 */
const RFC_OTPAUTH_URI =
  'otpauth://totp/LocalOTP%20Demo:rfc6238-vector@example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=LocalOTP%20Demo'

/** scito 向量一（出处见文件头）：TOTP，issuer=raspberrypi。 */
const VECTOR_PI =
  'otpauth-migration://offline?data=CjUKEPqlBekzoNEukL7qlsjBCDYSDnBpQHJhc3BiZXJyeXBpGgtyYXNwYmVycnlwaSABKAEwAhABGAEgACjr4JKK%2B%2F%2F%2F%2F%2F8B'
/** scito plus-problem 向量（出处见文件头）：4×TOTP 合成批次。 */
const VECTOR_PLUS_PROBLEM =
  'otpauth-migration://offline?data=ClEKFAciUeGF4aS6IDCvMv99ySZ1ekKsEiVTZXJlbml0eUxhYnM6dGVzdDFAc2VyZW5pdHlsYWJzLmNvLnVrGgxTZXJlbml0eUxhYnMgASgBMAIKUQoUkIY8/fbrHZWTb4CBln18lvqt0HcSJVNlcmVuaXR5TGFiczp0ZXN0MkBzZXJlbml0eWxhYnMuY28udWsaDFNlcmVuaXR5TGFicyABKAEwAgpRChScf+1/Ua4d4gCY0W/7fj9VBkM9PBIlU2VyZW5pdHlMYWJzOnRlc3QzQHNlcmVuaXR5bGFicy5jby51axoMU2VyZW5pdHlMYWJzIAEoATACClEKFG6Qu0ryTSFA/l5rmvTIXtNeb5LtEiVTZXJlbml0eUxhYnM6dGVzdDRAc2VyZW5pdHlsYWJzLmNvLnVrGgxTZXJlbml0eUxhYnMgASgBMAIQARgBIAAogtTa1vz/////AQ=='
/** scito 向量三（出处见文件头）：HOTP demo —— 迁移路径会把它拒收。 */
const VECTOR_HOTP =
  'otpauth-migration://offline?data=CiUKEPqlBekzoNEukL7qlsjBCDYSCWhvdHAgZGVtbyABKAEwATgEEAEYASAAKNuv15j6%2F%2F%2F%2F%2FwE%3D'

/** 本仓库 fixture（RFC 向量种子编成的 otpauth 链接二维码 PNG，出处见文件头）。 */
const FIXTURE_PNG = fileURLToPath(new URL('./fixtures/otpauth-rfc-demo.public.png', import.meta.url))
/** 包内 reader wasm（自托管来源；官方 README 方案 2）。 */
const READER_WASM = fileURLToPath(new URL('../node_modules/zxing-wasm/dist/reader/zxing_reader.wasm', import.meta.url))

// —— 测试侧小工具（只构造测试数据，不参与被测逻辑）————————————————————

/**
 * node:fs 读文件为精确 ArrayBuffer：Buffer 底层可能是池化大块（<4KB 的文件尤其如此），
 * 必须按 byteOffset/byteLength 切出副本，否则多喂的池化垃圾会进解码器与哈希。
 */
const fileBytes = (path: string): ArrayBuffer => {
  const buf = readFileSync(path)
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer
}

/** wasm 自托管装配（node:fs 注入口径；官方 README「Serving via Web or CDN」方案 2）。 */
const nodeDeps = { loadWasmBinary: async () => fileBytes(READER_WASM) }

/** 像素放大系数：模块矩阵 → 每模块 scale×scale 像素（ImageData 鸭子类型喂解码器）。 */
const SCALE = 4
/** 墨色/纸色：与 src/qr.ts 的 INK/PAPER 同值（浅色主题扫描对比度）。 */
const INK: readonly [number, number, number, number] = [43, 40, 34, 255]
const PAPER: readonly [number, number, number, number] = [255, 255, 255, 255]

/** qrcode 模块矩阵 → 黑白 RGBA 像素数据（ImageData 鸭子类型，shape 见 zxing-wasm README §Node.js）。 */
function qrToImageData(text: string): { data: Uint8ClampedArray<ArrayBuffer>; width: number; height: number; colorSpace: 'srgb' } {
  const qr = create(text, { errorCorrectionLevel: 'M' })
  const size = qr.modules.size
  const margin = 4
  const width = (size + margin * 2) * SCALE
  const height = width
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) data.set(PAPER, i)
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (qr.modules.get(row, col) === 0) continue
      for (let dy = 0; dy < SCALE; dy++) {
        for (let dx = 0; dx < SCALE; dx++) {
          const at = ((row + margin) * SCALE + dy) * width * 4 + ((col + margin) * SCALE + dx) * 4
          data.set(INK, at)
        }
      }
    }
  }
  return { data, width, height, colorSpace: 'srgb' }
}

async function decodeText(text: string): Promise<ReadResult[]> {
  const img = qrToImageData(text)
  return readBarcodes(img, { formats: ['QRCode'], tryHarder: true })
}

// —— 测试侧迁移 wire 小工厂（与内核无关的独立推导，同 tests/migration.test.ts 口径；
//    种子字节用 RFC 6238 附录 B 公开常量的 ASCII，非任何真实凭据）——————

const cat = (parts: Uint8Array[]): Uint8Array => {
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

const RFC_6238_BYTES = new TextEncoder().encode('12345678901234567890')

/** 一条 TOTP 条目的 OtpParameters 消息（字段 4=SHA1、5=6位、6=TOTP；GA 形态零值省略）。 */
const entryMsg = (name: string): Uint8Array =>
  cat([
    tlen(1, RFC_6238_BYTES),
    tlen(2, new TextEncoder().encode(name)),
    tlen(3, new TextEncoder().encode('LocalOTP Demo')),
    tvarint(4, 1n),
    tvarint(5, 1n),
    tvarint(6, 2n),
  ])

/**
 * 外层 MigrationPayload（GA wire 形态：外层标量 version/size/index/id 恒显式）。
 * index 从 0 起；batch_id 同值 = 同一次导出会话。
 */
const batchUri = (index: number, size: number, id: number): string => {
  const parts = [
    tlen(1, entryMsg(`batch${index}-of-${size}`)),
    tvarint(2, 1n),
    tvarint(3, BigInt(size)),
    tvarint(4, BigInt(index)),
    tvarint(5, BigInt(id)),
  ]
  return `otpauth-migration://offline?data=${encodeURIComponent(encodeBase64Standard(cat(parts)))}`
}

/** 预览行的可比较投影：id / createdAt 等 makeEntry 注入量不参与比较。 */
function stripRows(rows: readonly ImportRow[]): unknown[] {
  return rows.map((r) => ({
    label: r.label,
    reason: r.reason,
    duplicateOf: r.duplicateOf,
    entry:
      r.entry === null
        ? null
        : {
            issuer: r.entry.issuer,
            accountName: r.entry.accountName,
            secretBase32: r.entry.secretBase32,
            algo: r.entry.algo,
            digits: r.entry.digits,
            period: r.entry.period,
            epoch: r.entry.epoch,
          },
  }))
}

// —— 1. 编解码往返（wasm 自托管）————————————————————————————————————

// 落地第一天先跑通的一条：wasm 在 vitest node 里经注入自托管后能实例化并解回原文。
// 顶部直接装配（readBarcodes 首次调用时实例化），后面的 decodeQrImages 用例走它自己的注入路径。
const wasmBinary = await nodeDeps.loadWasmBinary()
prepareZXingModule({ overrides: { wasmBinary } })

describe('qrcode → zxing-wasm 编解码往返（wasmBinary 自托管）', () => {
  it('RFC 6238 向量种子编成的 otpauth:// 链接：矩阵 → ImageData → 解回原文', async () => {
    const results = await decodeText(RFC_OTPAUTH_URI)
    expect(results).toHaveLength(1)
    expect(results[0]?.isValid).toBe(true)
    expect(results[0]?.text).toBe(RFC_OTPAUTH_URI)
  })

  it('scito 公开迁移向量：矩阵 → ImageData → 解回原文', async () => {
    const results = await decodeText(VECTOR_PI)
    expect(results.map((r) => r.text)).toEqual([VECTOR_PI])
  })

  it('fixture PNG（文件字节）→ 解回 RFC otpauth 链接', async () => {
    const results = await readBarcodes(new Uint8Array(fileBytes(FIXTURE_PNG)), { formats: ['QRCode'], tryHarder: true })
    expect(results.map((r) => r.text)).toEqual([RFC_OTPAUTH_URI])
  })

  it('同一张图里两枚二维码全部解出（GA 分批导出的真实形态）', async () => {
    const second =
      `otpauth://totp/LocalOTP%20Demo2:sha512-vector@example.com?secret=${RFC_6238_B32_SHA512}&issuer=LocalOTP%20Demo2`
    const a = qrToImageData(RFC_OTPAUTH_URI)
    const b = qrToImageData(second)
    const width = a.width + b.width
    const height = Math.max(a.height, b.height)
    const data = new Uint8ClampedArray(width * height * 4).fill(255)
    for (let row = 0; row < a.height; row++) {
      data.set(a.data.subarray(row * a.width * 4, (row + 1) * a.width * 4), row * width * 4)
    }
    for (let row = 0; row < b.height; row++) {
      data.set(b.data.subarray(row * b.width * 4, (row + 1) * b.width * 4), row * width * 4 + a.width * 4)
    }
    const results = await readBarcodes({ data, width, height, colorSpace: 'srgb' }, { formats: ['QRCode'], tryHarder: true })
    expect(results.map((r) => r.text).sort()).toEqual([RFC_OTPAUTH_URI, second].sort())
  })
})

// —— 2. decodeQrImages 多图与失败语义 ————————————————————————————————

describe('decodeQrImages（注入 wasm 依赖）', () => {
  /** 公开流传的 1×1 透明 PNG 示例字节（非凭据，仅作「无 QR 的有效图」探针）。 */
  const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

  it('fixture PNG 解出链接；无 QR 的有效图 error:null + texts:[]；坏字节 error 明说', async () => {
    const tiny = Uint8Array.from(atob(TINY_PNG_B64), (c) => c.charCodeAt(0))
    const outcomes = await decodeQrImages(
      [
        { name: 'demo.png', bytes: fileBytes(FIXTURE_PNG) },
        { name: 'blank.png', bytes: tiny.buffer as ArrayBuffer },
        { name: 'broken.bin', bytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer as ArrayBuffer },
      ],
      nodeDeps,
    )
    expect(outcomes).toHaveLength(3)
    expect(outcomes[0]).toMatchObject({ name: 'demo.png', texts: [RFC_OTPAUTH_URI], error: null })
    expect(outcomes[1]).toMatchObject({ name: 'blank.png', texts: [], error: null })
    expect(outcomes[2]?.error).toContain('读不出图片内容')
    expect(outcomes[2]?.texts).toEqual([])
  })

  it('SHA-256 校验不过 → 通道级报错，识别拒绝工作（不静默出空结果）', async () => {
    // ensureQrDecoder 的装配承诺缓存在模块里 —— 这里换一份全新模块实例来验失败路径，
    // 不污染上面已经装配成功的实例（两次 import 在 vitest 里是彼此独立的模块状态）。
    vi.resetModules()
    const fresh = await import('../src/qrdecode.js')
    await expect(
      fresh.decodeQrImages([{ name: 'demo.png', bytes: new ArrayBuffer(8) }], {
        loadWasmBinary: async () => new ArrayBuffer(64),
      }),
    ).rejects.toThrow('SHA-256 与包声明不一致')
  })

  it('同一进程里第二次调用复用已装配的解码器（幂等）', async () => {
    const again = await decodeQrImages([{ name: 'demo.png', bytes: fileBytes(FIXTURE_PNG) }], nodeDeps)
    expect(again[0]?.texts).toEqual([RFC_OTPAUTH_URI])
  })
})

// —— 3. candidatesFromQrTexts 路由 ——————————————————————————————————————

describe('candidatesFromQrTexts：otpauth:// 路由', () => {
  it('RFC 向量链接产出单条 ok:true 候选，字段与 parseOtpauthUri 输出一致', () => {
    const { candidates, notes } = candidatesFromQrTexts([RFC_OTPAUTH_URI])
    expect(candidates).toHaveLength(1)
    const c = candidates[0]
    expect(c?.ok).toBe(true)
    if (!c?.ok) return
    const parsed = parseOtpauthUri(RFC_OTPAUTH_URI)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(c.label).toBe(parsed.uri.displayName)
    expect(c.draft.issuer).toBe(parsed.uri.issuer)
    expect(c.draft.accountName).toBe(parsed.uri.accountName)
    expect(c.draft.secretBase32).toBe(parsed.uri.secretBase32)
    expect(c.draft.secretBase32).toBe(RFC_6238_B32)
    expect(c.draft.algo).toBe(parsed.uri.algo)
    expect(c.draft.digits).toBe(parsed.uri.digits)
    expect(c.draft.period).toBe(parsed.uri.period)
    expect(c.draft.epoch).toBe(parsed.uri.epoch)
    expect(notes).toEqual([])
  })

  it('label 与参数 issuer 冲突的告警进 notes（不静默取值）', () => {
    const uri = 'otpauth://totp/Label%20Co:acct@example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=Param%20Co'
    const { candidates, notes } = candidatesFromQrTexts([uri])
    expect(candidates[0]?.ok).toBe(true)
    expect(notes.some((n) => n.includes('第 1 枚二维码') && n.includes('不一致'))).toBe(true)
  })

  it('hotp / steam / 坏 secret 逐条点名拒收，整批不抛异常', () => {
    const { candidates } = candidatesFromQrTexts([
      'otpauth://hotp/acct?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&counter=4',
      'otpauth://steam/acct?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
      'otpauth://totp/acct?secret=ABCD',
    ])
    expect(candidates).toHaveLength(3)
    expect(candidates.every((c) => !c.ok)).toBe(true)
    const reasons = candidates.map((c) => (c.ok ? '' : c.reason))
    expect(reasons[0]).toContain('HOTP')
    expect(reasons[1]).toContain('Steam')
    expect(reasons[2]).toContain('密钥无效')
  })
})

describe('candidatesFromQrTexts：迁移链接路由', () => {
  it('scito 公开迁移向量解出的候选与 decodeMigrationUri → migrationCandidates 同口径', () => {
    const dec = decodeMigrationUri(VECTOR_PI)
    expect(dec.ok).toBe(true)
    if (!dec.ok) return
    const viaPaste = migrationCandidates(dec.entries)
    const viaQr = candidatesFromQrTexts([VECTOR_PI])
    expect(viaQr.candidates).toEqual(viaPaste.candidates)
    // 「迁移格式不含备注与置顶」的固定注记两边一致
    for (const n of viaPaste.notes) expect(viaQr.notes).toContain(n)
  })

  it('一张迁移码带 4 条条目时全部产出（scito plus-problem 批次）', () => {
    const { candidates } = candidatesFromQrTexts([VECTOR_PLUS_PROBLEM])
    expect(candidates).toHaveLength(4)
    expect(candidates.every((c) => c.ok)).toBe(true)
  })

  it('HOTP 迁移向量按迁移粘贴路径同一理由拒收', () => {
    const { candidates } = candidatesFromQrTexts([VECTOR_HOTP])
    expect(candidates).toHaveLength(1)
    const c = candidates[0]
    expect(c?.ok).toBe(false)
    if (c?.ok) return
    expect(c?.reason).toContain('HOTP')
    expect(c?.reason).toContain('计数器型')
  })

  it('单张批次（size=1）不产生批次注记', () => {
    const { notes } = candidatesFromQrTexts([VECTOR_HOTP])
    expect(notes.every((n) => !n.includes('迁移批次声明'))).toBe(true)
  })

  it('多批次分批提供：缺张时逐批点名一次；整批收齐不打扰（GA 分批导出的真实形态）', () => {
    const BATCH_ID = 12345
    const one = candidatesFromQrTexts([batchUri(0, 2, BATCH_ID)])
    const missing = one.notes.filter((n) => n.includes('迁移批次声明'))
    expect(missing).toHaveLength(1)
    expect(missing[0]).toContain('声明共 2 张')
    expect(missing[0]).toContain('只收到 1 张')
    const both = candidatesFromQrTexts([batchUri(0, 2, BATCH_ID), batchUri(1, 2, BATCH_ID)])
    expect(both.notes.filter((n) => n.includes('迁移批次声明'))).toHaveLength(0)
    expect(both.candidates).toHaveLength(2)
    expect(both.candidates.every((c) => c.ok)).toBe(true)
  })

  it('解不开的迁移链接逐条点名，错误不回显链接原文', () => {
    const broken = 'otpauth-migration://offline?data=%21%21%21%21not-base64%21%21%21%21'
    const { candidates } = candidatesFromQrTexts([broken])
    expect(candidates).toHaveLength(1)
    const c = candidates[0]
    expect(c?.ok).toBe(false)
    if (c?.ok) return
    expect(c?.reason).toContain('迁移链接解不开')
    expect(c?.reason).not.toContain('not-base64')
    expect(c?.reason).not.toContain(broken)
  })
})

describe('candidatesFromQrTexts：无法识别的文本与顺序保持', () => {
  it('非 otpauth 文本逐条 ok:false 且 reason 含「不是 otpauth:// 链接」，整批不抛异常', () => {
    const { candidates, notes } = candidatesFromQrTexts(['hello world', 'https://example.com/login'])
    expect(candidates).toHaveLength(2)
    expect(candidates.every((c) => !c.ok)).toBe(true)
    for (const c of candidates) {
      if (c.ok) return
      expect(c.reason).toContain('不是 otpauth:// 链接')
    }
    expect(candidates[0]).toMatchObject({ ok: false, label: '第 1 枚二维码' })
    expect(notes).toEqual([])
  })

  it('混合批次：候选按输入文本顺序排列（迁移占位回填不乱序）', () => {
    const { candidates } = candidatesFromQrTexts([VECTOR_PI, RFC_OTPAUTH_URI, 'not a link'])
    expect(candidates).toHaveLength(3)
    expect(candidates[0]?.ok).toBe(true)
    if (candidates[0]?.ok) expect(candidates[0].label).toBe('raspberrypi (pi@raspberrypi)')
    expect(candidates[1]?.ok).toBe(true)
    if (candidates[1]?.ok) expect(candidates[1].label).toBe('LocalOTP Demo (rfc6238-vector@example.com)')
    expect(candidates[2]?.ok).toBe(false)
  })

  it('空输入 → 空候选空注记（UI 层在更早一步就报「没有识别到二维码」）', () => {
    expect(candidatesFromQrTexts([])).toEqual({ candidates: [], notes: [] })
  })
})

// —— 4. planImport 同语义 ————————————————————————————————————————————————

describe('与既有导入流的同语义（planImport 消费）', () => {
  it('二维码候选与迁移粘贴候选进 planImport 后产出同构预览行', () => {
    const dec = decodeMigrationUri(VECTOR_PI)
    expect(dec.ok).toBe(true)
    if (!dec.ok) return
    const viaPaste = planImport(migrationCandidates(dec.entries).candidates, [], 1_700_000_000_000)
    const viaQr = planImport(candidatesFromQrTexts([VECTOR_PI]).candidates, [], 1_700_000_000_000)
    expect(viaQr).toHaveLength(viaPaste.length)
    expect(stripRows(viaQr)).toEqual(stripRows(viaPaste))
  })

  it('同批同键的两枚码：第二枚被标记疑似重复（默认不勾的依据）', () => {
    const rows = planImport(candidatesFromQrTexts([RFC_OTPAUTH_URI, RFC_OTPAUTH_URI]).candidates, [])
    expect(rows).toHaveLength(2)
    expect(rows[0]?.duplicateOf).toBeNull()
    expect(rows[1]?.duplicateOf).toBe(rows[0]?.label)
  })

  it('与库内同种子的既有条目互判重复（查重键 = Aegis/迁移路径同一把）', () => {
    const rows = planImport(candidatesFromQrTexts([RFC_OTPAUTH_URI]).candidates, [
      {
        id: 'existing-1',
        kind: 'totp',
        issuer: 'LocalOTP Demo',
        accountName: 'rfc6238-vector@example.com',
        secretBase32: RFC_6238_B32,
        algo: 'SHA1',
        digits: 6,
        period: 30,
        epoch: 0,
        note: '',
        pinned: false,
        createdAt: 1,
        updatedAt: 1,
        lastUsedAt: null,
        recoveryHintAckedAt: null,
      },
    ])
    expect(rows).toHaveLength(1)
    expect(rows[0]?.duplicateOf).toBe('LocalOTP Demo (rfc6238-vector@example.com)')
  })
})
