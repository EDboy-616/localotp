import { describe, expect, it } from 'vitest'

import { buildAegisDbJson, buildAegisPlainFile } from '../src/core/aegis.js'
import { decodeMigrationUri, encodeMigrationUri } from '../src/core/migration.js'
import { buildOtpauthUri } from '../src/core/otpauth.js'
import { makeEntry } from '../src/core/schema.js'

// 仅合成恢复码与 RFC 6238 附录 B 公知种子；断言失败也只涉及这些公开/合成常量。
const SEED = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
const RECOVERY = 'AbC-0001\nXyZ-0002'
const entry = makeEntry({ issuer: 'Example', accountName: 'demo@example.com', secretBase32: SEED, recoveryCodes: RECOVERY })

describe('恢复码不进入跨应用导出', () => {
  it('Aegis 加密前 db 与明文文件均不含恢复码', () => {
    const built = buildAegisDbJson([entry], { newUuid: () => '00000000-0000-4000-8000-000000000009' })
    expect(built.ok).toBe(true)
    if (!built.ok) return
    const db = JSON.stringify(built.dbJson)
    const plain = buildAegisPlainFile(built.dbJson)
    expect(db).not.toContain('recoveryCodes')
    expect(db).not.toContain('AbC-0001')
    expect(db).not.toContain('XyZ-0002')
    expect(plain).not.toContain('recoveryCodes')
    expect(plain).not.toContain('AbC-0001')
    expect(plain).not.toContain('XyZ-0002')
  })

  it('Google 迁移 payload（二维码内容）与 otpauth 链接均不含恢复码', () => {
    const migration = encodeMigrationUri([entry], { batchId: 1 })
    expect(migration.ok).toBe(true)
    if (!migration.ok) return
    const decoded = decodeMigrationUri(migration.uri)
    expect(decoded.ok).toBe(true)
    expect(migration.uri).not.toContain('AbC-0001')
    expect(migration.uri).not.toContain('XyZ-0002')
    expect(JSON.stringify(decoded)).not.toContain('recoveryCodes')
    expect(JSON.stringify(decoded)).not.toContain('AbC-0001')
    const uri = buildOtpauthUri(entry)
    expect(uri).not.toContain('recoveryCodes')
    expect(uri).not.toContain('AbC-0001')
    expect(uri).not.toContain('XyZ-0002')
  })
})
