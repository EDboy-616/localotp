# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目定位

LocalOTP：Windows 上的**离线** TOTP 出码器（RFC 6238），Tauri 2 + 原生 TypeScript + Rust。真实 2FA 种子存在用户本机。Windows x64 **0.7.1** 已发布（GitHub Release v0.7.1），提供 NSIS 与免安装 EXE。

风险排序（改动前先自问动的是第几层）：① 真种子进代码/测试/日志/截图/提交（不可逆）② 算法偏离 RFC ③ 加密/锁定契约被破坏（用户库打不开）④ UI/文案。

**先读 [AGENTS.md](AGENTS.md) → [HANDOFF.md](HANDOFF.md)**：五条铁律、当前状态、命令、踩坑表、验收对照都在那里。本文件是速查与架构索引，冲突时以 AGENTS.md / HANDOFF.md 为准。README.md 面向用户；DESIGN.md 是过期设计稿（“一期做 PWA”等判断已被实现取代），只作决策考古。

明确不做：云同步、忘记密码找回、遥测/统计/崩溃上报、MD5/SHA320 之类非标参数。这不是排期问题，是立场问题。

## 常用命令

Windows 上 cargo 通常不在 PATH；所有 `.ps1` 一律用 PowerShell 7（`pwsh`），Windows PowerShell 5.1 会按 ANSI 解码 UTF-8，中文与正则全坏。

```powershell
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"   # 每台机器都先补
pnpm install                 # prepare 把 core.hooksPath 指到 .githooks（提交即扫描暂存文件）
pnpm verify                  # 硬闸门：环境自检 + 泄密扫描 + tsc/vite build + vitest + Rust 全工作区
```

单项：

```powershell
pnpm build                   # tsc --noEmit && vite build
pnpm test                    # vitest run（node 环境，跑 tests/**/*.test.ts）
pnpm exec vitest run tests/totp.test.ts          # 单个测试文件
pnpm exec vitest run tests/totp.test.ts -t "..." # 按测试名过滤
pnpm test:rust               # cargo test --workspace --manifest-path src-tauri/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml -p lotp-store --test store_contract <过滤名>  # 单条 Rust 测试
pnpm check:secrets           # 全仓泄密/不可移植路径扫描（pre-commit 只扫暂存文件）
pnpm check:env               # 工具链、当前平台 target、Tauri CLI 自检
node scripts/selftest.mjs    # 独立第二套实现，28 组公开 RFC 向量对拍
node scripts/selftest.mjs <BASE32>  # 额外打印该种子 T−1/T/T+1 对码表，可与手机比
pnpm minify:css              # 改完 src/styles.css 后恢复单行压缩形态
```

开发与构建：

```powershell
pnpm tauri dev               # 需要 WebView2；vite strictPort 固定 5173
pnpm tauri build             # 唯一认可的正式产物入口（NSIS 安装版 + 同次构建的免安装 localotp.exe）
```

**不要用 `cargo build --release` 当产物**：它缺 `custom-protocol` feature，release exe 会去连 devUrl，启动后是一张“localhost 拒绝连接”错误页。

真窗口验收（脚本会自举 dev server，只碰临时库，跑完自己收掉自己拉起的进程）：

```powershell
pwsh -NoProfile -File tools/smoke.ps1          # 端到端冒烟；需要先跑过一次 pnpm tauri dev 让 debug exe 存在
pwsh -NoProfile -File tools/io-check.ps1       # 导入导出全链路
pwsh -NoProfile -File tools/tray-check.ps1     # 托盘/自启/热键
pwsh -NoProfile -File tools/ui-shots.ps1       # 截图与布局断言
pwsh -NoProfile -File tools/release-check.ps1  # 正式产物体检；需先 pnpm tauri build，并先退出所有 localotp 实例
```

改过 `.ps1` 先用 PowerShell 7 做语法体检（把 `$p` 换成脚本路径）：

```powershell
$errs=$null; [void][System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $p),[ref]$null,[ref]$errs); $errs
```

CI（[.github/workflows/ci.yml](.github/workflows/ci.yml)）：Ubuntu 跑前端测试与泄密扫描；Windows + macOS 跑 Clippy 与 `pnpm verify`；macOS 对六个移动 target 跑 `cargo check -p lotp-store -p lotp-aegis`。本地 `pnpm verify` 仍是提交前硬闸门；测试条数随版本走，别在文档里写死。

## 架构大图

