/**
 * 导入导出对拍的独立第二实现（纯 node:crypto，零仓库代码依赖）。
 *
 * 立场同 tests/aegis-node-port.mjs / scripts/selftest.mjs：本文件是**独立第二实现**，
 * 一行生产代码都不 import、不镜像任何仓库实现；全部编解码按格式要点从零手写。
 * 放 .mjs 是沿用仓库既定模式（tests/*.test.ts 的类型环境刻意没有 @types/node，
 * src/core 不许碰 node API 的防线不能拆），node:crypto 只允许待在 .mjs 里。
 *
 * 数据纪律（AGENTS 铁律②③）：这里只有算法与自造固定常量（salt/key/nonce 均为
 * 明显合成的 hex 常量），不含任何真实凭据。
 */
import { createCipheriv, createDecipheriv, createHmac, scryptSync } from 'node:crypto'
import { Buffer } from 'node:buffer'

/* ============================ Base32（RFC 4648 §6，无填充） ============================ */

const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

/** @param {Uint8Array} bytes @returns {string} */
export function myB32Encode(bytes) {
  let acc = 0n
  let bits = 0n
  let out = ''
  for (const b of bytes) {
    acc = (acc << 8n) | BigInt(b)
    bits += 8n
    while (bits >= 5n) {
      out += B32_ALPHABET[Number((acc >> (bits - 5n)) & 31n)]
      bits -= 5n
    }
  }
  if (bits > 0n) out += B32_ALPHABET[Number((acc << (5n - bits)) & 31n)]
  return out
}

/** @param {string} s @returns {Uint8Array} */
export function myB32Decode(s) {
  const clean = s.toUpperCase().replace(/=+$/, '').replace(/\s+/g, '')
  let acc = 0n
  let bits = 0n
  const out = []
  for (const ch of clean) {
    const v = B32_ALPHABET.indexOf(ch)
    if (v < 0) throw new Error(`非 Base32 字符：位置 ${out.length}`)
    acc = (acc << 5n) | BigInt(v)
    bits += 5n
    if (bits >= 8n) {
      out.push(Number((acc >> (bits - 8n)) & 255n))
      bits -= 8n
    }
  }
  return Uint8Array.from(out)
}

/** @param {Uint8Array} a @param {Uint8Array} b @returns {boolean} */
export function bytesEqual(a, b) {
  return Buffer.from(a).equals(Buffer.from(b))
}

/** @param {string} s @returns {Uint8Array} */
export function bytesFromHex(s) {
  return new Uint8Array(Buffer.from(s, 'hex'))
}

/** @param {string} s @returns {Uint8Array} */
export function bytesFromUtf8(s) {
  return new Uint8Array(Buffer.from(s, 'utf8'))
}

/** @param {Uint8Array} bytes @returns {string} 标准 RFC 4648 §4 Base64（带填充） */
export function b64EncodeStd(bytes) {
  return Buffer.from(bytes).toString('base64')
}

/** 严格标准 Base64 解码：字母表 + 填充形态先验，再解码。@param {string} s @returns {Uint8Array} */
export function myB64DecodeStrict(s) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s)) throw new Error('不是标准字母表 Base64（RFC 4648 §4）')
  if (s.length % 4 !== 0) throw new Error('Base64 长度非 4 的倍数')
  return new Uint8Array(Buffer.from(s, 'base64'))
}

/* ==================== Aegis 容器：scrypt + 双层 AES-256-GCM（无 AAD） ==================== */

const AEGIS_N = 2 ** 15
const AEGIS_R = 8
const AEGIS_P = 1
const AES_KEY_LEN = 32

/** @param {Buffer} passUtf8 @param {Buffer} salt @returns {Buffer} */
function myScryptKey(passUtf8, salt) {
  // node:crypto 默认 maxmem=32MiB 恰好等于 128*N*r，会 RangeError——按格式要点显式放大。
  return scryptSync(passUtf8, salt, AES_KEY_LEN, {
    cost: AEGIS_N,
    blockSize: AEGIS_R,
    parallelization: AEGIS_P,
    maxmem: 128 * AEGIS_N * AEGIS_R * 2,
  })
}

