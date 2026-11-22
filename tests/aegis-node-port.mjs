/**
 * 测试专用：node:crypto 注入实现（AegisVaultPort）+ 官方 fixture 读取。
 *
 * 放 .mjs 而不放 aegis.test.ts 的原因：本仓库未装 @types/node，TS 文件 `import 'node:*'` 会被
 * tsc（pnpm build 的 --noEmit 扫 tests）拒绝；import .mjs 是既有先例（tests/crosscheck.test.ts:8
 * import ../scripts/selftest.mjs）。
 *
 * 立场与 scripts/selftest.mjs 相同：这是**独立第二实现**，不是生产代码的镜像 —— 官方加密口径
 * （scrypt + 双层 AES-256-GCM + hex/Base64 编码）按官方源码核对材料重写一遍，与生产 Rust
 * lotp-aegis 互为对拍：任何一边口径漂移，官方 fixture 契约测试或本文件的 roundtrip 会立刻红。
 *
 * 官方口径出处（与 src/core/aegis.ts 的 AegisVaultPort 注释一一对应）：
 * - scrypt N=2^15、r=8、p=1、dkLen=32B（vault.md L49-53；CryptoUtils.java:32-37）
 * - 口令取精确 UTF-8 字节（CryptoUtils.toBytes，CryptoUtils.java:124-130）
 * - salt=32B 随机（CryptoUtils.java:113-115）；master key=32B（CryptoUtils.java:28）
 * - 双层 AES-256-GCM：key=32B、nonce=12B、tag=16B（CryptoUtils.java:27-30）；tag 拆出单独存 JSON
 *   （CryptoUtils.java:75-83）；两层 AAD=null（docs/decrypt.py:64/82）
 * - hex 一律小写（Hex.java:21）；仅 db 为带 padding 的标准 Base64（不含 tag；VaultFile.java:69-73）
 * - encrypt 产物 = 单 PasswordSlot type=1、is_backup=true、repaired=false（VaultRepository.exportFiltered
 *   的 backup 槽裁剪口径：VaultRepository.java:166-169 + SlotList.java:80-95）
 * - node:crypto 的 scrypt 默认 maxmem=32MiB，而 128·N·r 恰好 = 32MiB 会直接 RangeError（官方格式
 *   要点实测坑）—— 显式调大
 */

import { readFileSync } from 'node:fs'
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from 'node:crypto'
import { Buffer } from 'node:buffer'

/** 官方明文 fixture（Aegis 仓库公开测试样例原样入库：7 条假条目）。 */
export function readAegisPlainFixtureText() {
  return readFileSync(new URL('./fixtures/aegis_plain.public.json', import.meta.url), 'utf8')
}

const AEGIS_SCRYPT_N = 2 ** 15 // CryptoUtils.java:32-37 / vault.md L49-53
const AEGIS_SCRYPT_R = 8
const AEGIS_SCRYPT_P = 1
const AEGIS_SCRYPT_MAXMEM = 128 * AEGIS_SCRYPT_N * AEGIS_SCRYPT_R * 2 // 默认 maxmem=32MiB 恰好拒绝 128·N·r
const AEGIS_SCRYPT_OPTIONS = { N: AEGIS_SCRYPT_N, r: AEGIS_SCRYPT_R, p: AEGIS_SCRYPT_P, maxmem: AEGIS_SCRYPT_MAXMEM }

/** 供形状断言用（测试断言 n/r/p 落进 JSON 的值）。 */
export const nodeAegisScrypt = { n: AEGIS_SCRYPT_N, r: AEGIS_SCRYPT_R, p: AEGIS_SCRYPT_P }

const hexLower = (b) => Buffer.from(b).toString('hex') // Buffer hex 输出即小写（Hex.java:21 口径）

function aesGcmEncrypt(key, nonce, data) {
  const c = createCipheriv('aes-256-gcm', key, nonce)
  return { cipher: Buffer.concat([c.update(data), c.final()]), tag: c.getAuthTag() }
}

/** Node 口径：tag 用 setAuthTag 单独喂，数据里**不**拼 tag（Java/python 是 data=cipher‖tag —— 格式要点 pitfalls ④）。 */
function aesGcmDecrypt(key, nonce, cipher, tag) {
  const d = createDecipheriv('aes-256-gcm', key, nonce)
  d.setAuthTag(tag)
  return Buffer.concat([d.update(cipher), d.final()])
}

/**
 * node:crypto 版 AegisVaultPort。错误对象带 `aegisKind`（bad-passphrase / corrupt / unsupported / invalid），
 * 与方案里 Rust AegisError 的四种错误同形，供测试与 platform.ts 的 kind 映射对照。
 */
