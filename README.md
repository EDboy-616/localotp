# LocalOTP

Windows 上的离线两步验证码器。在网站开启双重验证后，把设置密钥添加到 LocalOTP，登录时点一下就能复制验证码。账号、密钥和恢复码加密保存在本机。

## 安装 Windows 版

Windows 本地候选版为 **0.7.0**，安装版和免安装版均适用于 Windows 10 / 11 x64。GitHub 上已发布的版本为 **0.5.0**，下载文件位于发布页的 **Assets**。[Windows 已发布版本](https://github.com/EDboy-616/localotp/releases/tag/v0.5.0)

| 文件 | 用途 |
| --- | --- |
| `LocalOTP_<版本>_x64-setup.exe` | 安装版。双击后按向导安装，以后从开始菜单打开 |
| `LocalOTP_<版本>_x64-portable.exe` | 免安装版。放到自己选的文件夹，双击即可运行 |

两种 EXE 都使用当前 Windows 用户的本地保管库，运行需要 Microsoft Edge WebView2 Runtime。两份文件均未做代码签名。可用 PowerShell 的 `Get-FileHash -Algorithm SHA256 <文件名>` 核对对应版本的文件。[构建记录与 SHA-256](CHANGELOG.md)

## 第一次使用

1. 在需要保护的网站开启双重验证，复制网站提供的设置密钥。
2. 在 LocalOTP 点「添加账号」，粘贴设置密钥或配置链接，再点「保存账号」。名称可稍后补填，带账号信息的链接会自动填入名称和出码参数。
3. 网站要求验证码时，点对应账号的验证码复制，粘贴到登录页面。账号按名称排列，可通过编辑将常用账号置顶。

0.7.0 首次保存或确认导入时，由当前 Windows 账户自动保护本机保管库。保存后即可取码，重新打开也是如此。需要额外口令时，可在设置中开启应用锁。原有口令库可在验证主口令后关闭应用锁。建库后，未确认的录入可作为加密草稿继续填写。

已有加密备份时，可从空库首页直接恢复。0.7.0 使用上面的首次保存流程；已发布的 0.5.0 和原 0.6.3 产物仍使用各自旧流程。

![Windows 首页，包含添加账号和从备份恢复两个入口](docs/assets/app.png)

## 导入与备份

- **已有验证码**可从添加账号表单进入导入，选取二维码图片、Aegis JSON 或包含 Google 验证器迁移链接的 TXT，也可直接粘贴迁移链接。应用识别格式，导入前可以预览并选择账号。
- **本机自动备份**随保管库更新，包含账号、设置密钥和恢复码。在「设置 → 备份与恢复」查看状态。主库无法读取时，可以在启动页检查副本并确认恢复。
- **换电脑或重装系统**前，在「备份与恢复」导出完整加密备份（`.lotp`），另行保存备份口令，再在新设备点「从备份恢复」。从 Windows 账户保护的库导出时需要设置备份口令。
- **迁移至其他验证码器**时，可从同一入口导出。跨应用格式不包含恢复码，明文导出文件和迁移二维码含有可以重新生成验证码的密钥。若一张二维码装不下全部账号，可在接收方支持时改用迁移链接或 Aegis 文件。

## 数据与安全

本机保管库位于 `%APPDATA%\dev.localotp.desktop\vault.lotp`，使用 scrypt 和 AES-256-GCM。设备保护模式还依赖同目录中的 `vault.device` 和对应的 Windows 用户。能进入该 Windows 账户的人也能打开免应用锁的保管库。应用锁和备份口令均无法找回。`vault.lotp.bak` 随写入轮换，用于断电等写入故障后的回滚。应用在建库时会将检测到的孤儿设备密钥隔离为 `vault.device.orphan-*.lotp`。

出码遵循 RFC 6238，支持 SHA-1、SHA-256、SHA-512。时区只影响本地时间的显示，同一时刻的验证码一致。应用默认在后台自动对表，断网时采用最近可用的校准或系统时间。可在设置中关闭自动对表。项目没有云同步或遥测。提交反馈时，请使用空库或公开测试数据。[安全反馈](SECURITY.md)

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
