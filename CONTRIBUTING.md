# 参与与发版约定

本仓库处理真实的两步验证（TOTP）种子，规矩比普通项目多。**动手前先读 [AGENTS.md](AGENTS.md) 与 [HANDOFF.md](HANDOFF.md)**；安全问题按 [SECURITY.md](SECURITY.md) 反馈。这里只列日常协作、代码风格与发版口径。

## 开发环境

- Windows 10 / 11 x64，PowerShell 7（`pwsh`）。Node.js 24、pnpm 11、Rust stable、Visual Studio C++ 构建工具、Windows SDK、WebView2。
- `cargo` 通常不在默认 PATH，先补：`$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"`。
- 首次安装依赖：`pnpm install`（`prepare` 会把 `core.hooksPath` 指向 `.githooks`，提交时自动做泄密扫描）。

## 提交前

```powershell
pnpm verify                # 环境自检 + 泄密扫描 + tsc/vite build + 前端测试 + Rust 全工作区
pnpm selftest              # 独立第二套实现对拍 28 组公开 RFC 向量
```

- 改 UI/交互至少重跑 `tools/smoke.ps1`；改导入导出重跑 `tools/io-check.ps1`；改托盘/自启/热键重跑 `tools/tray-check.ps1`。真窗口脚本都只碰临时库并自行收尾。
- 改过 `src/core/` 或 `lotp-store` 时，前端对拍（`tests/parity-io.test.ts`、`tests/aegis-node-port.mjs`）与两份保管契约（`tests/vault.test.ts`、`src-tauri/crates/lotp-store/tests/store_contract.rs`）必须全绿。

## 提交规范

- 提交信息写清**为什么**与影响面，不写“update code”。一个改动一个提交。
- 修掉缺陷时同时补回归测试，并把条目归入 `CHANGELOG.md` 对应版本的「修复」段。CHANGELOG 是诚实清单，不是营销稿。
- 测试、日志、截图、提交信息只用公开 RFC 常量或公开演示向量；口令与种子不回显；`*.lotp` / `vault.device` / `clock.json` 永不入库。
- 文档里引用源码位置只写文件与符号名，不写行号。

## 代码风格

- `src/core/*.ts` 不 import 任何平台模块，`src/platform.ts` 是唯一 Tauri IPC 适配层，UI 只在 `src/app.ts`。
- Rust 不懂条目语义，IPC 只传 JSON 字符串；加密只在 Rust。
- **紧凑优先**：生产源码（`src/**/*.ts`、`src/styles.css`、`src-tauri` 生产 `.rs`）维持精简体量。核心文件只在顶部保留 1 行不变量说明；详细依据写进 CHANGELOG / HANDOFF 或测试名，不堆长注释。
- Rust 单元测试不写在生产文件里：`src-tauri/unit-tests/`、`src-tauri/crates/lotp-store/unit-tests/`，用 `#[cfg(test)] #[path = "..."] mod tests;` 挂载；集成契约测试放 `crates/*/tests/`。
- `src/styles.css` 以压缩后的单行形态入库；修改前先格式化展开，改完执行 `pnpm minify:css` 再 `pnpm build`。
- TypeScript 保持单行 `import`；`pnpm check:secrets` 会扫描不可移植的绝对路径与疑似凭据。

## 分支与发布

- 远端为私有仓库 `EDboy-616/localotp`，默认分支 `main`，`next` 为预发布分支；单人项目允许直推，改动保持可回溯。
- 版本号在 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock` 四处同步。版本号遵循语义化版本。
- 发版顺序：
  1. 版本号四处同步，CHANGELOG 顶部新增 `## [x.y.z] — YYYY-MM-DD`（修复 / 改进 / 精简 / 验证 / Windows x64 产物表）。
  2. `pnpm verify`、`pnpm selftest`，以及 `pnpm tauri build`（唯一认可的正式产物入口，不要用 `cargo build --release`）。
  3. 跑 `tools/release-check.ps1`（正式构建体检；先退出所有 localotp 实例）。
  4. 产物重命名为 `LocalOTP_x.y.z_x64-setup.exe`（NSIS）与 `LocalOTP_x.y.z_x64-portable.exe`（免安装），生成 `SHA256SUMS.txt`，同步放到本地交付目录 `LocalOTP-releases/x.y.z/` 并写 `RELEASE_NOTES.md`。
  5. 提交、打 annotated tag `vx.y.z`、推送分支与 tag；用 `gh release create vx.y.z` 创建 GitHub Release，上传两份 EXE 与 `SHA256SUMS.txt`。
  6. 回填“已发布”状态与产物校验值到 CHANGELOG / HANDOFF / README / AGENTS / CLAUDE，再提交并推送一次文档更新。
- 两份 EXE 均未做 Authenticode 签名；安装向导、覆盖升级、SmartScreen 与真人读屏属于人工验收项，发布说明里如实标注。