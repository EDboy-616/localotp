# LocalOTP

> 离线、本地、加密的 TOTP 验证码器。

![LocalOTP 主界面](docs/assets/app.png)

LocalOTP 把网页登录用的两步验证码集中放在本机。断网也能出码，数据加密保存在本机；第一次保存时设置主口令，之后重启软件，解锁即可继续使用。

**当前版本：0.5.0（尚未发布安装包）**

## 功能

- **大码双栏**：验证码一眼可见，点击即复制。
- **本地加密保管**：种子、恢复码和设置保存在本机加密库中。
- **首次保存即加密**：添加、编辑或导入后设置主口令，候选内容直接加密落盘。
- **恢复码保管**：每个条目可记录一行一个的恢复码，随主库加密保存。
- **离线出码**：不依赖网络；校时失败时使用本机时钟或上次偏移。
- **导入与备份**：支持 Aegis、Google Authenticator 迁移链接和本地二维码图片。
- **托盘与热键**：可隐藏到托盘、开机自启、全局热键唤出。
- **跨平台内核**：Rust 保管层与 TypeScript 核心可复用到 macOS、Android 和 iOS。

## 开始使用

### Windows

0.5.0 正式安装包尚未发布。当前可从源码运行：

```powershell
git clone git@github.com:EDboy-616/localotp.git
cd localotp
pnpm install
pnpm check:env
pnpm tauri dev
```

### 第一次使用

1. 打开 LocalOTP，点击右上角 `+`。
2. 填写名称、账号和密钥；有恢复码时一起填入。
3. 第一次保存时，设置主口令并确认。
4. 保存成功后，条目已加密写入本机。
5. 下次启动时，输入主口令解锁即可看到之前的条目。

> 主口令无法找回。请使用足够强且只用于 LocalOTP 的口令。

## 数据与安全

- 数据只保存在本机，不上传、不同步、不遥测。
- 加密使用 **AES-256-GCM**，主口令通过 **scrypt** 派生密钥。
- 解锁后明文仅存在于当前会话内存中；锁定或退出后会清理前端可达引用。
- 恢复码与种子一起加密保存，但**不会**进入 Aegis、Google 迁移链接或 otpauth 导出。
- 需要连恢复码一起迁移时，请备份完整的加密 `.lotp` 文件。
- 复制验证码后默认 15 秒自动覆盖剪贴板，可在设置中调整。

数据文件位置：

```text
%APPDATA%\dev.localotp.desktop\vault.lotp
```

## 导入与备份

入口在 **设置 → 备份与迁移**。

- **导入**：Aegis JSON、Google 迁移链接、二维码图片。
- **导出**：Aegis 加密 JSON、Google 迁移链接、Aegis 明文 JSON。
- **无损备份**：完整 `.lotp` 加密快照，包含恢复码。
- **跨应用导出**：不包含恢复码，导出前会提示受影响条目。

备份属于进阶功能，因此不占用主界面。

## 常见问题

### 忘记主口令怎么办？

无法恢复。LocalOTP 没有后门、找回邮件或主口令恢复码。

### 条目里的恢复码能解锁主库吗？

不能。恢复码只是站点提供的备用登录码，不能解密 `vault.lotp`。

### 为什么浏览器预览里刷新后数据会消失？

浏览器模式只是内存演示，不提供加密持久化。真实保存请使用桌面版。

### 支持 HOTP 或 Steam 吗？

不支持。当前只支持标准 TOTP。

### 支持摄像头扫码吗？

不支持。二维码识别只读取本地 PNG/JPG 图片，可先截图或保存图片后导入。

### 会同步到其他设备吗？

不会。LocalOTP 不提供云同步；迁移请使用备份与恢复。

## 开发

技术栈：**Rust + TypeScript + Tauri 2**。

```powershell
pnpm check:env
pnpm verify
pnpm test
pnpm test:rust
pnpm tauri build
```

- 前端核心：`src/core/`
- 界面层：`src/app.ts`、`src/styles.css`
- Rust 保管层：`src-tauri/crates/lotp-store/`
- 详细架构与验收记录：[HANDOFF.md](HANDOFF.md)
- 版本记录：[CHANGELOG.md](CHANGELOG.md)

## 路线图

- Windows：当前主要开发平台
- macOS：复用现有 Rust 与 TypeScript 核心
- Android / iOS：优先实现离线出码器，不做密码管理器

## 许可证

MIT
