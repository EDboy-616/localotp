/**
 * 泄密闸门自身的负向/正向夹具测试（scripts/check-no-secret.mjs）。
 *
 * 为什么起真实子进程而不是 import：闸门就是 pre-commit 与 `pnpm check:secrets` 实际执行的
 * 那个进程，测它内部某个正则没有意义 —— 要钉的是「这份脚本面对这个文件退 0 还是退 1、
 * 报哪条判据」。判据漏一种形态（scheme 大小写、小写 Base32、分组、percent 编码、Unix
 * 家目录），真种子就从缝里进 git 历史，那是本仓库风险表第 1 层的不可逆事故。
 *
 * 子进程形态：命令与参数**全是字面量**（node + 脚本相对路径 + --stdin），夹具路径走
 * stdin —— 不把变量拼进命令行，无命令注入面；退出码与 stderr 仍是 pre-commit 实际看到
 * 的东西。--stdin 模式是本轮给闸门加的（scripts/check-no-secret.mjs 文件清单来源第 2 条）。
 *
 * 铁律②口径：夹具里的"种子"是**按下标从 Base32 公开字母表算出来的合成串**（见 fakeSeed），
 * 不是任何真实凭据；为了让本文件自身不触发闸门，源码里不出现任何连续 26 位 Base32 或
 * /home、/Users 形态的字面量 —— 全部运行时拼装、只写进系统临时目录（不入库，afterAll 删）。
 * 公开演示常量（RFC 6238/4226/4648、scito 向量）原样出现在这里：有出处、人人可查，
 * 闸门对白名单的处理本来就是"同等归一化后放行"。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..')

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

/** RFC 6238 附录 B 的 SHA1 演示种子 —— 运行时从公开 ASCII 常量现算，顺带对拍字母表。 */
function b32OfAscii(text: string): string {
  let out = ''
  let bits = 0
  let val = 0
  for (const ch of text) {
    val = (val << 8) | (ch.codePointAt(0) as number)
    bits += 8
    while (bits >= 5) {
      out += ALPHABET[(val >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += ALPHABET[(val << (5 - bits)) & 31]
  return out
}
const RFC_DEMO = b32OfAscii('12345678901234567890')

/** 合成假种子：长度 32、只含 Base32 字母表、按下标轮转生成（非任何真实凭据）。 */
function fakeSeed(length = 32): string {
  let out = ''
  for (let i = 0; i < length; i++) out += ALPHABET[(i * 7 + 3) % 32]
  return out
}

const groupEvery = (s: string, n: number, sep: string): string =>
  (s.match(new RegExp(`.{1,${n}}`, 'g')) as string[]).join(sep)

/** 合成 migration 批次载荷：固定字节序列的 Base64（确定性，非任何公开向量）。 */
function fakeMigrationData(): string {
  const bytes = new Uint8Array(Array.from({ length: 40 }, (_, i) => (i * 37 + 11) % 256))
  return Buffer.from(bytes).toString('base64')
}

const FAKE = fakeSeed()
const FAKE_MIGRATION = fakeMigrationData()

// S4 夹具的路径片段也用运行时拼装：本文件会被闸门扫到，字面量写出来就是自报 S4
const HOME_PATH = ['/', 'home', '/', 'devuser', '/.dsh/vault'].join('')
const ROOT_PATH = ['/', 'root', '/', 'secrets', '/token.txt'].join('')
const MAC_PATH = ['/', 'Users', '/', 'someone', '/vault-x'].join('')
const WIN_PATH = ['C:', '\\', 'Users', '\\', 'someone', '\\x'].join('')

type Fixture = { name: string; content: string; expect: 'S1' | 'S2' | 'S4' | null }

function fixtures(): Fixture[] {
  return [
    // ── 必须报 ──
    { name: 's1-upper.txt', content: `密钥：${FAKE}\n`, expect: 'S1' },
    { name: 's1-recovery-field.txt', content: `recoveryCodes=${fakeSeed(48)}\n`, expect: 'S1' },
    { name: 's1-lower.txt', content: `key ${FAKE.toLowerCase()} end\n`, expect: 'S1' },
    { name: 's1-space.txt', content: `key ${groupEvery(FAKE.toLowerCase(), 5, ' ')} end\n`, expect: 'S1' },
    { name: 's1-hyphen.txt', content: `key=${groupEvery(FAKE.toLowerCase(), 4, '-')}\n`, expect: 'S1' },
    { name: 's1-under.txt', content: `const s = "${groupEvery(FAKE.toLowerCase(), 8, '_')}"\n`, expect: 'S1' },
    { name: 's2-secret-lower.txt', content: `otpauth://totp/Acme:u?secret=${FAKE.toLowerCase()}&issuer=Acme\n`, expect: 'S2' },
    { name: 's2-scheme-upper.txt', content: `OTPAUTH://TOTP/Acme:u?SECRET=${FAKE}&issuer=Acme\n`, expect: 'S2' },
    { name: 's2-secret-pct.txt', content: `otpauth://totp/Acme:u?secret=${groupEvery(FAKE, 5, '%20')}\n`, expect: 'S2' },
    { name: 's2-secret-mixed.txt', content: `otpauth://totp/Acme:u?secret=${groupEvery(FAKE, 6, '-').toLowerCase()}\n`, expect: 'S2' },
    { name: 's2-mig-mixed.txt', content: `OTPauth-migration://offline?data=${FAKE_MIGRATION}\n`, expect: 'S2' },
    { name: 's2-mig-pct.txt', content: `otpauth-migration://offline?data=${encodeURIComponent(FAKE_MIGRATION)}\n`, expect: 'S2' },
    { name: 's2-mig-key-upper.txt', content: `otpauth-migration://OFFLINE?DATA=${FAKE_MIGRATION}\n`, expect: 'S2' },
    { name: 's4-home.txt', content: `export DSH_HOME=${HOME_PATH}\n`, expect: 'S4' },
    { name: 's4-root.txt', content: `cat ${ROOT_PATH}\n`, expect: 'S4' },
    { name: 's4-mac.txt', content: `vault: ${MAC_PATH}\n`, expect: 'S4' },
    { name: 's4-win.txt', content: `path = ${WIN_PATH}\r\n`, expect: 'S4' },
    // ── 必须放行 ──
    {
      name: 'allow-rfc6238.txt',
      content: [
        `RFC 6238 附录 B 的 SHA1 演示常量：${RFC_DEMO}`,
        `小写形态同样是这条公开常量：${RFC_DEMO.toLowerCase()}`,
        `分组写法（产品 normalizeBase32 收得下）：${groupEvery(RFC_DEMO.toLowerCase(), 4, '-')}`,
        `带填充的等号尾巴：${RFC_DEMO}======`,
        '',
      ].join('\n'),
      expect: null,
    },
    {
      name: 'allow-rfc4226.txt',
      content: [
        `字母表：${ALPHABET}`,
        `字母表小写：${ALPHABET.toLowerCase()}`,
        'RFC 4226 附录 D 的 "Hi Theme!" 密钥是 HEX 形态，这里给它的 Base32 短形态 GEZDGNBV',
        'RFC 4648 §10 的 "12345" 与 "12345678901234567890" 的 Base32 前缀形态 GEZDGNBVGY3TQOJQGEZDGNBVGY',
        'Google Authenticator 文档举例：JBSWY3DPEHPK3PXP',
        '',
      ].join('\n'),
      expect: null,
    },
    {
      name: 'allow-public-vectors.txt',
      content: [
        'CjUKEPqlBekzoNEukL7qlsjBCDYSDnBpQHJhc3BiZXJyeXBpGgtyYXNwYmVycnlwaSABKAEwAhABGAEgACjr4JKK+/////8B',
        'otpauth-migration://offline?data=CjUKEPqlBekzoNEukL7qlsjBCDYSDnBpQHJhc3BiZXJyeXBpGgtyYXNwYmVycnlwaSABKAEwAhABGAEgACjr4JKK+/////8B',
        `otpauth-migration://offline?data=${encodeURIComponent('CjUKEPqlBekzoNEukL7qlsjBCDYSDnBpQHJhc3BiZXJyeXBpGgtyYXNwYmVycnlwaSABKAEwAhABGAEgACjr4JKK+/////8B')}`,
        'otpauth://totp/GitHub:octocat?secret=JBSWY3DPEHPK3PXP&issuer=GitHub',
        `otpauth://totp/演示:rfc?secret=${RFC_DEMO}&issuer=x`,
        '',
      ].join('\n'),
      expect: null,
    },
    {
      name: 'noise-clean.txt',
      content: [
        '// 保存路径由用户在选择框里决定，本程序不写死任何绝对路径。',
        'The quick brown fox jumps over the lazy dog, 2 + 3 = 5.',
        'self contained power adapter 230 volts 50 hertz rating',
        'const some_value_here_and_another_long_identifier_name = 1',
        'https://github.com/beemdevelopment/Aegis/blob/master/app/src/test/resources/aegis_plain.json',
        '十六进制摘要（字母表与 Base32 重叠但不是种子）：aaaaaaaa22222222bbbbbbbb77777777',
        '%USERPROFILE%\\AppData\\Roaming\\dev.localotp.desktop、$env:TEMP\\lotp-smoke',
        'pnpm test / cargo test -p localotp / pwsh -NoProfile -File tools/tray-check.ps1',
        'otpauth-migration://offline?data=（模板占位）',
        'otpauth://totp/x?secret=（故意写坏的断言值）000000000000000000000000',
        '',
      ].join('\n'),
      expect: null,
    },
    // ── 已知盲区（文档化）：大写 + 分组形态不在判据内（防代码标识符误报的取舍）──
    {
      name: 'gap-upper-grouped.txt',
      content: `key ${groupEvery(FAKE, 5, ' ')} end\n`,
      expect: null,
    },
  ]
}

let dir = ''
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'lotp-gate-fixtures-'))
})
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
})