```
index.html → src/main.ts → src/app.ts             # UI 与编排，全部 DOM 都在这里（约 4k 行）
                               ↓
                         src/platform.ts           # 唯一允许 @tauri-apps/* 与 localStorage 的文件
                               ↓ JSON 字符串 IPC
src-tauri/src/lib.rs（壳：命令/托盘/热键/窗口） + clock.rs（全程序唯一主动联网：SNTP）
       ↓
crates/lotp-store（scrypt→AES-256-GCM 信封、原子写、DPAPI 设备凭据、错口令限速）
crates/lotp-aegis（Aegis v1 容器加解密，只收文本与口令）
```

- **`src/core/*.ts` 是平台无关内核**：算法（base32 / hotp / totp）、数据模型（schema）、时钟数学（clock）、导入导出（otpauth / aegis / migration / import / qrimport / recoveryhint）、保管门面（vault）、剪贴板。不许 import `@tauri-apps/*`，也不许 import 依赖 `window` / `document` 的模块；平台能力经 `globalThis` 可选探测并带降级，时钟与随机数由参数注入。已知硬依赖：`src/core/hotp.ts` 直接使用 `globalThis.crypto.subtle`，缺 WebCrypto 即抛错且无注入口（手机端复用前要先补注入或确认目标运行时有 polyfill）。
- **Rust 完全不懂条目语义**：IPC 收发的 payload 就是一个 JSON 字符串，schema 的权威定义只有 `src/core/schema.ts` 一处。别在 Rust 里加字段校验，否则两边口径打架。
- **加密只在 Rust**：前端只交明文 payload / 收明文 payload；主口令与派生密钥不过 IPC 边界（设备凭据与派生只在 Rust 内使用）。浏览器 dev 用 `createMemoryBackend`，刷新即失。
- **`src/app.ts` 集中 UI 与编排**；依赖 DOM 的判定要抽成纯函数 + 注入端口，例：`save.ts`（导出三态）、`system-modal.ts`（系统对话框期间抑制失焦锁）、`autostart.ts`（期望值/已应用值分离）、`persist-busy.ts`（忙 vs 失败）、`draft-writer.ts`（草稿写入）、`load-notices.ts`（core 与 UI 唯一 notice 接缝）、`filepick.ts`（文件选择闸门，实例必须由 app.ts 注入，模块里别自建）。
- **生产源码保持紧凑（0.7.1 起）**：核心文件只在顶部保留 1 行不变量说明，详细依据写进 CHANGELOG / HANDOFF / 测试名；Rust 单元测试放 `src-tauri/unit-tests/` 与 `src-tauri/crates/lotp-store/unit-tests/`（`#[cfg(test)] #[path]` 挂载）；`src/styles.css` 是压缩单行，改完跑 `pnpm minify:css`。协作与发版细见 [CONTRIBUTING.md](CONTRIBUTING.md)。
- **出码路径永不依赖网络**：校时失败只降级、只说实话，不弹阻塞框、不拒绝出码。联网只发生在 `src-tauri/src/clock.rs`（SNTP/UDP 123）。
- 托盘/自启/热键：**决策住 vault payload（前端权威），Rust 只执行**；锁定态启动先按出厂默认跑，解锁后补推。

### 首次建库与保护模式（0.7.x）

无库时首启直接进空列表（不强制设口令、不放预置）。Windows 上空库的 `Status` 报 `protection: "device"`，所以第一次显式保存/确认导入由 `persistDetailed` 的 `createDevice` 分支直接 `initDevice` 建 DPAPI 设备库；应用锁默认关，可在设置里开启（`enableAppLock`；尚无库时走 `vault.init`），关闭应用锁会转回设备保护并留下 `vault.escape.lotp`。空库的自动草稿保存不会建库（`canSaveDraft` 要求 `vaultExists`），只有明确提交才建库。非 Windows 的空库走 `password` 分支，首次保存先经 `firstMaster` 面板设主口令。

注意：HANDOFF 的「0.6.3 候选版收口」与「2026-11-26 首批改动记录」描述的是**已交付的 0.6.3 产物**与旧强制备份闸门；0.7.0 起已删除 `src/device-init-gate.ts` 与对应测试，别再按那两节恢复旧流程。README 也明确区分“已发布 0.5.0 和原 0.6.3 产物”的首次保存流程。

### 磁盘上的东西（都住 Tauri `app_data_dir()`，Windows 为 `%APPDATA%\dev.localotp.desktop\`）

