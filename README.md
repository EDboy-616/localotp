<div align="center">

<img src="src-tauri/icons/128x128.png" width="96" alt="LocalOTP" />

# LocalOTP

### 离线、本地、加密的 TOTP 验证码器

**验证码只保存在你的设备上。断网也能出码，不注册、不上传、不同步。**

<br/>

[![Version](https://img.shields.io/badge/version-v0.5.0-2E7D32?style=for-the-badge&logo=semantic-release&logoColor=white)](CHANGELOG.md)
[![CI](https://img.shields.io/badge/CI-passing-2E7D32?style=for-the-badge&logo=githubactions&logoColor=white)](https://github.com/EDboy-616/localotp/actions/workflows/ci.yml)
[![Windows](https://img.shields.io/badge/Windows-current%20platform-0078D6?style=for-the-badge&logo=windows&logoColor=white)](#-平台状态)
[![License](https://img.shields.io/badge/license-MIT-7C3AED?style=for-the-badge&logo=opensourceinitiative&logoColor=white)](#-license)

[![Tauri](https://img.shields.io/badge/Tauri-2-24C1E0?style=for-the-badge&logo=tauri&logoColor=white)](#-架构)
[![Rust](https://img.shields.io/badge/Rust-store-000000?style=for-the-badge&logo=rust&logoColor=white)](#-架构)
[![TypeScript](https://img.shields.io/badge/TypeScript-core-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](#-架构)
[![AES-256-GCM](https://img.shields.io/badge/AES--256--GCM-0F766E?style=for-the-badge&logo=letsencrypt&logoColor=white)](#-数据与安全)

<br/>

[快速开始](#-快速开始) · [功能](#-功能) · [数据与安全](#-数据与安全) · [更新日志](CHANGELOG.md) · [开发交接](HANDOFF.md)

</div>

---

LocalOTP 把网页登录用的两步验证码保存在本机。Windows 默认使用当前登录账户保护数据，重开软件即可继续取码。需要独立主口令时，可在设置中开启应用锁。已有主口令的保管库继续使用原口令。

本地开发版本为 **0.6.0**。上一次发布的 Windows x86_64 版本为 **0.5.0**。macOS、Android 与 iOS 尚未发布客户端。

<div align="center">

<img src="docs/assets/app.png" width="900" alt="LocalOTP 主界面：大码双栏、搜索、条目详情与倒计时" />

</div>

---

## ✨ 功能

<table>
<tr>
<td width="33%" valign="top">

### 🔐 本地加密保管

- Windows 自动保存，应用锁可按需开启
- AES-256-GCM 加密本机保管库
- scrypt 派生密钥
- 条目、恢复码与设置一起加密

</td>
<td width="33%" valign="top">

### ⚡ 大码出码

- 大码双栏，点击即复制
- 独立倒计时与时间轨
- 支持 SHA1 / SHA256 / SHA512
- 支持 6–8 位与自定义周期

</td>
<td width="33%" valign="top">

### 📦 导入与备份

- Aegis JSON 导入
- Google Authenticator 迁移链接
- 本地二维码图片识别
- 完整 `.lotp` 加密快照

</td>
</tr>
<tr>
<td width="33%" valign="top">

### 🛡 恢复码保管

- 每个条目可记录恢复码
- 恢复码随主库加密保存
- 跨应用导出明确排除
- 完整备份才包含恢复码

</td>
<td width="33%" valign="top">

### 🖥 桌面壳层

- 托盘与关窗到托盘
- 当前用户开机自启
- 全局热键唤出
- 空闲、失焦与隐藏时锁定

</td>
<td width="33%" valign="top">

### 🌙 离线优先

- 出码路径不依赖网络
- 校时失败只降级提示
- 支持浅色、深色、跟随系统
- 无遥测、统计或崩溃上报

</td>
</tr>
</table>

---

## 📊 平台状态

| 平台 | 状态 | 说明 |
|---|---|---|
| **Windows** | **当前主要开发平台** | Tauri 桌面端、加密保管库、托盘、自启、热键与安装包 |
| **macOS** | 内核已验证 | Rust 保管层与 TypeScript 核心可复用，尚未发布桌面应用 |
| **Android** | 仅内核检查 | `lotp-store` 与 `lotp-aegis` 已通过多 target 编译检查，移动应用未动工 |
| **iOS** | 仅内核检查 | 同上；需要 Apple 工具链与签名后才能发布 |

> 手机端的既定方向是复用 `src/core/` 与 Rust 保管内核，只做出码器，不做密码管理器。

---

## 🖼 界面与交互

- **大码双栏**：宽窗双列、窄窗单列，验证码保持 39–43px 的视觉优先级。
- **详情独立模态**：密钥显隐、备注、高级参数、复制、置顶、编辑与删除集中在详情中。
- **备份与迁移**：桌面端空列表提供「从备份恢复」。日常使用时，可在设置的备份中心导出快照或迁移账号。
- **键盘与可访问性**：原生按钮、完整焦点环、模态焦点循环、背景 `inert`、可见焦点回退。
- **触控命中区**：窄屏页脚与图标按钮保持至少 44px 的可点击区域。

---

## 🔒 数据与安全

| 机制 | 行为 |
|---|---|
| 主库加密 | AES-256-GCM 与 scrypt。免应用锁时使用随机凭据，由 Windows DPAPI 当前用户保护；启用应用锁后使用主口令。 |
| 自动保存 | 未确认的新账号以加密草稿保存，确认后加入列表。编辑保存和导入确认也会写回本机。 |
| 原子写与备份 | 临时文件、原子发布与 `.bak` 轮换；首次建库使用独占创建与不覆盖发布 |
| 恢复码 | 一行一个，仅随完整加密 `.lotp` 保存，不进入日志、搜索或跨应用导出 |
| 跨应用导出 | Aegis / Google 迁移 / otpauth 不包含恢复码，导出前会明确提示受影响条目 |
| 剪贴板 | 复制后默认 15 秒自动覆盖，可调整；读取失败时仍执行覆盖 |
| 网络边界 | 出码永不依赖网络；除可手动触发的校时外，不发起产品网络请求 |
| 遥测边界 | 无账号、无云同步、无统计、无崩溃上报、无找回后门 |

数据文件位置：

```text
%APPDATA%\dev.localotp.desktop\vault.lotp
```

设备模式还需要同目录的 `vault.device` 和相应 Windows 用户环境。能使用这个已登录 Windows 账户的人也能打开 LocalOTP。换电脑或重装系统前，请在备份中心导出完整加密快照，并妥善保存快照口令。

---

## 🚀 快速开始

### 环境要求

- Windows 10 / 11
- Node.js 24.x
- pnpm 11.x
- Rust stable（含 `rustfmt`、`clippy`）
- Microsoft Edge WebView2 Runtime

### 从源码运行

在 PowerShell 7 中执行：

```powershell
git clone https://github.com/EDboy-616/localotp.git
cd localotp
pnpm install
pnpm check:env
pnpm tauri dev
```

### 构建正式安装包

```powershell
pnpm verify
pnpm tauri build
```

产物包括 NSIS 安装包、中文 MSI 与免安装 exe。正式构建只使用 `pnpm tauri build`，不要用 `cargo build --release` 代替。

### 第一次使用

1. 打开 LocalOTP，点击首页的「添加账号」。
2. 填写名称、账号和密钥，有恢复码也可一起填。直接退出，下次会继续这份草稿。
3. 点击「加入保管库」。以后重新打开即可复制登录验证码。设置中可以重看新手引导、开启应用锁。

换电脑时，在新电脑点击「从备份恢复」。设备模式导出的完整快照需要导出时单独设置的备份口令。已开启应用锁的库，其常规快照使用导出时的主口令。空库恢复后采用本机默认保护方式，已有库恢复则保留本机设置和保护方式。

---

## 🧪 开发与验证

| 命令 | 覆盖内容 |
|---|---|
| `pnpm check:env` | Node、pnpm、Rust、Tauri CLI 与系统前置 |
| `pnpm check:secrets` | 泄密、不可移植路径与公开测试向量闸门 |
| `pnpm verify` | 环境 + 泄密扫描 + `tsc` + 前端测试 + Rust 全工作区测试 |
| `node scripts/selftest.mjs` | 独立第二套 TOTP 实现对拍 RFC 6238 / 4226 向量 |
| `pwsh -NoProfile -File tools\smoke.ps1` | 真窗口首启、出码、锁定、恢复码与设置回归 |
| `pwsh -NoProfile -File tools\io-check.ps1` | Aegis / Google 迁移 / 二维码识别与导出全链路 |
| `pwsh -NoProfile -File tools\tray-check.ps1` | 托盘、自启、热键与隐藏即锁 |
| `pwsh -NoProfile -File tools\ui-shots.ps1` | 宽窗、窄窗、详情、设置与几何断言 |
| `pwsh -NoProfile -File tools\release-check.ps1` | 正式产物、加密、二维码与清理验收 |

所有测试只使用 RFC 公开向量或明确注明的公开演示数据。真实凭据不进入代码、测试、日志、截图或提交信息。

---

## 🏗 架构

```text
src/core/                    纯 TypeScript 内核：TOTP、时钟、schema、导入导出
src/app.ts                   界面、状态与安全时序
src/platform.ts              Tauri / 浏览器平台适配
src/filepick.ts              原生文件选择与失焦锁闸门
src-tauri/crates/lotp-store  Rust 加密保管库：信封、scrypt、AES-GCM、原子写
src-tauri/crates/lotp-aegis  Aegis 格式兼容层
src-tauri/src/               桌面壳：IPC、托盘、自启、热键、校时
tools/                       真窗口验收脚手架，不进产品
scripts/                     泄密扫描、环境检查、独立对拍
```

结构约束：

- `src/core/*.ts` 不 import 任何平台 API，时钟与随机数从参数注入。
- Rust 侧不理解条目语义，只接收不透明 JSON payload；schema 权威定义在 `src/core/schema.ts`。
- 保管层有两套语义对应的契约测试：TypeScript 内存后端与 Rust 真文件后端。
- `scripts/selftest.mjs` 是独立第二套实现，不 import 生产代码。
- 格式变化必须向后兼容；不支持的版本明确报错，不静默读错。

---

## 📚 文档

| 文档 | 用途 |
|---|---|
| [HANDOFF.md](HANDOFF.md) | 当前状态、命令、踩坑表、验收记录与后续顺序 |
| [CHANGELOG.md](CHANGELOG.md) | 每个版本的能力、修复、验证与已知边界 |
| [AGENTS.md](AGENTS.md) | 仓库协作规则、不可破坏的结构约束与安全铁律 |
| [package.json](package.json) | 可用脚本与版本 |
| [src-tauri/tauri.conf.json](src-tauri/tauri.conf.json) | 窗口、CSP 与安装包配置 |
| [.github/workflows/ci.yml](.github/workflows/ci.yml) | 前端、Windows/macOS Rust 与移动内核 CI |

---

## ❓ 常见问题

### 忘记主口令怎么办？

主口令无法找回。可以用已知口令的完整备份在新设备上恢复到备份时的状态。备份文件和对应口令应分别保管。

### 条目里的恢复码能解锁主库吗？

不能。恢复码只是站点提供的备用登录码，不能解密 `vault.lotp`。

### 为什么浏览器预览里刷新后数据会消失？

浏览器模式只是内存演示，不提供加密持久化。真实保存请使用桌面版。

### 支持 HOTP 或 Steam 吗？

不支持。当前只支持标准 TOTP。

### 支持摄像头扫码吗？

不支持。二维码识别只读取本地 PNG/JPG 图片，可先截图或保存图片后导入。

### 会同步到其他设备吗？

不会。LocalOTP 不提供云同步；迁移请使用完整 `.lotp` 快照或跨应用导出，并注意恢复码不会被跨应用导出携带。

---

## 🗺 路线图

| 阶段 | 状态 |
|---|---|
| **0.5.0** | 已发布（仅 Windows x86_64）；原生 OS 人工验收项仍开放 |
| **0.5.1** | 计划中：断电持久化、口令策略与 CI 补强（备份恢复闭环已提前到 0.5.0 体验轮） |
| **移动端** | 未动工：先 Android MVP，再 iOS；只做出码器 |

云同步、忘记口令找回、遥测/统计/崩溃上报、非标算法不在路线图内。

---

## 🤝 贡献与安全

- 提交前运行 `pnpm verify`。
- 修改 `src/core/` 或 `lotp-store` 时，必须同时通过两套保管层契约测试和独立对拍。
- 每个提交说明“为什么”，不只写“update code”。
- 不要在 issue、截图、日志或提交信息中放真实凭据。
- 修改 `.ps1` 后先用 PowerShell 7 做语法体检。

---

## 📄 License

MIT © 2026 EDboy-616.

<div align="center">

**LocalOTP** · 验证码留在本机，数据也留在本机。

[⬆ 返回顶部](#localotp)

</div>
