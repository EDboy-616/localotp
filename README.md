# LocalOTP

Windows 上的离线两步验证码器。在网站开启双重验证后，把设置密钥添加到 LocalOTP，登录时点一下就能复制验证码。账号、密钥和恢复码加密保存在本机。

## 安装 Windows 版

Windows 本地候选版为 **0.6.3**，安装版和免安装版均适用于 Windows 10 / 11 x64。GitHub 上已发布的版本为 **0.5.0**，下载文件位于发布页的 **Assets**。[Windows 已发布版本](https://github.com/EDboy-616/localotp/releases/tag/v0.5.0)

| 文件 | 用途 |
| --- | --- |
| `LocalOTP_<版本>_x64-setup.exe` | 安装版。双击后按向导安装，以后从开始菜单打开 |
| `LocalOTP_<版本>_x64-portable.exe` | 免安装版。放到自己选的文件夹，双击即可运行 |

两种 EXE 都使用当前 Windows 用户的本地保管库，运行需要 Microsoft Edge WebView2 Runtime。两份文件均未做代码签名。可用 PowerShell 的 `Get-FileHash -Algorithm SHA256 <文件名>` 核对对应版本的文件。[构建记录与 SHA-256](CHANGELOG.md)

## 第一次使用

1. 在需要保护的网站开启双重验证，复制网站提供的设置密钥。
2. 在 LocalOTP 点「添加账号」，填写名称、粘贴密钥，再点「加入保管库」。
3. 网站要求验证码时，点对应账号的验证码复制，粘贴到登录页面。

0.6.3 在建立保管库后会自动保存未填完的加密草稿，下次打开可继续填写。已有口令库沿用原口令。已发布的 0.5.0 会在首次保存时要求设置主口令。

本机还没有保管库时，首次保存账号、保存设置或确认导入会先用主口令建库。选择免口令时，等加密快照准备好，再点击「选择位置并保存备份」。确认文件保存成功后，保管库才改由当前 Windows 账户保护。取消保存或保留主口令模式时，已经保存的内容仍可用主口令打开。手上已有加密快照，可以从空库首页直接恢复。

![Windows 首页，包含添加账号和从备份恢复两个入口](docs/assets/app.png)

## 导入与备份

- **已有验证码**可在「设置 → 备份与迁移」导入本地二维码图片、Aegis JSON 或 Google 验证器迁移链接。导入前可以预览并选择账号。
- **换电脑或重装系统**时，先导出完整加密快照（`.lotp`），另行保存快照口令，再在新设备点「从备份恢复」。完整快照包含恢复码。从设备保护库导出快照时需要设置备份口令。
- **迁移至其他验证码器**时，可从同一入口导出。跨应用格式不包含恢复码，明文导出文件和迁移二维码含有可以重新生成验证码的密钥。若一张二维码装不下全部账号，可在接收方支持时改用迁移链接或 Aegis 文件。

## 数据与安全

本机保管库位于 `%APPDATA%\dev.localotp.desktop\vault.lotp`，使用 scrypt 和 AES-256-GCM。设备保护模式还依赖同目录中的 `vault.device` 和对应的 Windows 用户。能进入该 Windows 账户的人也能打开免应用锁的保管库。应用锁和备份口令均无法找回。`vault.lotp.bak` 随写入轮换，用于断电等写入故障后的回滚。应用在建库时会将检测到的孤儿设备密钥隔离为 `vault.device.orphan-*.lotp`。

出码遵循 RFC 6238，支持 SHA-1、SHA-256、SHA-512，断网可用。SNTP 校时默认开启，仅向时间服务器查询时间，可在设置中关闭。项目没有云同步或遥测。提交反馈时，请使用空库或公开测试数据。[安全反馈](SECURITY.md)

### Windows 账户保护失效时

关闭应用锁时，LocalOTP 将当时的口令库另存为 `vault.escape.lotp`。它只包含关闭锁那一刻的数据。锁屏提示有这份副本时，应用已检查文件头和长度，能否解开仍取决于文件完整性和当时的主口令。

1. 完全退出 LocalOTP。如果程序还在系统托盘，选择「退出」。
2. 将 `%APPDATA%\dev.localotp.desktop` 整个目录移到安全位置，保留当前保管库、设备密钥和副本。
3. 重新创建原目录，将保留下来的 `vault.escape.lotp` **复制为** 原目录中的 `vault.lotp`。重新打开程序，输入关闭应用锁时使用的主口令。

手上有自行导出的加密 `.lotp` 快照时，也可以完全退出程序并把原数据目录移到安全位置，重新打开后从空库首页选择「从备份恢复」，输入该快照的口令。

## 从源码运行

Windows 构建环境需要 Node.js 24、pnpm 11、Rust stable、Visual Studio C++ 构建工具、Windows SDK 和 WebView2。请在仓库根目录用 PowerShell 7 执行。

```powershell
pnpm install --frozen-lockfile
pnpm tauri dev
```

要验证并生成安装包，请先关闭开发窗口，再执行以下命令。

```powershell
pnpm verify
node scripts/selftest.mjs
pnpm tauri build
```

默认输出目录为 `src-tauri/target/release/`。免安装程序的原始文件名为 `localotp.exe`，分发时加上版本和架构。安装版 EXE 位于该目录下的 `bundle/nsis/`。

由 EDboy-616 维护，采用 MIT 许可证。[许可证](LICENSE) · [更新日志](CHANGELOG.md) · [开发与验收](HANDOFF.md) · [贡献须知](AGENTS.md)
