#!/usr/bin/env node
/**
 * 独立自检 / 对码表 —— 故意**不 import src/core**，用 Node 自带的 node:crypto 重写一遍算法。
 *
 * 目的：本项目里唯一的「凭记忆断言」风险来自实现与测试同时写错。这个文件是第二条实现通路，
 * 它既打印 RFC 官方向量的比对结果，也在 tests/crosscheck.test.ts 里与 TS 核心逐字节对撞。
 *
 * 用法：
 *   node scripts/selftest.mjs                     # 官方测试向量比对
 *   node scripts/selftest.mjs <BASE32密钥>         # 追加打印该密钥当前这一格的码（供与 Aegis/网页互校）
 *   node scripts/selftest.mjs --otpauth <otpauth://…>
 *
 * 只用假种子做校对；不要把你真实站点的种子写进任何会提交的文件。
 */
import { createHmac } from 'node:crypto'

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const HASH = { SHA1: 'sha1', SHA256: 'sha256', SHA512: 'sha512' }

export function b32decode(input) {
  const s = String(input).replace(/[\s\-_]/g, '').replace(/=+$/, '').toUpperCase()
  let value = 0
  let bits = 0
  const out = []
  for (const ch of s) {
    const idx = B32.indexOf(ch)
    if (idx < 0) throw new Error(`非法 Base32 字符：${ch}`)
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

export function b32encode(bytes) {
  let value = 0
  let bits = 0
  let out = ''
  for (const b of bytes) {
    value = (value << 8) | b
    bits += 8
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 0x1f]
      bits -= 5
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 0x1f]
  return out
}

/** HOTP：8 字节大端计数器 + 动态截断 + mod 10^digits + 左补零。counter 用 BigInt。 */
export function hotpRaw(keyBytes, counter, digits = 6, algo = 'SHA1') {
  const buf = Buffer.alloc(8)
  let c = BigInt(counter)
  if (c < 0n) throw new Error('counter 不能为负')
  for (let i = 7; i >= 0; i--) {
    buf[i] = Number(c & 0xffn)
    c >>= 8n
  }
  const hs = createHmac(HASH[algo] ?? 'sha1', keyBytes).update(buf).digest()
  const offset = hs[hs.length - 1] & 0x0f
  const bin = (((hs[offset] & 0x7f) << 24) | (hs[offset + 1] << 16) | (hs[offset + 2] << 8) | hs[offset + 3]) >>> 0
  return String(bin % 10 ** digits).padStart(digits, '0')
}

export function totpRaw(keyBytes, unixMs, { digits = 6, algo = 'SHA1', period = 30, epoch = 0 } = {}) {
  const step = BigInt(Math.floor((Math.floor(unixMs / 1000) - epoch) / period))
  return hotpRaw(keyBytes, step, digits, algo)
}

const asciiKey = (n) => Buffer.from('1234567890'.repeat(Math.ceil(n / 10)).slice(0, n), 'ascii')

// RFC 6238 附录 B 表 1（T0=0，X=30，8 位）
const RFC6238 = [
  [59, 0x1n, '94287082', '46119246', '90693936'],
  [1_111_111_109, 0x23523ecn, '07081804', '68084774', '25091201'],
  [1_111_111_111, 0x23523edn, '14050471', '67062674', '99943326'],
  [1_234_567_890, 0x273ef07n, '89005924', '91819424', '93441116'],
  [2_000_000_000, 0x3f940aan, '69279037', '90698825', '38618901'],
  [20_000_000_000, 0x27bc86aan, '65353130', '77737706', '47863826'],
]

// RFC 4226 附录 D（种子 ASCII 20 字节，6 位，counter 0..9）
const RFC4226 = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489']

function runVectors() {
  let failures = 0
  const rows = []
  const keys = { SHA1: asciiKey(20), SHA256: asciiKey(32), SHA512: asciiKey(64) }

  for (const [unixSec, step, e1, e256, e512] of RFC6238) {
    const got = {
      SHA1: hotpRaw(keys.SHA1, step, 8, 'SHA1'),
      SHA256: hotpRaw(keys.SHA256, step, 8, 'SHA256'),
      SHA512: hotpRaw(keys.SHA512, step, 8, 'SHA512'),
    }
    const want = { SHA1: e1, SHA256: e256, SHA512: e512 }
    for (const algo of ['SHA1', 'SHA256', 'SHA512']) {
      const ok = got[algo] === want[algo]
      if (!ok) failures++
      rows.push(
        `${ok ? '✓' : '✗'} RFC6238  T=${String(step).padStart(10)} (${String(unixSec).padStart(11)}s) ${algo.padEnd(6)} 期望 ${want[algo]} 实得 ${got[algo]}${ok ? '' : '   <<< 不一致'}`,
      )
    }
  }

  for (let c = 0; c < RFC4226.length; c++) {
    const got = hotpRaw(asciiKey(20), BigInt(c), 6, 'SHA1')
    const ok = got === RFC4226[c]
    if (!ok) failures++
    rows.push(`${ok ? '✓' : '✗'} RFC4226  counter=${String(c).padStart(2)}              SHA1   期望 ${RFC4226[c]} 实得 ${got}${ok ? '' : '   <<< 不一致'}`)
  }

  console.log(rows.join('\n'))
  console.log(`\n共 ${rows.length} 组向量，不一致 ${failures} 组。`)
  return failures
}

function runLive(secretInput, otpauthMode) {
  let secret = secretInput
  let opts = { digits: 6, algo: 'SHA1', period: 30, epoch: 0 }
  if (otpauthMode) {
    const url = new URL(secretInput)
    const params = url.searchParams
    secret = params.get('secret')
    opts = {
      digits: Number(params.get('digits') ?? 6),
      algo: (params.get('algorithm') ?? 'SHA1').toUpperCase().replace(/-/g, ''),
      period: Number(params.get('period') ?? 30),
      epoch: Number(params.get('epoch') ?? 0),
    }
  }
  const keyBytes = b32decode(secret)
  const now = Date.now()
  const step = BigInt(Math.floor((Math.floor(now / 1000) - opts.epoch) / opts.period))
  console.log(`\n对码表（本机墙钟，未校时；Base32 ${keyBytes.length} 字节 = ${keyBytes.length * 8} 位，${opts.algo}/${opts.digits} 位/${opts.period}s）`)
  console.log(`  T−1  ${hotpRaw(keyBytes, step - 1n, opts.digits, opts.algo)}`)
  console.log(`  T    ${hotpRaw(keyBytes, step, opts.digits, opts.algo)}      <- 当前这一格`)
  console.log(`  T+1  ${hotpRaw(keyBytes, step + 1n, opts.digits, opts.algo)}`)
  console.log(`  Unix 秒 ${Math.floor(now / 1000)}  T=${step}  本格剩余 ${opts.period - (Math.floor(now / 1000) - opts.epoch) % opts.period}s`)
  console.log('  与 Aegis / 2fa.agentd.cn 同格对比时应完全一致；若不一致先看第 3 行算法与位数是否被站点改过。')
}

// Windows 下 import.meta.url 是 file:///D:/... ，手拼 file:// + 路径永远对不上，
// 必须用 pathToFileURL().href 比较，否则这个入口在 Windows 上静默不执行。
import { pathToFileURL } from 'node:url'

const invokedDirectly = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href

if (invokedDirectly) {
  const failures = runVectors()
  const args = process.argv.slice(2)
  const otpauthMode = args[0] === '--otpauth'
  const secretArg = otpauthMode ? args[1] : args[0]
  if (secretArg) runLive(secretArg, otpauthMode)
  process.exit(failures === 0 ? 0 : 1)
}
