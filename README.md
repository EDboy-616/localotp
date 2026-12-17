<div align="center">

<img src="src-tauri/icons/128x128.png" width="92" alt="LocalOTP" />

# LocalOTP

### Windows 上的离线两步验证码器。你的种子只留在这台电脑。

**无账号 · 无云同步 · 无上传 · 无遥测 · 出码不依赖网络**

<br/>

[![Latest release](https://img.shields.io/badge/latest%20release-v0.7.1-0F766E?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/EDboy-616/localotp/releases/tag/v0.7.1)
[![Windows](https://img.shields.io/badge/Windows-10%20%2F%2011%20x64-0078D4?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/EDboy-616/localotp/releases/tag/v0.7.1)
[![RFC 6238](https://img.shields.io/badge/RFC-6238-0F766E?style=for-the-badge)](https://www.rfc-editor.org/rfc/rfc6238)
[![License](https://img.shields.io/badge/license-MIT-111111?style=for-the-badge&logo=opensourceinitiative&logoColor=white)](LICENSE)

<br/>

[下载 Windows 版](https://github.com/EDboy-616/localotp/releases/tag/v0.7.1) · [更新日志](CHANGELOG.md) · [安全说明](SECURITY.md)

</div>

---

LocalOTP 把 RFC 6238 的一次性验证码放在本机加密库里。添加网站提供的设置密钥后，登录时点一下就能复制验证码；账号、密钥和恢复码都不会离开这台电脑。

它适合不想把 2FA 种子交给云同步服务的人：没有账号体系，没有远程配置，也没有“忘记密码”后门。**出厂是空库，没有任何预置条目。**

## 📦 平台

| 平台 | 状态 |
|---|---|
| **Windows 10 / 11 x64** | **当前唯一正式发布平台**；安装版（NSIS，当前用户安装）与免安装版均可在 [Releases](https://github.com/EDboy-616/localotp/releases/tag/v0.7.1) 下载 |
| Android / iOS | 尚未交付；计划复用同一套 `src/core/` 出码内核 |
| macOS | 尚未交付 |

> 两份 EXE 均未做 Authenticode 签名；Windows SmartScreen 可能提示。安装前可用 `Get-FileHash -Algorithm SHA256` 对照 [CHANGELOG](CHANGELOG.md) 的校验值。

## 🖼 界面

<div align="center">
<img src="docs/images/entries-wide.png" width="720" alt="LocalOTP 宽窗主界面：双列大码、倒计时与搜索" />

<table>
<tr>
<td valign="top"><img src="docs/images/entries-narrow.png" width="190" alt="LocalOTP 窄窗单列大码" /></td>
<td valign="top"><img src="docs/images/locked.png" width="250" alt="LocalOTP 锁屏：输入主口令解锁" /></td>
<td valign="top"><img src="docs/images/backup.png" width="250" alt="LocalOTP 备份与恢复：本机自动备份、导出换机备份、从备份恢复" /></td>
</tr>
<tr>
<td align="center">窄窗单列</td>
<td align="center">主口令锁屏</td>
<td align="center">备份与恢复</td>
</tr>
</table>

**宽窗双列 · 大码与倒计时同排 · 窄窗回落单列**
</div>

> 截图为公开 RFC 6238 演示数据，不是任何真实账号；全新安装是空库，不包含示例条目。

## ✨ 功能

<table>
<tr>
<td width="25%" valign="top">

### 🔐 本机保管
- 首次保存直接由 Windows 账户保护
- 可选应用锁（主口令）
- scrypt + AES-256-GCM 信封
- 出厂空库，零预置

</td>
<td width="25%" valign="top">

### 📲 离线出码
- RFC 6238：SHA-1 / SHA-256 / SHA-512
- 6 / 8 位，周期与起点可调
- 宽窗双列大码，窄窗单列
- 断网照常出码

</td>
<td width="25%" valign="top">

### 📥 导入
- Aegis 加密 JSON
- Google 验证器迁移链接 / 二维码
- 二维码图片本地识别
- 逐条预览、查重、知悉

</td>
<td width="25%" valign="top">

### 💾 备份与自救
- 每次写入自动维护本机加密副本
- 完整 `.lotp` 快照导出 / 恢复
- `.bak` 断电回滚
- 关闭应用锁保留 `.escape` 副本

</td>
</tr>
</table>

### 🖥 桌面与校时

- 托盘默认开；开机自启与全局热键可在设置中开启
- 应用锁开启后，可设置失焦 / 空闲自动锁；遮码与一键复制
- 可选 SNTP 自动对表；校准失败只降级，不挡出码
- 账号按置顶与名称排序；名称可先保存、稍后补填

## 🔄 导入、备份与换机

- **导入已有验证码**：从「添加账号」进入导入，可选二维码图片、Aegis 加密 JSON，或包含 Google 验证器迁移链接的 TXT；也可直接粘贴迁移链接。导入前逐条预览并查重。
- **本机自动备份**：每次成功写入更新 `vault.recovery.lotp`；主库无法读取时，可在启动页检查副本并确认恢复。
- **换机或重装**：在「设置 → 备份与恢复」导出完整加密 `.lotp`，另行保存备份口令；新设备点「从备份恢复」。
- **迁移到其他验证码器**：同一入口可导出 Aegis / Google 迁移 / otpauth。跨应用格式**不包含恢复码**；明文导出和迁移二维码含可重新生成验证码的种子，请按凭据同等保管。

## 🔒 数据与安全

| 机制 | 行为 |
|---|---|
| 保管库 | `%APPDATA%\dev.localotp.desktop\vault.lotp`；scrypt 派生 + AES-256-GCM 信封，格式版本 1 |
| 设备保护 | 同目录 `vault.device` 由 Windows DPAPI 绑定当前账户；能进入该 Windows 账户的人也能打开免应用锁的库 |
| 应用锁 | 可选主口令；应用锁与备份口令均无法找回 |
| 自动备份 | 每次成功提交更新 `vault.recovery.lotp`；主库无法读取时可在启动页确认恢复 |
| 写入回滚 | `vault.lotp.bak` 随写入轮换；崩溃或断电最多回到上一版 |
| 关闭应用锁 | 保留关闭时点的口令副本 `vault.escape.lotp`；之后的增删不在其中 |
| 孤儿设备密钥 | 当前账户解不开的 `vault.device` 在建库/恢复时改名隔离为 `vault.device.orphan-*.lotp`，字节保留 |
| 网络 | 只有可选的 SNTP 校时（UDP 123）；无账号、云同步、遥测或崩溃上报 |
| 导出 | Aegis / Google 迁移 / otpauth 均不含恢复码；恢复码只在完整 `.lotp` 快照里 |

> **边界**：这是本机单用户工具，不是云服务。换机、重装或 Windows 账户失效前，请先导出完整 `.lotp` 并另行保存备份口令。设备保护库离开原 Windows 账户后无法直接打开；应用锁与备份口令都没有找回通道。

### Windows 账户保护失效时

关闭应用锁时，LocalOTP 将当时的口令库另存为 `vault.escape.lotp`。它只包含关闭锁那一刻的数据。锁屏提示有这份副本时，应用已检查文件头和长度，能否解开仍取决于文件完整性和当时的主口令。

1. 完全退出 LocalOTP。如果程序还在系统托盘，选择「退出」。
2. 将 `%APPDATA%\dev.localotp.desktop` 整个目录移到安全位置，保留当前保管库、设备密钥和副本。
3. 重新创建原目录，将保留下来的 `vault.escape.lotp` **复制为** 原目录中的 `vault.lotp`。重新打开程序，输入关闭应用锁时使用的主口令。

手上有自行导出的加密 `.lotp` 快照时，也可以完全退出程序并把原数据目录移到安全位置，重新打开后从空库首页选择「从备份恢复」，输入该快照的口令。

## 🚀 快速开始

### 直接下载

从 [Releases](https://github.com/EDboy-616/localotp/releases/tag/v0.7.1) 下载：

| 文件 | 用途 |
|---|---|
| `LocalOTP_0.7.1_x64-setup.exe` | 安装版。按向导安装，之后从开始菜单打开 |
| `LocalOTP_0.7.1_x64-portable.exe` | 免安装版。放到自己的文件夹，双击运行 |

两种 EXE 共用同一个应用标识和数据目录，都需要 Microsoft Edge WebView2 Runtime。核对 SHA-256：

```powershell
Get-FileHash -Algorithm SHA256 .\LocalOTP_0.7.1_x64-setup.exe
```

校验值在 [CHANGELOG.md](CHANGELOG.md) 的 0.7.1 产物节。

### 第一次使用

1. 在需要保护的网站开启双重验证，复制网站提供的设置密钥。
2. 在 LocalOTP 点「添加账号」，粘贴设置密钥或配置链接，再点「保存账号」。名称可稍后补填，带账号信息的链接会自动填入名称和出码参数。
3. 网站要求验证码时，点对应账号的验证码复制，粘贴到登录页面。账号按名称排列，可通过编辑将常用账号置顶。

0.7.1 首次保存或确认导入时，由当前 Windows 账户自动保护本机保管库。保存后即可取码，重新打开也是如此。需要额外口令时，可在设置中开启应用锁。原有口令库可在验证主口令后关闭应用锁。建库后，未确认的录入可作为加密草稿继续填写。

已有加密备份时，可从空库首页直接恢复。已发布的 0.5.0 和原 0.6.3 候选版使用各自的旧首次保存流程。

### 从源码运行

需要 Node.js 24、pnpm 11、Rust stable、Visual Studio C++ 构建工具、Windows SDK 与 WebView2。请在仓库根目录用 PowerShell 7 执行：

```powershell
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
pnpm install
pnpm tauri dev
```

验证并生成安装包：

```powershell
pnpm verify
node scripts/selftest.mjs
pnpm tauri build
```

默认输出目录为 `src-tauri/target/release/`；安装版在 `bundle/nsis/`，免安装版是 `localotp.exe`。

## 🏗 架构

- **`src/core/` 是平台无关内核**：Base32 / HOTP / TOTP、schema、时钟数学、otpauth / Aegis / Google 迁移、二维码导入路由。不 import 任何平台 API，时钟与随机数注入；同一套内核可被桌面端与未来的手机端复用。
- **`src/app.ts` 是 UI 与编排**：所有 DOM 与交互；依赖 DOM 的判定抽成纯函数并注入端口。
- **`src/platform.ts` 是唯一平台适配层**：`@tauri-apps/*` 与 `localStorage` 只在这里出现。
- **Rust 侧不懂条目语义**：IPC 只传 JSON 字符串；schema 的权威定义只有 `src/core/schema.ts`。加密只在 Rust：`lotp-store` 负责 scrypt→AES-256-GCM 信封、原子写、DPAPI 设备凭据与错口令限速；`lotp-aegis` 负责 Aegis v1 容器。
- **出码路径永不依赖网络**：唯一主动联网的代码是 `src-tauri/src/clock.rs` 的 SNTP 客户端；校时失败只降级。
- **Rust 单元测试放在独立目录**：`src-tauri/unit-tests/`（壳与 SNTP）与 `src-tauri/crates/lotp-store/unit-tests/`（信封与 KDF），由生产文件以 `#[cfg(test)] #[path = "..."] mod tests;` 挂载；集成契约测试仍在各 crate 的 `tests/`。

```
src/core/       平台无关算法、schema、导入导出、时钟数学
src/app.ts      UI 与编排
src/platform.ts Tauri IPC 适配
src-tauri/      桌面壳、lotp-store、lotp-aegis、SNTP；unit-tests/ 为内联测试迁出后的归档
tools/          真窗口验收脚本与开发脚手架
tests/          前端单测与第二套实现对拍
```

更细的接手说明见 [CLAUDE.md](CLAUDE.md)、[AGENTS.md](AGENTS.md) 与 [HANDOFF.md](HANDOFF.md)。

## 🧪 验证

```powershell
pnpm verify                # 环境 + 泄密扫描 + tsc/vite build + 前端测试 + Rust 全工作区
node scripts/selftest.mjs  # 独立第二套实现，28 组公开 RFC 向量对拍
```

0.7.1 的记录：`pnpm verify` 前端 28 文件 / 467 条、Rust 92 条 + 1 条联网校时 ignored、泄密扫描 211 文件；`selftest` 28/28。0.7.0 还跑过真窗口 smoke / io-check / tray-check / ui-shots 与正式构建体检 31 项；条数随版本变化，以实际输出为准。

## 📚 文档

| 文档 | 内容 |
|---|---|
| [CHANGELOG.md](CHANGELOG.md) | 版本变更、产物校验值、验收记录 |
| [SECURITY.md](SECURITY.md) | 安全问题反馈方式 |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 开发环境、提交与发版流程、代码风格约定 |
| [AGENTS.md](AGENTS.md) | 仓库铁律、结构不变量、提交与协同 |
| [HANDOFF.md](HANDOFF.md) | 当前状态、常用命令、踩坑表、验收对照 |
| [CLAUDE.md](CLAUDE.md) | Claude Code 的项目指南 |
| [DESIGN.md](DESIGN.md) | 开工前的设计稿（历史，不作现状） |

## ❓ FAQ

**数据存在哪？** `%APPDATA%\dev.localotp.desktop\`。主库是 `vault.lotp`，设备保护模式还依赖 `vault.device` 和当前 Windows 用户。

**能多设备同步吗？** 没有云同步。在一台设备导出完整 `.lotp` 快照，在另一台选择「从备份恢复」；恢复码只随完整快照迁移。

**忘记主口令怎么办？** 无法找回。应用锁和备份口令都没有后门；请保留完整 `.lotp` 快照与对应口令。

**断网能出码吗？** 能。校时是可选的；校准失败时使用最近一次校准或系统时间，出码不依赖网络。

**为什么只有 Windows？** 当前正式交付是 Windows x64；手机端计划复用 `src/core/`，尚未集成。

**EXE 为什么被 SmartScreen 拦？** 两份 EXE 都未做代码签名。可用 `Get-FileHash` 对照 CHANGELOG 的 SHA-256，并自行决定是否运行。

## 📝 最近版本

| 版本 | 亮点 |
|---|---|
| **v0.7.1**（2026-12-17，已发布） | 代码审查修复：导入不再重复 issuer、录入参数校验收紧、清除恢复码不再写空串；生产源码体积精简约 30%，界面与行为不变 |
| **v0.7.0**（2026-11-29，已发布） | 首次保存直接由 Windows 账户保护；应用锁可选；自动维护本机加密副本；导入/编辑/校时/宽屏取码简化；关闭应用锁提示明确给出 `vault.escape.lotp` 与所需口令 |
| **v0.5.0**（2026-11-25，已发布） | 首次 GitHub Release；大码双栏；完整 `.lotp` 快照导出/恢复；备份闭环 |
| **v0.4.0**（2026-11-24） | 二维码图片识别、托盘/自启/全局热键、恢复码提醒、UI 与可访问性 |
| **v0.3.0**（2026-11-23） | Aegis / Google 迁移导入导出与备份通道 |

0.6.x 是 Windows 本地候选迭代，未单独发布；完整历史见 [CHANGELOG.md](CHANGELOG.md)。

## 🤝 反馈与安全

- 发现可能泄露密钥、损坏保管库或绕过应用锁的问题，请按 [SECURITY.md](SECURITY.md) 的私有渠道反馈；不要在 issue 里贴真实种子、验证码、恢复码或主口令。
- 提交前请读 [AGENTS.md](AGENTS.md)：测试只用公开 RFC 常量；`pnpm verify` 绿了再提交；一个改动一个提交。
- 许可证：[MIT](LICENSE) © 2026 EDboy-616。

---

<div align="center">

MIT © 2026 EDboy-616 · LocalOTP

</div>
