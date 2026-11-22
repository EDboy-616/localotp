# 更新日志

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.1.0] — 2026-11-22

第一个可用版本：桌面端（Windows），本机单文件保管库，出厂为空。

### 新增

**算法内核（`src/core/`，纯 TypeScript，不 import 任何平台 API）**

- `base32.ts`：RFC 4648 编解码。故意区分两件事 —— `decodeBase32()` 是纯解码器（官方向量里有 1 字节的 `MY`，纯解码不该限长度），`decodeTotpSecret()` 才是 TOTP 密钥策略：少于 10 字节拒绝，10–19 字节受理但给出"可能被截断"警告；对 `0/1/8/9` 这些 Base32 字母表里根本不存在的字符给定向纠错提示（`0→O`、`1→I 或 L`、`8→B`）。
- `hotp.ts` / `totp.ts`：RFC 4226 动态截断 + RFC 6238 时间步。计数器走 8 字节大端 `BigInt`，因此 2038 年之后照常工作；早于 `epoch` 会**报错而不是出一个看似合理的码**。`truncate()` 被拆成接受 HMAC 结果的纯函数，好让官方向量里那条一手算例（`872921`）能直接钉住实现。
- `otpauth.ts`：`otpauth://` 解析与生成，外加一个"把任何东西粘进来"的智能识别入口（纯密钥 / 链接 / `账号----密钥`）。`issuer` 查询参数与路径前缀不一致时以参数为准，并在界面上说明为什么。明确拒绝 `hotp://` 与 `steam://`（本版不支持），以及 `period<=0`、`digits` 越界、Base32 里混入空白换行的多行输入。
- `clock.ts`：`trustedNow() = Date.now() + offsetMs + driftPpm × (now − measuredAt)`，含漂移估算限幅（±200 ppm）、陈旧判定（24 小时）、三档状态文案、`−1s/+1s` 手动微调。
- `schema.ts`：条目模型与校验（逐条点名报错，不说"数据有问题"）、排序、分词搜索。
- `vault.ts` / `clipboard.ts`：保管库后端接口（Rust 与内存两套实现共用同一份契约测试）、剪贴板写入与延时覆盖。

**桌面壳与保管层（`src-tauri/`）**

- `crates/lotp-store`：`.lotp` 信封 v1（`MAGIC|version|hlen|header|blen|密文‖tag`）、scrypt N=2^17 密钥派生、AES-256-GCM、原子写 + `.bak` 轮换、连续失败罚站。KDF 参数在 AAD 里，改一个字节就解不开。
- `src/clock.rs`：手写 48 字节 SNTP(RFC 4330) 客户端 —— 全程序唯一的外联代码。校验 LI/version/mode/stratum/KoD/T3≥T2/时间戳合理区间；DNS 解析带截止时间。
- IPC 12 个命令，全部同步（因此可以安全地 `sleep` 限速）。Rust 侧完全不理解条目语义，payload 是一段 JSON 字符串。

**界面（`src/app.ts`，零运行时框架）**

- 首启 = 设置主口令 → 空列表，并明说"这是全新且空的保管库"。
- 解锁屏 / 列表 / 录入与编辑表单（实时预览出码）/ 设置 / 改主口令 / 立即上锁。
- 时钟状态条：偏差多少、多久以前校的、断网时用旧偏移继续出码；warn 以上给 `−1s/+1s` 微调按钮。
- 自动上锁三条路：空闲（默认 60 秒）、窗口失焦、切到后台。快捷键 `/`、`Esc`、`Ctrl+L`。
- 深色/浅色/跟随系统；窗口拉宽后内容居中不成一条横幅。

**验证**

- `pnpm test`：133 条，含 RFC 6238 附录 B 表 1 全 18 组、RFC 4226 附录 D 全 10 条、2038 年之后、非 ASCII issuer、Base32 混淆纠错、时钟陈旧判定、保管库契约。
- `pnpm test:rust`：35 条（信封 8 + KDF/store 单测 4 + 保管层契约 19 + SNTP 定点换算等 4）。
- `scripts/selftest.mjs`：**第二套完全独立的实现**（Node `crypto` + 自带 Base32 + CLI），对撞 28 组向量与 500 组随机输入；顺带打印现场对码表，可与手机 Aegis 比一眼。
- `tools/smoke.ps1`：真窗口的端到端冒烟，34 项断言，含"对表失败后仍在出码"和"落盘文件里搜不到种子/issuer/主口令明文"。

### 修复（开发过程中真实踩到并修掉的，列在这里是为了别再犯）

- `store.rs::init()` 原先用盐 A 派生密钥、却把另一个随机盐 B 写进文件头 ⇒ 建库当场能读，重开永远 `bad-key`。契约测试抓到的。
- `src/app.ts` 曾把界面挂在一个自造的 `div` 上而不是 `index.html` 的 `#app` ⇒ "正在初始化…"占位永远留在顶上，且 `flex` 链断掉导致列表高度塌陷。
- `.ring::after` 是 `position:absolute` 但父级没 `position:relative` ⇒ 倒计时环的内圆跑到验证码旁边画成一块浅色矩形。
- `.entry .fill` 原是一整块半透明覆盖层 ⇒ 看起来像验证码被选中；改成底部 2px 进度条。
- `hotp.ts` 的 `normalizeAlgo` 里 `case 'HmacSHA1'` 永远匹配不上（输入已 `toUpperCase()`）。
- `scripts/selftest.mjs` 的 CLI 入口守卫在 Windows 上静默失效（手拼 `file://D:/…` 与真实 `import.meta.url` 永不相等）⇒ 改用 `pathToFileURL`。
- SNTP 的 DNS 解析不吃超时 ⇒ 换成带截止时间的解析线程。

### 已知限制

见 `README.md` §3「挡不住」与 §10「已知缺口」。最重要两条：**没有导入导出与备份通道**（v1.1 第一优先），**主口令忘记即数据不可恢复**。
