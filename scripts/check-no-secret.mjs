#!/usr/bin/env node
/*
  防呆闸门：这个仓库保管的是 TOTP 种子。协同开发的人（或 agent）最容易犯的**不可逆**
  错误不是写出 bug，而是"顺手拿一条真种子进测试/进文档"。所以把它写成能数出来的判据，
  挂在 git pre-commit 与 `pnpm check:secrets` 上。

  默认扫全仓受版本控制的文件；pre-commit 传进来的是暂存文件列表。

  判据（「产品接受什么形态，闸门就看得见什么形态」——归一化口径逐条对齐 src/core/）：
    S1 出现 [A-Z2-7]{26,} 的 Base32 串，且不是 RFC 演示常量（含其加长/截断形态）→ 疑似真实种子
       小写与分组形态同样要看得见（src/core/base32.ts:48 的 normalizeBase32 会去空白/
       连字符/下划线再转大写，所以小写分组串产品照收）：
         · 连续小写 [a-z2-7]{26,}，至少 1 个 2–7 数字
         · 分组小写（空格/连字符/下划线分隔，每组 4–16 位、≥3 组），归一后 ≥26 位、≥2 个 2–7 数字
       两条都额外放过纯 [0-9a-f] 的串 —— 那是十六进制摘要（盐/nonce/tag），字母表与 Base32
       重叠但不可能是种子。代价如实写明：**纯字母无数字的小写种子**与**大写+分组的种子**
       会漏网（后者试过不区分大小写，`export function normalizeBase32`、`Win32Drive` 这类
       代码标识符全中招 —— 闸门天天狼来了比漏报更糟，见 B32_LOWER_GROUPED 处的注释）。
       加数字闸门是因为小写字母跑在英文散文里遍地都是，散文误报会把人训练成"忽略这条
       判据"；真种子约每 5 字符出现一个 2–7，两条阈值（1/2 个）的漏报率在千分之几量级。
    S2 otpauth:// 里 secret= 长得像真种子（归一化后纯 Base32 ≥24 位）、
       otpauth-migration:// 里 data= 带着非演示批次载荷（标准 Base64 ≥24 位）    → 同上
       scheme 大小写不敏感（src/core/otpauth.ts:58 与 src/core/migration.ts:270 都不敏感）、
       查询参数名大小写不敏感、percent 编码（%2B/%2F/%3D/%25…）一律先解码再判，
       所以 OTPAUTH://、OTPauth-migration://、secret 小写/分组/percent 编码都在判据内。
    S3 *.lotp / clock.json 进了版本控制                                       → 加密库与时基文件绝不入库
    S4 出现写死的用户目录全路径（Windows 盘符 \Users\，或 Unix /Users、/home、/root 子路径）
       → 跨两机开发，换机即坏
    S5 出现本机凭据体系（passwordbook / Agent memory / .dsh / .credentials）的绝对路径
       → 「与密码本没有程序化通道」是设计前提，别把地址写进代码或文档

  白名单里的串全部来自公开 RFC 文档或事实标准示例，任何人都查得到，不构成凭据。
  确实误报就往白名单里加，并在提交信息里说明它出自哪份公开文档。白名单只按**出处**扩容，
  比对时允许做与产品一致的归一化（转大写、去分隔符），但绝不放宽"像不像真种子"这一关。
*/
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const ASCII_KEY = '12345678901234567890'; // RFC 6238 附录 B 的种子原文
const b32 = (buf) => {
  const AL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0,
    val = 0,
    out = '';
  for (const x of buf) {
    val = (val << 8) | x;
    bits += 8;
    while (bits >= 5) {
      out += AL[(val >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += AL[(val << (5 - bits)) & 31];
  return out;
};
const demo = (n) => b32(Buffer.from(ASCII_KEY.repeat(Math.ceil(n / 10)).slice(0, n)));

const ALLOWED_BASE32 = new Set([
  demo(20), // SHA1 那组（20 字节）
  demo(32), // SHA256 那组
  demo(64), // SHA512 那组
  'JBSWY3DPEHPK3PXP', // Google Authenticator 事实标准文档里的常见举例
  'MY',
  'MZXQ',
  'NBSWY',
  'ORUQ',
  'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', // Base32 字母表本身，代码里必须出现
  // Aegis 官方仓库公开测试样例（假数据，可公开核验）里的 7 条演示种子，原样入库于
  // tests/fixtures/aegis_plain.public.json：beemdevelopment/Aegis app/src/test/resources/
  // com/beemdevelopment/aegis/importers/aegis_plain.json（AGPL 开源仓库的公开测试数据）
  '4SJHB4GSD43FZBAI7C2HLRJGPQ',
  '5OM4WOOGPLQEF6UGN3CPEOOLWU',
  '7ELGJSGXNCCTV3O6LKJWYFV2RA',
  'YOOMIXWS5GN6RTBPUFFWKTW5M4',
  'KUVJJOM753IHTNDSZVCNKL7GII',
  '5VAML3X35THCEBVRLV24CGBKOY',
  'JRZCL47CMXVOQMNPZR2F7J4RGI',
  // scito/extract_otp_secrets（公开 OSS 工具仓库）公开演示导出 example_export.txt 里
  // raspberrypi 演示条目的种子 Base32 —— GA 迁移链接的公开对拍向量
  // （tests/migration.test.ts 的 PI_SECRET_B32、tests/qr.test.ts 头注同名引用）。
  '7KSQL2JTUDIS5EF65KLMRQIIGY',
]);

/**
 * 演示常量比对。白名单存的是公开文档里的**原样大写**形态（出处见上方注释），比对时允许
 * 与产品 normalizeBase32 同口径的归一化（大小写、尾填充）——这是"同一个常量的不同写法"，
 * 不是放宽判据：候选串仍必须逐字符等于/包含某条有出处的常量才算放行。
 */
const isDemoShape = (s) => {
  const up = String(s).replace(/=+$/, '').toUpperCase();
  if (up.length === 0) return false;
  return (
    ALLOWED_BASE32.has(up) ||
    [...ALLOWED_BASE32].some((a) => a.length >= 16 && (up.startsWith(a) || a.startsWith(up)))
  );
};

/**
 * percent 解码（只管 ASCII 字节，非 ASCII 与原样非法序列留着 —— 判据只关心 Base32/Base64
 * 字母表能不能露出来，解码失败不该让闸门崩）。迁移链接里 data= 的 %2B/%2F/%3D 与 secret=
 * 的 %25 编码形态都从这里过；对应产品侧 src/core/migration.ts 的 decodePercent /
 * src/core/otpauth.ts 走 URL 解析时的自动解码。
 */
function percentDecode(s) {
  return s.replace(/%([0-9a-fA-F]{2})/g, (m, h) => {
    const c = parseInt(h, 16);
    return c <= 0x7f ? String.fromCharCode(c) : m;
  });
}

/** 与 src/core/base32.ts:48 normalizeBase32 同口径：解码 → 去空白/连字符/下划线 → 去尾填充 → 大写。 */
const normalizeSeed = (s) => percentDecode(s).replace(/[\s\-_]/g, '').replace(/=+$/, '').toUpperCase();

/**
 * 取查询参数值（可能多个同名，全部返回）。参数名大小写不敏感 —— 产品侧 URLSearchParams
 * 虽然敏感，但 otpauth.ts:58 的 scheme 判定敏感与否都不影响"这条链接里躺着种子"这件事，
 * 闸门宁可多看一眼也不放过。
 */
function queryParams(uri, name) {
  const q = uri.indexOf('?');
  if (q < 0) return [];
  const out = [];
  for (const part of uri.slice(q + 1).split('&')) {
    const eq = part.indexOf('=');
    const key = (eq >= 0 ? part.slice(0, eq) : part).trim().toLowerCase();
    if (key === name && eq >= 0) out.push(part.slice(eq + 1));
  }
  return out;
}

/** 纯十六进制摘要（盐/nonce/tag/HMAC 期望值）：字母表落在 Base32 里但不是种子。 */
const isHexDigest = (s) => /^[0-9a-f]+$/.test(s.toLowerCase());
// otpauth-migration:// 批次载荷的公开演示向量（data= 参数，percent 解码后的标准 Base64 形态）。
// 出处逐条注明，全部是公开仓库/公开文档里人人可核验的演示数据，不构成凭据：
//  - VECTOR_PI / VECTOR_HOTP / VECTOR_UTF8：scito/extract_otp_secrets 的 example_export.txt
//    向量一/三/四（tests/migration.test.ts 同名常量，tests/qr.test.ts 亦用向量一）
//  - VECTOR_PLUS_PROBLEM：同仓库 tests/data/test_plus_problem_export.txt（4 条目合成演示批次）
//  - SYNTH_RFC4648：migration.test.ts「字段号钉死」用例手工构造的字节级断言，
//    内层种子是 RFC 4648 §10 演示串 "12345"（GEZDGNBV），非任何真实凭据
const ALLOWED_MIGRATION_DATA = new Set([
  'CjUKEPqlBekzoNEukL7qlsjBCDYSDnBpQHJhc3BiZXJyeXBpGgtyYXNwYmVycnlwaSABKAEwAhABGAEgACjr4JKK+/////8B',
  'CiUKEPqlBekzoNEukL7qlsjBCDYSCWhvdHAgZGVtbyABKAEwATgEEAEYASAAKNuv15j6/////wE=',
  'CjYKEPqlBekzoNEukL7qlsjBCDYSHGVuY29kaW5nOiDCv8Okw4TDqcOJPyAoZGVtbykgASgBMAIQARgBIAAorfCurv//////AQ==',
  'ClEKFAciUeGF4aS6IDCvMv99ySZ1ekKsEiVTZXJlbml0eUxhYnM6dGVzdDFAc2VyZW5pdHlsYWJzLmNvLnVrGgxTZXJlbml0eUxhYnMgASgBMAIKUQoUkIY8/fbrHZWTb4CBln18lvqt0HcSJVNlcmVuaXR5TGFiczp0ZXN0MkBzZXJlbml0eWxhYnMuY28udWsaDFNlcmVuaXR5TGFicyABKAEwAgpRChScf+1/Ua4d4gCY0W/7fj9VBkM9PBIlU2VyZW5pdHlMYWJzOnRlc3QzQHNlcmVuaXR5bGFicy5jby51axoMU2VyZW5pdHlMYWJzIAEoATACClEKFG6Qu0ryTSFA/l5rmvTIXtNeb5LtEiVTZXJlbml0eUxhYnM6dGVzdDRAc2VyZW5pdHlsYWJzLmNvLnVrGgxTZXJlbml0eUxhYnMgASgBMAIQARgBIAAogtTa1vz/////AQ==',
  'ChUKBTEyMzQ1EgNBOmIaAUEgASgBMAIQARgBIAAoBQ==',
]);

// 文件清单来源（三选一）：
//   1. 命令行参数（pre-commit 传暂存文件列表）
//   2. `--stdin`：从标准输入按行读路径 —— 给自动化测试用，让它能以**全字面量 argv**
//      起真实子进程（命令与参数都不是变量，路径走 stdin），既验到真实退出码/输出，
//      又不把变量拼进命令行
//   3. 都没有：git ls-files（= pnpm check:secrets 的全仓扫描）
const files = (() => {
  const argv = process.argv.slice(2);
  if (argv.includes('--stdin')) {
    return readFileSync(0, 'utf8')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (argv.length > 0) return argv;
  return execFileSync('git', ['ls-files'], { encoding: 'utf8' })
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
})();

const problems = [];
const B32 = /\b[A-Z2-7]{26,}\b/g;
// 小写形态：见文件头 S1 的闸门口径（数字要求 + 十六进制放行 + 演示常量大小写同视）。
// 分组形态覆盖「gezdg nbvgy-3tqojq…」这类人眼读起来不像种子、产品 normalizeBase32
// 却收得下并按同一枚种子出码的写法。
const B32_LOWER = /\b[a-z2-7]{26,}\b/g;
// 分组形态只做小写：试过不区分大小写，`export function normalizeBase32`、`Win32Drive`
// 这类混大小写驼峰标识符（每组 ≥4 位、恰好 2 个 2–7 数字）全会被扫出来 —— 闸门天天
// 狼来了比漏报更糟。小写分组（gezdg nbvgy-3tqojq…）是用户真实会粘贴的形态且保留判据；
// **大写 + 分组（GEZDG NBVGY 3TQOJQ…）是本判据的已知盲区**：连续大写形态由上面的 B32
// 规则兜住，分组大写靠人工评审。这是防呆闸门的取舍，不是密码学检测。
const B32_LOWER_GROUPED = /\b(?:[a-z2-7]{4,16}[ \-_]){2,}[a-z2-7]{4,16}\b/g;
// scheme 大小写不敏感：otpauth.ts:58 用 /^otpauth:\/\//i、migration.ts:269-271 先 toLowerCase，
// 所以 OTPAUTH://、OTPauth-migration:// 都是产品真实接受的形态，闸门必须一样看得见。
// 两条规则互不误伤：`otpauth-migration://` 里不含 `otpauth://` 子串（scheme 后紧跟 '-'）。
const OTPAUTH = /otpauth:\/\/[^\s"'`)<>\\]*/gi;
const MIGRATION = /otpauth-migration:\/\/[^\s"'`)<>\\]*/gi;

for (const f of files) {
  if (/\.lotp(?:\.bak|\.tmp|\.init-[^/]+\.tmp)?$|(^|\/)(?:clock\.json|vault\.device)$/.test(f)) {
    problems.push(`S3 ${f}：加密保管库 / 时基文件不该进版本控制`);
    continue;
  }
  let text;
  try {
    text = readFileSync(f, 'utf8');
  } catch {
    continue; // 二进制或读不到
  }
  text.split('\n').forEach((line, i) => {
    const at = `${f}:${i + 1}`;
    for (const m of line.match(B32) ?? []) {
      if (!isDemoShape(m)) {
        // 只报长度与形态，绝不回显内容：铁律③（种子不回显）对"疑似真种子"的场合更要守
        problems.push(`S1 ${at}：疑似真实种子（Base32 长 ${m.length}，只报长度不回显）`);
      }
    }
    // 小写连续形态：字母表本身（…234567）、纯十六进制摘要与演示常量的大小写变体都放行
    for (const m of line.match(B32_LOWER) ?? []) {
      if (!/[2-7]/.test(m) || isHexDigest(m)) continue;
      if (!isDemoShape(m.toUpperCase())) {
        problems.push(`S1 ${at}：疑似真实种子（小写 Base32 长 ${m.length}，只报长度不回显）`);
      }
    }
    // 小写分组形态：先按产品口径归一化才是判据形状
    for (const m of line.match(B32_LOWER_GROUPED) ?? []) {
      const norm = normalizeSeed(m);
      if (norm.length < 26 || !/^[A-Z2-7]{26,}$/.test(norm)) continue;
      if ((m.match(/[2-7]/g) ?? []).length < 2 || isHexDigest(norm)) continue;
      if (!isDemoShape(norm)) {
        problems.push(`S1 ${at}：疑似真实种子（分组小写 Base32，归一后长 ${norm.length}，只报长度不回显）`);
      }
    }
    for (const uri of line.match(OTPAUTH) ?? []) {
      for (const value of queryParams(uri, 'secret')) {
        // 归一化（percent 解码 → 去空白/连字符/下划线 → 去尾填充 → 大写）之后才判形状：
        // 模板占位符与故意写坏的断言值过不了这一关；只有"看起来真像一枚种子"的才报
        const sec = normalizeSeed(value);
        if (/^[A-Z2-7]{24,}$/.test(sec) && !isDemoShape(sec)) {
          problems.push(`S2 ${at}：otpauth 链接里带了非演示种子（secret 归一后长 ${sec.length}，只报长度不回显）`);
        }
      }
    }
    for (const uri of line.match(MIGRATION) ?? []) {
      // data=<标准字母表 Base64>。percent 解码在这里是**超集**：%2B/%2F/%3D 只是其中三种，
      // 整串编码、混合编码一样先看穿（旧判据"整串 percent 编码不在范围内"的盲区已补）。
      // 解码后仍不是合法 Base64 形状的（断言占位 QUJD、%2 之类、模板 ${…}）自然放过。
      for (const value of queryParams(uri, 'data')) {
        const data = percentDecode(value);
        if (/^[A-Za-z0-9+/=]{24,}$/.test(data) && !ALLOWED_MIGRATION_DATA.has(data)) {
          problems.push(`S2 ${at}：otpauth-migration 链接里带了非演示批次（data 长 ${data.length}，只报长度不回显）`);
        }
      }
    }
    if (
      /\b[A-Za-z]:\\Users\\/i.test(line) ||
      /\/Users\/[a-z0-9_.-]+\//i.test(line) ||
      // Unix 家目录：Linux 的 /home/<user>/ 与 root 的 /root/（Windows 机器上同样是可移植性毒药）
      /\/(?:home|root)\/[a-z0-9._-]+\//i.test(line)
    ) {
      problems.push(`S4 ${at}：绝对用户目录。跨两机开发，改写 %USERPROFILE% / $env:USERPROFILE / $DSH_HOME`);
    }
    if (/\b[A-Za-z]:\\[^\s`|)]*(passwordbook|Agent memory|\.dsh|\.credentials)/i.test(line)) {
      problems.push(`S5 ${at}：本机凭据体系的绝对路径。设计与密码本脱钩，别把地址写进代码或文档`);
    }
  });
}

const seen = new Set();
const uniq = problems.filter((p) => (seen.has(p) ? false : seen.add(p)));

if (uniq.length) {
  console.error(`✗ 疑似泄密 / 不可移植，共 ${uniq.length} 处：\n`);
  for (const p of uniq.slice(0, 60)) console.error('  ' + p);
  if (uniq.length > 60) console.error(`  …另有 ${uniq.length - 60} 处`);
  console.error('\n真实种子与本机凭据路径一律不进仓库。要测就用 RFC 6238 附录 B 的演示常量。');
  process.exit(1);
}
console.log(`✓ 扫了 ${files.length} 个文件：没有可疑种子、没有加密库文件、没有绝对用户目录`);