function myAesGcmEncrypt(key, nonce, plain) {
  const c = createCipheriv('aes-256-gcm', key, nonce)
  return { cipher: Buffer.concat([c.update(plain), c.final()]), tag: c.getAuthTag() }
}

function myAesGcmDecrypt(key, nonce, cipher, tag) {
  const d = createDecipheriv('aes-256-gcm', key, nonce)
  d.setAuthTag(tag) // Node 口径：tag 单独 setAuthTag，数据里不再拼 tag
  return Buffer.concat([d.update(cipher), d.final()])
}

/**
 * 独立解密整份 Aegis 加密 vault：口令 → scrypt → 解包槽内 master key → 解 db → 内层 db JSON 文本。
 * @param {string} fileText @param {string} passphrase @returns {string}
 */
export function myAegisDecryptVault(fileText, passphrase) {
  const j = JSON.parse(fileText)
  if (j.version !== 1) throw new Error(`顶层 version 应为 1，实际 ${j.version}`)
  if (!Array.isArray(j.header?.slots) || !j.header.params) {
    throw new Error('header 不是加密形态（slots 与 params 必须同时非 null）')
  }
  const pwSlot = j.header.slots.find((s) => s.type === 1)
  if (!pwSlot) throw new Error('没有口令槽（type=1）')
  const salt = Buffer.from(pwSlot.salt, 'hex')
  if (salt.length !== 32) throw new Error(`salt 应 32 字节，实际 ${salt.length}`)
  const passKey = myScryptKey(Buffer.from(passphrase, 'utf8'), salt)
  const masterKey = myAesGcmDecrypt(
    passKey,
    Buffer.from(pwSlot.key_params.nonce, 'hex'),
    Buffer.from(pwSlot.key, 'hex'),
    Buffer.from(pwSlot.key_params.tag, 'hex'),
  )
  if (masterKey.length !== 32) throw new Error('解包出的 master key 不是 32 字节')
  const dbCipher = Buffer.from(myB64DecodeStrict(j.db))
  const plain = myAesGcmDecrypt(
    masterKey,
    Buffer.from(j.header.params.nonce, 'hex'),
    dbCipher,
    Buffer.from(j.header.params.tag, 'hex'),
  )
  return plain.toString('utf8')
}

/* 自造固定合成常量（明显非真实凭据）：salt/master key/双 nonce 各自独立。 */
const MY_SALT_HEX = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f' // 32B
const MY_MASTER_HEX = '202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f' // 32B
const MY_SLOT_NONCE_HEX = 'a0a1a2a3a4a5a6a7a8a9aaab' // 12B
const MY_DB_NONCE_HEX = 'b0b1b2b3b4b5b6b7b8b9bbbc' // 12B
const MY_SLOT_UUID = '4b1adead-beef-4a11-8c0f-0123456789ab'

/**
 * 独立加密容器（方向②）：单 PasswordSlot type=1、is_backup=true、N=2^15/r=8/p=1，
 * 结构按官方字段口径（hex 小写、db 为带填充标准 Base64）。
 * @param {string} dbText @param {string} passphrase @returns {string}
 */
