# HANDOFF

写给接手这个仓库的 agent（或三个月后的我）。面向接手，不面向用户 —— 用户看 `README.md`。

## 一句话状态

**v0.1.0（2026-11-22）已完成并验收：Windows 桌面端，出厂空库，RFC 6238 严格实现，scrypt+AES-GCM 本机保管库，SNTP 时基子系统。** 算法口径由两套完全独立的实现互证，界面路径由真窗口端到端冒烟覆盖。

## 铁律（违反其中任何一条，这个项目的存在理由就没了）

1. **不读、不复制、不引用真实凭据。** `D:\Personal\AIHOME\Agent memory\90-附件\凭据\passwordbook.bin` 与 `C:\Users\HOME\.dsh\secure\passwordbook\current.md` 在本仓库的任何代码路径里都不该出现，连"顺手看一眼确认字段"也不行。本 App 与密码本之间没有任何程序化通道，这是设计，不是遗漏。
2. **不要把任何真实种子写进代码、测试、日志、截图、提交信息、对话。** 测试与冒烟只用 RFC 6238/4226 的官方演示种子 `GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ`（它是公开文档里的常量，谁都能查到）。
3. **口令不回显**：`tools/*.ps1` 里连调试信息都只报字符数，不报内容。保持这个习惯。
4. **`tools/` 是开发脚手架，不进产品、不进 bundle。** 里面那个 `LOCALOTP_VAULT_DIR` 旁路只在 `#[cfg(debug_assertions)]` 下编译，正式构建没有这条通路 —— 不要为了测试方便把它挪到 release。
5. **debug 构建的便宜 KDF（`dev_default()`，N=2^14）只对"明确指定的临时目录"生效**；落到 `%APPDATA%` 真库目录时一律满档 N=2^17。别放开这个条件，否则一次随手 `tauri dev` 就会把用户真库的 KDF 弱化。

## 常用命令

```powershell
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"   # 每台机器 cargo 都不在 PATH 里，先补
pnpm test / pnpm test:rust / pnpm build / pnpm tauri dev / pnpm tauri build
node scripts\selftest.mjs                     # 28 组官方向量对拍
node scripts\selftest.mjs <BASE32>            # 额外打印 T−1/T/T+1 现场对码表，可与手机 Aegis 比
pwsh -NoProfile -File tools\smoke.ps1         # 34 项真窗口断言（打 dev 实例 + 临时库目录）
pwsh -NoProfile -File tools\release-check.ps1 # 17 项正式构建体检（跑完自己清掉测试库）
```

`tools/` 里逐个的用途见 `README.md` §9。改任何 `.ps1` 之后先做语法体检（不执行）：

```powershell
$errs=$null; [void][System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $p),[ref]$null,[ref]$errs); $errs
```

## 结构上的几个"故意"

- **`src/core/*.ts` 不许 import 任何平台 API**，时钟与随机数从参数注入。这样同一份 core 能跑在 vitest、浏览器、Tauri webview 三处，也是"二期做手机端可以复用"的前提。
- **Rust 侧完全不懂条目语义**：它只接一个 JSON 字符串。schema 的权威定义只有 `src/core/schema.ts` 一处，不会出现两边口径打架。
- **保管层契约测试有两份**（`tests/vault.test.ts` 打内存后端 / `src-tauri/crates/lotp-store/tests/store_contract.rs` 打真文件），语义一一对应。换后端实现时必须两份都绿。
- **`scripts/selftest.mjs` 是第二套实现**（Node `crypto` + 自带 Base32），不是被测代码的镜像。改算法时如果只动一边，对拍立刻红 —— 这是刻意的。
- **`base32.ts` 把"纯解码"和"TOTP 密钥策略"分开**：`decodeBase32()` 不限长度（官方向量里就有 1 字节的 `MY`），`decodeTotpSecret()` 才管 10/20 字节门槛。别把它们合回去。
- **对表失败只降级、不挡路**：出码永远不依赖网络。`clock.rs` 里 DNS 解析也带截止时间，因为解析挂死会把"对表"按钮变成未知死活。

## 踩过的坑（都在近期，别再花时间重新发现）