export function createNodeAegisPort() {
  return {
    available: true,

    async encryptVault(dbText, passphrase) {
      if (typeof dbText !== 'string') throw new TypeError('dbText 必须是字符串')
      if (passphrase.length === 0) throw Object.assign(new Error('口令为空'), { aegisKind: 'invalid' })

      // 第 1 层：口令 → scrypt → slotKey；slotKey 包裹 master key（AES-256-GCM）
      const master = randomBytes(32) // master key = 32B（CryptoUtils.java:28）
      const salt = randomBytes(32) // salt = 32B（CryptoUtils.java:113-115 generateSalt）
      const slotKey = scryptSync(Buffer.from(passphrase, 'utf8'), salt, 32, AEGIS_SCRYPT_OPTIONS)
      const nonceSlot = randomBytes(12)
      const wrapped = aesGcmEncrypt(slotKey, nonceSlot, master)

      // 第 2 层：master key 解开 db 密文（两层各自独立 nonce/tag，AAD=null）
      const nonceDb = randomBytes(12)
      const dbCipher = aesGcmEncrypt(master, nonceDb, Buffer.from(dbText, 'utf8'))

      return JSON.stringify({
        version: 1, // VaultFile.java:17
        header: {
          slots: [
            {
              type: 1, // PasswordSlot（Slot.java:29-31：Raw=0x00 / Password=0x01 / Biometric=0x02）
              uuid: randomUUID(),
              key: hexLower(wrapped.cipher), // 被包裹的 master key（32B → 64 hex）
              key_params: { nonce: hexLower(nonceSlot), tag: hexLower(wrapped.tag) }, // 12B → 24 hex / 16B → 32 hex
              n: AEGIS_SCRYPT_N,
              r: AEGIS_SCRYPT_R,
              p: AEGIS_SCRYPT_P,
              salt: hexLower(salt), // 32B → 64 hex
              repaired: false,
              is_backup: true, // PasswordSlot.java:35-48；导出口径 = backup 槽
            },
          ],
          params: { nonce: hexLower(nonceDb), tag: hexLower(dbCipher.tag) },
        },
        db: Buffer.from(dbCipher.cipher).toString('base64'), // 标准 Base64 带填充、不含 tag（VaultFile.java:69-73）
      })
    },

    async decryptVault(fileText, passphrase) {
      // @returns {never} —— 显式标注是必须的：TS 对「推断出 never」的函数调用不做控制流收窄
      // （该规则要求显式返回类型标注），缺了它 tsc 会把本函数推断成 Promise<string | undefined>，
      // 过不了 AegisVaultPort 契约（decryptVault 只能 throw 或返回字符串，绝不 resolve undefined）。
      /** @returns {never} */
      const fail = (kind, msg) => {
        throw Object.assign(new Error(msg), { aegisKind: kind })
      }
      let root
      try {
        root = JSON.parse(fileText)
      } catch {
        fail('corrupt', '容器不是合法 JSON')
      }
      if (typeof root !== 'object' || root === null) fail('corrupt', '顶层不是 JSON 对象')
      const obj = root
      if (obj.version !== 1) fail('unsupported', 'vault 版本不受支持（仅 version 1）')

      const header = typeof obj.header === 'object' && obj.header !== null ? obj.header : {}
      if (!Array.isArray(header.slots)) fail('corrupt', 'header.slots 缺失或不是数组')
      if (typeof header.params !== 'object' || header.params === null) fail('corrupt', 'header.params 缺失')
      const params = header.params
      if (typeof params.nonce !== 'string' || typeof params.tag !== 'string') fail('corrupt', 'header.params 形状不对')
      if (typeof obj.db !== 'string') fail('corrupt', 'db 不是 Base64 字符串')

      // biometric 槽（0x02）桌面端永远解不开 —— 跳过；未知槽型官方抛错（Slot.java:149-150），
      // 此处同样只认 type=1；is_backup 不参与过滤（备份可能只含 backup 槽）。
      const usable = header.slots.filter(
        (s) => typeof s === 'object' && s !== null && s.type === 1,
      )
      if (usable.length === 0) fail('invalid', '没有可解的口令槽（biometric 槽无法在桌面端解开）')

      let slotFailed = false
      for (const slot of usable) {
        const kp = typeof slot.key_params === 'object' && slot.key_params !== null ? slot.key_params : {}
        if (typeof kp.nonce !== 'string' || typeof kp.tag !== 'string' || typeof slot.salt !== 'string' || typeof slot.key !== 'string') {
          slotFailed = true
          continue
        }
        const slotKey = scryptSync(Buffer.from(passphrase, 'utf8'), Buffer.from(slot.salt, 'hex'), 32, AEGIS_SCRYPT_OPTIONS)
        let master = null
        try {
          master = aesGcmDecrypt(slotKey, Buffer.from(kp.nonce, 'hex'), Buffer.from(slot.key, 'hex'), Buffer.from(kp.tag, 'hex'))
        } catch {
          slotFailed = true // 错口令与口令槽被篡改在 GCM 下不可区分，统一 bad-passphrase
        }
        if (master === null) continue

        let dbPlain = null
        try {
          dbPlain = aesGcmDecrypt(master, Buffer.from(params.nonce, 'hex'), Buffer.from(obj.db, 'base64'), Buffer.from(params.tag, 'hex'))
        } catch {
          fail('corrupt', 'db 密文认证失败（口令正确但内容被篡改或损坏）')
        }
        return Buffer.from(dbPlain).toString('utf8')
      }
      if (slotFailed) fail('bad-passphrase', '口令不对（或口令槽被篡改）')
      fail('invalid', '没有可用口令槽')
    },
  }
}
