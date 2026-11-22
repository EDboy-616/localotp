#!/usr/bin/env node
/*
  防呆闸门：这个仓库保管的是 TOTP 种子。协同开发的人（或 agent）最容易犯的**不可逆**
  错误不是写出 bug，而是"顺手拿一条真种子进测试/进文档"。所以把它写成能数出来的判据，
  挂在 git pre-commit 与 `pnpm check:secrets` 上。

  默认扫全仓受版本控制的文件；pre-commit 传进来的是暂存文件列表。

  判据：
    S1 出现 [A-Z2-7]{26,} 的 Base32 串，且不是 RFC 演示常量（含其加长/截断形态）→ 疑似真实种子
    S2 otpauth:// 里 secret= 长得像真种子（纯 Base32 ≥24 位）、
       otpauth-migration:// 里 data= 带着非演示批次载荷（标准 Base64 ≥24 位，
       兼容裸 +/= 与 %2B/%2F/%3D 两种 percent 形态；防呆闸门，整串全 percent 编码不在判据内）
       且不在白名单                                                              → 同上
    S3 *.lotp / clock.json 进了版本控制                                       → 加密库与时基文件绝不入库
    S4 出现写死的用户目录全路径（Windows 盘符开头，或 Unix 家目录子路径）        → 跨两机开发，换机即坏
    S5 出现本机凭据体系（passwordbook / Agent memory / .dsh / .credentials）的绝对路径
       → 「与密码本没有程序化通道」是设计前提，别把地址写进代码或文档

  白名单里的串全部来自公开 RFC 文档或事实标准示例，任何人都查得到，不构成凭据。
  确实误报就往白名单里加，并在提交信息里说明它出自哪份公开文档。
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

const isDemoShape = (s) =>
  ALLOWED_BASE32.has(s) ||
  [...ALLOWED_BASE32].some((a) => a.length >= 16 && (s.startsWith(a) || a.startsWith(s)));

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

const files = process.argv.slice(2);
const list =
  files.length > 0
    ? files
    : execFileSync('git', ['ls-files'], { encoding: 'utf8' })
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);

const problems = [];
const B32 = /\b[A-Z2-7]{26,}\b/g;
const OTPAUTH = /otpauth:\/\/[^\s"'`)<>\\]*/g;
const MIGRATION = /otpauth-migration:\/\/[^\s"'`)<>\\]*/g;

for (const f of list) {
  if (/(^|\/)vault\.lotp$|\.lotp$|(^|\/)clock\.json$/.test(f)) {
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
        problems.push(`S1 ${at}：疑似真实种子（Base32 长 ${m.length}）：${m.slice(0, 6)}…${m.slice(-4)}`);
      }
    }
    for (const uri of line.match(OTPAUTH) ?? []) {
      const sec = (new URLSearchParams(uri.split('?')[1] ?? '').get('secret') ?? '').replace(/=+$/, '');
      // 只有"看起来真像一枚种子"的才报：模板占位符与故意写坏的断言值放过
      if (/^[A-Z2-7]{24,}$/.test(sec) && !isDemoShape(sec)) {
        problems.push(`S2 ${at}：otpauth 链接里带了非演示种子：secret=${sec.slice(0, 6)}…`);
      }
    }
    for (const uri of line.match(MIGRATION) ?? []) {
      const di = uri.indexOf('data=');
      if (di < 0) continue;
      // data=<标准字母表 Base64>，兼容裸 +/= 与 %2B/%2F/%3D 两种 percent 形态。
      // 空参数、断言占位（QUJD、%2 之类）与模板源码（${…}）过不了 Base64 形状这一关，自然放过。
      const data = uri
        .slice(di + 5)
        .replace(/%2b/gi, '+')
        .replace(/%2f/gi, '/')
        .replace(/%3d/gi, '=');
      if (/^[A-Za-z0-9+/=]{24,}$/.test(data) && !ALLOWED_MIGRATION_DATA.has(data)) {
        problems.push(`S2 ${at}：otpauth-migration 链接里带了非演示批次（data=${data.slice(0, 10)}…）`);
      }
    }
    if (/\b[A-Za-z]:\\Users\\/i.test(line) || /\/Users\/[a-z0-9_.-]+\//i.test(line)) {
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
console.log(`✓ 扫了 ${list.length} 个文件：没有可疑种子、没有加密库文件、没有绝对用户目录`);