| 现象 | 原因 / 解法 |
| --- | --- |
| `pnpm install` 退出码 1：`ERR_PNPM_IGNORED_BUILDS: esbuild` | pnpm 11 删了 `onlyBuiltDependencies`，换 `allowBuilds` 映射表且 `strictDepBuilds` 默认真。解法在 `pnpm-workspace.yaml` |
| `tauri dev` 编到 380/381 时崩，`EBUSY: resource busy or locked` 指向 `src-tauri\target\...\.exe` | vite/chokidar 在 watch 构建产物。`vite.config.ts` 的 `server.watch.ignored` 已排除 `**/src-tauri/**` |
| release exe 起来是一张 "localhost 拒绝连接" 的 Edge 错误页 | 用 `cargo build --release` 直接产出 —— 少了 `custom-protocol` feature，它去连 devUrl。**只认 `pnpm tauri build`** |
| 第二个实例（release）连不上调试端口、直接退出 | 两个构建共用同一个 WebView2 用户数据目录，`--remote-debugging-port` 不同就打架。自动化前先 `Get-Process localotp \| Stop-Process -Force` |
| 冒烟脚本一点按钮就把刚填的表单清空 | 产品的"失焦即锁 + 空闲 60s"是对的，是我的自动化在抢前台。脚本先临时关掉这两条，验完再打开 |
| Rust 测试函数名写中文报 `missing parameters for function definition` | 中文名必须是一个完整标识符（不能有空格），否则被切成 `fn xxx` + 垃圾 token |
| CDP 报 `页面求值抛错：Uncaught` | 往 JS 里拼字符串忘了 `| ConvertTo-Json`（尤其中文正则字面量）；或应用其实已经上锁、选择器取到 `null` |
| `Zeroizing::zeroize()` 编译不过 | 需要 `use zeroize::Zeroize`；更简单的做法是直接 `*g = None` 让 Drop 去清 |
| `aes_gcm::Tag<Cipher>` 类型级算术报错 | 别手工拆 tag。用 `Aead::encrypt/decrypt` + `Payload{msg,aad}`，tag 附在密文尾部（现在的 `.lotp` 布局就是这么定的） |
| `KdfParams` derive `Copy` 失败 | 里面有 `String`，只能 `Clone` |

## 验收对照（m00086 批准的计划里那 5 条）

| # | 标准 | 现状与证据 |
| --- | --- | --- |
| 1 | 单测断言 RFC 6238 表 1 全 18 组 + RFC 4226 附录 D 全 10 条，另有对码表 | `pnpm test` 133 passed；`node scripts\selftest.mjs` 28/28 一致 |
| 2 | 出可双击的安装包，首启 = 设主口令 → 空列表，零预置 | `pnpm tauri build` 出 NSIS 1.14 MiB / MSI 1.73 MiB / exe 3.1 MiB；`release-check.ps1` 1.1–3.3 全绿 |
| 3 | 断网可出码、倒计时正常、状态条显示用的是多久前的偏移而不报错 | `smoke.ps1` 第 6 段用必然解析失败的域名模拟断网：6.2 明说对表失败、6.3 仍在出码、6.4 降级态的码仍与独立实现一致 |
| 4 | 同一假种子同一 30 秒格与手机 Aegis 出同一个码 | 已做机器版（4.1/6.4/`release-check` 4.1：界面码 == `selftest.mjs` 的 T−1/T/T+1）；人肉对 Aegis 尚未执行，等用户 |
| 5 | 空闲 60 秒或失焦必须重新解锁 | `smoke.ps1` 5.1/5.2（失焦回解锁屏、锁屏看不到条目），默认值在 `DEFAULT_SETTINGS` |

## 下一步（v1.1 的顺序，别打乱）

1. **导入导出 + 备份通道**（Aegis 加密 JSON、`otpauth-migration://`）。现在"只能一条条录进来、没有出口"是最大的风险面，比任何功能缺失都严重。
2. 二维码识别（`zxing-wasm`，本地跑，不上传）。
3. 托盘 + 自启 + 全局热窗。
4. 恢复码缺口的显式提醒（GitHub 这类站点只有种子没有恢复码 = 单点）。
5. 手机端：复用 `src/core/`（这正是它不 import 平台 API 的回报），只做"出码器"，不做密码管理器。

`DESIGN.md` 是开工前的设计稿（v0.1，里面"一期做 PWA"的判断已被用户 2026-11-22 的"先做桌面端"取代）—— 留作决策考古，不作现状说明。