| 文件 | 角色 |
| --- | --- |
| `vault.lotp` | 主库：LOTP1 信封（scrypt + AES-256-GCM），`VAULT_VERSION = 1` |
| `vault.device` | 设备保护的 DPAPI sidecar（绑定当前 Windows 账户） |
| `vault.lotp.bak` | 每次成功写入都轮换的断电回滚件 |
| `vault.recovery.lotp` | 最近一次成功提交的主库密文，本机“自动备份/恢复”用 |
| `vault.escape.lotp` | 仅“关闭应用锁”时刷新的口令版主库原字节；`write_atomic` 永不触碰 |
| `vault.device.orphan-*.lotp` | 解不开的孤儿设备密钥隔离副本；**必须以 `.lotp` 结尾**才被两道泄密闸门看见 |
| `clock.json` | 明文时基缓存（偏移/漂移/来源，不含密钥），断网冷启动靠它 |

`.bak` 与 `.escape` 是两个角色，不许合并：`.bak` 活不过下一次成功写入，逃生件只在关锁路径刷新；谁让普通写入也更新逃生件，DPAPI 失效时最后那道凭证就会被覆盖掉。隔离副本改名只许字符串拼接——`Path::with_extension` 会把 `vault.device` 的整段扩展名换掉，产出两道闸门都看不见的名字。

恢复码（`recoveryCodes`）只随完整加密 `.lotp` 快照迁移；跨应用导出（Aegis / 迁移）不包含。恢复码提醒字段是纯 UX，`VAULT_VERSION` 不递增。

### 测试里的“多套独立实现”

- 保管层契约有两份且语义一一对应：`tests/vault.test.ts`（内存后端）与 `src-tauri/crates/lotp-store/tests/store_contract.rs`（真文件）。换后端或改状态映射必须两份都绿。
- `scripts/selftest.mjs` 是独立第二套算法实现（node:crypto + 自带 Base32），故意不 import 生产代码；`tests/parity-io.test.ts` + `tests/aegis-node-port.mjs` 是导入导出的第二实现。改算法只动一边，对拍立刻红——别把它们改成生产代码的镜像。
- 前端测试跑在 node 环境（见 `vite.config.ts`），不许 import `app.ts`；需要 DOM 的判定逻辑应抽成纯模块。
- Rust 单元测试分离在 `src-tauri/unit-tests/`（clock_tests / shell_rules_tests）与 `src-tauri/crates/lotp-store/unit-tests/`（envelope_tests / kdf_tests），由生产文件 `#[cfg(test)] #[path = "..."] mod tests;` 挂载；Rust 集成契约测试放 `crates/*/tests/`。
- 测试与冒烟只用公开常量：RFC 6238 附录 B 表 1、RFC 4226 附录 D；RFC 覆盖不到的格式可用公开仓库的公开演示向量（如 scito/extract_otp_secrets 的 `example_export.txt` 一族），出处逐条注明在测试文件头。

## 安全红线（违反即不可逆）

1. **不读、不写、不引用真实凭据**。本机另有一套加密凭据体系，其路径与内容都不属于本仓库，本 App 与它没有任何程序化通道——这是设计，不是待办。
2. **测试/文档/日志/截图/提交信息只用公开常量**，真实种子绝不入库。
3. **口令与种子不回显**：脚本与日志只报长度、只报“对不对”。
4. **`vault*.lotp` / `clock.json` 永不入库**：`.gitignore` 之外还有 `scripts/check-no-secret.mjs` 的 S1–S5 判据（Base32/otpauth/migration 载荷、lotp/clock 文件名、写死的用户目录、本机凭据体系路径）。pre-commit 会拦暂存文件，别绕过。
5. **`tools/` 是开发脚手架**：不进产品、不进 bundle、不进 Rust 依赖图。`LOCALOTP_VAULT_DIR` 旁路只在 `#[cfg(debug_assertions)]` 下存在；便宜 KDF 只对临时目录生效，落到真库目录一律满档 scrypt（N=2^17）。别为测试方便挪到 release。

结构不变量：