type GateRun = { status: number; stdout: string; stderr: string }

/**
 * 起真实子进程跑闸门。命令与 argv 全字面量（node + 相对路径 + --stdin），夹具路径经
 * stdin 传入 —— 不把变量拼进命令行。返回退出码与输出，等价于 pre-commit 的视角。
 */
function runGateWithStdin(input: string): GateRun {
  try {
    const stdout = execFileSync('node', ['scripts/check-no-secret.mjs', '--stdin'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      input,
    })
    return { status: 0, stdout, stderr: '' }
  } catch (err) {
    const e = err as { status?: number; stdout?: unknown; stderr?: unknown }
    return { status: e.status ?? 1, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '') }
  }
}

/** 全仓模式（无参数 → git ls-files），与 pnpm check:secrets 同一条命令路径。 */
function runGateWholeRepo(): GateRun {
  try {
    const stdout = execFileSync('node', ['scripts/check-no-secret.mjs'], { cwd: ROOT, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
    return { status: 0, stdout, stderr: '' }
  } catch (err) {
    const e = err as { status?: number; stdout?: unknown; stderr?: unknown }
    return { status: e.status ?? 1, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '') }
  }
}

describe('泄密闸门 —— 负向夹具必须报、演示常量必须放行', () => {
  it('逐个夹具核对判据号（一次子进程全量跑，按文件归组解析 stderr）', () => {
    const list = fixtures()
    for (const f of list) writeFileSync(join(dir, f.name), f.content, 'utf8')
    const r = runGateWithStdin(list.map((f) => join(dir, f.name)).join('\n'))
    expect(r.status, `闸门应退 1：${r.stderr.slice(0, 400)}`).toBe(1)

    // 问题行形如 `S1 <path>:<line>：…`；按文件归组
    const byFile = new Map<string, Set<string>>()
    for (const line of r.stderr.split('\n')) {
      const m = /^(S\d) (.+?):\d+：/.exec(line.trim())
      if (!m) continue
      const base = (m[2] as string).split(/[\\/]/).pop() as string
      if (!byFile.has(base)) byFile.set(base, new Set())
      byFile.get(base)!.add(m[1] as string)
    }
    for (const f of list) {
      const got = byFile.get(f.name) ?? new Set<string>()
      if (f.expect === null) {
        expect([...got], `${f.name} 不该报（got: ${[...got].join(',')}）`).toEqual([])
      } else {
        expect([...got], `${f.name} 应报 ${f.expect}`).toContain(f.expect)
      }
    }
  })

  it('报告不含夹具内容（铁律③：疑似种子只报长度与形态，不回显）', () => {
    const p = join(dir, 's1-upper.txt')
    writeFileSync(p, `${FAKE}\n`, 'utf8')
    const r = runGateWithStdin(p)
    expect(r.status).toBe(1)
    expect(r.stderr).not.toContain(FAKE)
    expect(r.stderr).not.toContain(FAKE.toLowerCase())
    expect(r.stderr).toContain('只报长度不回显')
  })

  it('恢复码字段名不开白名单，合成 Base32 仍报 S1 且不回显', () => {
    const code = fakeSeed(48)
    const p = join(dir, 'recovery-codes.txt')
    writeFileSync(p, `recoveryCodes=${code}\n`, 'utf8')
    const r = runGateWithStdin(p)
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/S1 /)
    expect(r.stderr).not.toContain(code)
    expect(r.stderr).toMatch(/长度.*48|48.*长度/)
  })

  it('闸门扫全仓仍然通过（改了判据不能把仓库扫红）', () => {
    const r = runGateWholeRepo()
    expect(r.status, r.stderr.slice(0, 800)).toBe(0)
    expect(r.stdout).toMatch(/扫了 \d+ 个文件/)
  })

  it('夹具自证：合成种子确是 Base32 形状、不落在演示常量族里', () => {
    expect(FAKE).toMatch(/^[A-Z2-7]{32}$/)
    expect(FAKE).not.toContain(RFC_DEMO)
    expect(RFC_DEMO).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')
    expect(FAKE_MIGRATION).toMatch(/^[A-Za-z0-9+/=]{24,}$/)
  })
})