export function myAegisEncryptVault(dbText, passphrase) {
  const salt = Buffer.from(MY_SALT_HEX, 'hex')
  const masterKey = Buffer.from(MY_MASTER_HEX, 'hex')
  const slotNonce = Buffer.from(MY_SLOT_NONCE_HEX, 'hex')
  const dbNonce = Buffer.from(MY_DB_NONCE_HEX, 'hex')
  const passKey = myScryptKey(Buffer.from(passphrase, 'utf8'), salt)
  const wrapped = myAesGcmEncrypt(passKey, slotNonce, masterKey)
  const enc = myAesGcmEncrypt(masterKey, dbNonce, Buffer.from(dbText, 'utf8'))
  return JSON.stringify({
    version: 1,
    header: {
      slots: [
        {
          type: 1,
          uuid: MY_SLOT_UUID,
          key: wrapped.cipher.toString('hex'),
          key_params: { nonce: slotNonce.toString('hex'), tag: wrapped.tag.toString('hex') },
          n: AEGIS_N,
          r: AEGIS_R,
          p: AEGIS_P,
          salt: salt.toString('hex'),
          repaired: false,
          is_backup: true,
        },
      ],
      params: { nonce: dbNonce.toString('hex'), tag: enc.tag.toString('hex') },
    },
    db: enc.cipher.toString('base64'),
  })
}

/* ==================== otpauth-migration protobuf 独立编解码 ==================== */

function pbVarintBytes(ushort) {
  const out = []
  let x = BigInt.asUintN(64, ushort)
  do {
    let b = Number(x & 0x7fn)
    x >>= 7n
    if (x > 0n) b |= 0x80
    out.push(b)
  } while (x > 0n)
  return out
}

function pbTagBytes(field, wire) {
  return pbVarintBytes(BigInt((field << 3) | wire))
}

function pbLenField(field, payload) {
  return [...pbTagBytes(field, 2), ...pbVarintBytes(BigInt(payload.length)), ...payload]
}

function pbVarintField(field, value) {
  return [...pbTagBytes(field, 0), ...pbVarintBytes(BigInt(value))]
}

/**
 * 边界检查齐全的 wire 级解析：varint ≤10 字节、LEN 不越界、wire 3/4（groups）拒收、未知字段跳过。
 * @param {Uint8Array} buf @returns {Array<{field:number, wire:number, varint?:bigint, bytes?:Uint8Array}>}
 */
export function pbParse(buf) {
  const fields = []
  let i = 0
  const readVarint = () => {
    let acc = 0n
    let shift = 0n
    for (let count = 1; ; count++) {
      if (count > 10 || i >= buf.length) throw new Error('varint 越界（截断或超 10 字节）')
      const b = buf[i++]
      acc |= BigInt(b & 0x7f) << shift
      if ((b & 0x80) === 0) return acc
      shift += 7n
    }
  }
  while (i < buf.length) {
    const tag = readVarint()
    const field = Number(tag >> 3n)
    const wire = Number(tag & 7n)
    if (field === 0) throw new Error('field number 0 非法')
    if (wire === 0) {
      fields.push({ field, wire, varint: readVarint() })
    } else if (wire === 1) {
      if (i + 8 > buf.length) throw new Error('fixed64 越界')
      i += 8
      fields.push({ field, wire })
    } else if (wire === 2) {
      const len = readVarint()
      if (len > BigInt(buf.length - i)) throw new Error('LEN 字段长度越界')
      const n = Number(len)
      fields.push({ field, wire, bytes: buf.slice(i, i + n) })
      i += n
    } else if (wire === 5) {
      if (i + 4 > buf.length) throw new Error('fixed32 越界')
      i += 4
      fields.push({ field, wire })
    } else {
      throw new Error(`wire type ${wire} 不支持（3/4 为已废弃 groups）`)
    }
  }
  return fields
}

const utf8dec = new TextDecoder()

/**
 * @param {Uint8Array} buf
 * @returns {{secret: Uint8Array, name: string, issuer: string|null, algorithm: number|null,
 *            digits: number|null, type: number|null, counter: bigint|null, unknownFields: number[]}}
 */