- `src/core/*.ts` 不许 import 任何平台模块；平台适配只准待在 `src/platform.ts`。
- 格式变化必须向后兼容：`.lotp` 与 `clock.json` 的 `version` 一旦递增，旧文件还要能读或明确报错，不许静默读错。
- `base32.ts` 把“纯解码”（`decodeBase32`，任意长度，官方向量里有 1 字节的 `MY`）与“TOTP 密钥策略”（`decodeTotpSecret`，80 位受理、160 位以下警告）分开，别合回去。
- 出厂必须是空库：不加预置条目、示例账号、演示种子。
- `#[tauri::command]` 做磁盘 I/O、scrypt、网络或可能 sleep 的必须标 `async`：同步命令内联在 UI 线程上执行，会把窗口冻住。
- capabilities 只给 `core:event:default`；自启、热键、托盘、关窗到托盘全部在 Rust 侧执行，前端只经自研 `shell_*` 命令推决策结果。
- 出码路径永不依赖网络；校时失败只降级、只说实话。

## 提交与协同

- 远端是私有仓库 `EDboy-616/localotp`，默认分支 `main`；单人项目可直推。并行开发用短命分支 + `git worktree`，一个功能一个。
- 提交前 `pnpm verify` 绿；提交信息写清**为什么**，不写“update code”。修掉自己写的 bug 归到 `CHANGELOG.md` 的「修复」段（它是诚实清单，不是营销稿）。
- 动过 `src/core/` 或 `lotp-store` 而没跑对拍与两份契约测试的提交，视为未完成。
- 版本号四处联动：`package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`；当前无自动同步校验，发版时人工比对。
- 真窗口脚本串行跑：debug 与 release 会争同一个 WebView2 用户数据目录。先停掉正在运行的 localotp；脚本只收自己拉起的进程，别 taskkill 不是自己拉起的 vite（下一轮外部闸门还要用）。
- `gh` 可能因 PATH 看起来“未登录”（scoop shim），用绝对路径调用即可。改 `.github/workflows/` 推送若被拒是令牌缺 `workflow` scope，不是代码问题——完整口径见 HANDOFF「多 agent 协同」。

## 高价值踩坑（完整表在 HANDOFF）

- CSP 有两处：`src-tauri/tauri.conf.json`（release 以响应头下发）与 `index.html` 的 meta（dev 页面实际生效的是它）。改 wasm 相关策略必须两处都改。
- 真窗口脚本一片红先查运行前提：debug 二进制按 `devUrl` 连 5173，vite 不在听时 WebView2 展示 `chrome-error://chromewebdata/`，localStorage 访问直接抛。脚本已会自举 `Ensure-DevServer`。
- `vite.config.ts` 的 `server.watch.ignored` 必须排除 `src-tauri/**` 等，否则 chokidar 会 watch 链接器占用的 exe，`EBUSY` 崩掉 dev server。
- 前端资源被 tauri-codegen 压缩嵌入 exe，对 exe 明文 grep 字符串恒 0 命中，证明不了任何事；要断言产物内容就查 `dist/` bundle。
- “忙”与“失败”必须分开（`persist-busy.ts` / `draft-writer.ts`）：防抖 timer 与忙等待 timer 不许共用。把忙报成失败会让 `#draft-lock-pending` 把空闲/失焦/托盘三条上锁路都变成 no-op，退出流程还会 await 一条永不 settle 的 Promise。
- 读库 schema 是两级口径：条目坏整库拒绝（宁可让用户手工回滚，也不静默丢种子）；便利字段坏就地丢弃 + 一条固定 notice，经 `load-notices.ts` 只走非阻塞 toast。notice 文案不含字段名/值/长度。
- 真窗口脚本的等待函数里诊断只用 `Write-Host`，`Write-Output` 会混进返回值把断言变假绿；拼进 JS 字符串的正则别用 `\d`（用 `[0-9]`，或整段 `ConvertTo-Json`）。
- HANDOFF 的部分章节是历史记录：2026-11-26 的强制备份闸门（`device-gate-cover`）与 0.6.3 收口流程已不在当前代码里；读它们时先对照 HEAD，别把历史口径当现状。
- 两个实例共用一个 WebView2 用户数据目录会抢调试端口，自动化前先清理进程或给测试实例独立 profile。

## 验收口径

- 自动闸门：`pnpm verify` 退出码 0 + `node scripts/selftest.mjs` 28/28 一致。
- 改 UI/交互：至少重跑 `tools/smoke.ps1`；改导入导出再跑 `tools/io-check.ps1`；改托盘/自启/热键跑 `tools/tray-check.ps1`；要宣称产物更新则 `pnpm tauri build` + `tools/release-check.ps1`。
- 脚本验不了的 OS/实拍/人肉项（安装向导、真重启自启、托盘菜单点击、实拍二维码识别率、真实 Aegis 互测、真人读屏等）在 HANDOFF 有清单。别把“自动闸门绿”说成“全部验收完成”。