export function pbParseOtpParams(buf) {
  const w = {
    secret: new Uint8Array(0),
    name: '',
    issuer: null,
    algorithm: null,
    digits: null,
    type: null,
    counter: null,
    unknownFields: [],
  }
  for (const f of pbParse(buf)) {
    if (f.field === 1) w.secret = f.bytes
    else if (f.field === 2) w.name = utf8dec.decode(f.bytes)
    else if (f.field === 3) w.issuer = utf8dec.decode(f.bytes)
    else if (f.field === 4) w.algorithm = Number(f.varint)
    else if (f.field === 5) w.digits = Number(f.varint)
    else if (f.field === 6) w.type = Number(f.varint)
    else if (f.field === 7) w.counter = f.varint
    else w.unknownFields.push(f.field)
  }
  return w
}

/**
 * 我自己的 OtpParameters 编码器（GA 口径：issuer 空省略、零值省略、未知 LEN 字段附加）。
 * @param {{name:string, issuer:string, secret:Uint8Array, algorithm:number|null,
 *          digits:number|null, type:number|null, counter?:bigint,
 *          extraLenField?:{field:number, payload:Uint8Array}}} r
 * @returns {Uint8Array}
 */
export function pbBuildOtpParams(r) {
  const out = [...pbLenField(1, r.secret), ...pbLenField(2, Buffer.from(r.name, 'utf8'))]
  if (r.issuer !== '') out.push(...pbLenField(3, Buffer.from(r.issuer, 'utf8')))
  if (r.algorithm !== null) out.push(...pbVarintField(4, r.algorithm))
  if (r.digits !== null) out.push(...pbVarintField(5, r.digits))
  if (r.type !== null) out.push(...pbVarintField(6, r.type))
  if (r.counter !== undefined) out.push(...pbVarintField(7, r.counter))
  if (r.extraLenField) out.push(...pbLenField(r.extraLenField.field, r.extraLenField.payload))
  return Uint8Array.from(out)
}

/**
 * 完整 MigrationPayload 编码：version/batch 恒显式，batch_id 按 int32 符号扩展（负值 10 字节 varint）。
 * batch_size 的 GA 语义是「本批 QR 总数」，与条目数无关——单码导出恒为 1。
 * @param {Array<*>} entries @param {number} version @param {number} batchId @param {number} [batchSize=1]
 * @returns {Uint8Array}
 */
export function pbBuildMigrationPayload(entries, version, batchId, batchSize = 1) {
  const out = []
  for (const r of entries) out.push(...pbLenField(1, pbBuildOtpParams(r)))
  out.push(...pbVarintField(2, version))
  out.push(...pbVarintField(3, batchSize))
  out.push(...pbVarintField(4, 0))
  out.push(...pbVarintField(5, BigInt.asIntN(32, BigInt(batchId))))
  return Uint8Array.from(out)
}

/* ============================ 独立 TOTP（RFC 6238） ============================ */

/**
 * HMAC（node:crypto）+ RFC 6238 动态截断手写：T = floor((unixSec - epoch)/period)，
 * 8 字节大端计数器，offset = HMAC 末字节低 4 位，首字节 &0x7f → mod 10^digits → 左补零。
 * @param {Uint8Array} key @param {number} unixSec
 * @param {{period?:number, epoch?:number, digits?:number, algo?:'SHA1'|'SHA256'|'SHA512'}} [opts]
 * @returns {string}
 */
export function myTotp(key, unixSec, opts = {}) {
  const period = opts.period ?? 30
  const epoch = opts.epoch ?? 0
  const digits = opts.digits ?? 6
  const algo = opts.algo ?? 'SHA1'
  const step = BigInt(Math.floor((Math.floor(unixSec) - epoch) / period))
  const msg = new Uint8Array(8)
  let s = step
  for (let i = 7; i >= 0; i--) {
    msg[i] = Number(s & 0xffn)
    s >>= 8n
  }
  const hmacName = algo === 'SHA1' ? 'sha1' : algo === 'SHA256' ? 'sha256' : 'sha512'
  const mac = createHmac(hmacName, key).update(msg).digest()
  const off = mac[mac.length - 1] & 0x0f
  const bin =
    (((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3]) >>> 0
  const code = (bin & 0x7fffffff) % 10 ** digits
  return String(code).padStart(digits, '0')
}
