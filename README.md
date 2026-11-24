# LocalOTP

本机自用的 TOTP 验证码器（RFC 6238 / 4226）。桌面端，Tauri 2 + 纯 TypeScript 界面。

- **数据只在这台电脑的一个文件里**：`%APPDATA%\dev.localotp.desktop\vault.lotp`
- **进出有通道（设置 → 备份与迁移）**：能导入 Aegis 备份文件（明文 / 加密）、Google Authenticator 迁移链接与本地二维码图片，能导出 Aegis 加密 JSON（口令自设）、迁移链接与 Aegis 明文 JSON（双勾选门控）——格式清单与边界见 §2.1。
- **无库首启直接进空列表，桌面端首次实际保存才设主口令**：打开是零预置空列表，不先弹口令；添加、编辑或导入确认时先构造候选负载，再打开极简主口令对话框。取消回原草稿且不建库，失败不转内存，确认后候选条目直接加密落盘并保持解锁。已有库启动则先显示解锁屏，主口令错误不会进入列表。浏览器模式只是明确标注的内存演示，不冒充持久化。
- **出码不联网**：整个程序只有一段代码会外发数据 —— SNTP 对表（可在设置里关掉），它只发一个 48 字节的时间查询包，读不到保管库。

一句话版本：**断网能用、关掉云也还在、口令忘了就真没了。**

当前版本：**0.5.0（未发布；含首次保存加密、恢复码保管与建库并发收口）**。2026-11-25 文档收口复跑 `pnpm verify`（22 文件 / 396 条、Rust 67 条通过且 1 条 ignored、泄密扫描 162 文件）与 `node scripts/selftest.mjs`（28/28）均通过；实现轮已有四套真窗口脚本与正式构建通过记录，本轮未重跑。§6 所列体积仍属于 0.4.0 历史产物，0.5.0 最终体积与哈希须在发布轮复跑后回填。

- **0.5.0 界面改为方向 C「大码双栏」**：纸白、深墨、深青的无卡片双栏列表，宽窗码字 43px、窄窗单列 39px；点大码直接复制，更多菜单进入独立详情模态，主界面删除计数/离线小字与页脚备份，只留遮罩/设置；备份与迁移收进设置。条目页与备份中心是普通 region，不再使用顶栏 tab；本轮新增恢复码字段与首次建库并发收口，算法、加密、锁定与 `VAULT_VERSION=1` 不变，键盘路径见 §7。
- **源码在 GitHub 私有仓库**：`EDboy-616/localotp`（默认分支 `main`）。克隆方式见 §6。每次推送 CI 自动跑（Ubuntu 跑前端测试与泄密扫描，Windows 跑 Rust 测试），本地 `pnpm verify` 仍是提交前的硬闸门。
- **0.4.0 之后还有一轮纯重构优化**（不改行为、不改算法、不改数据格式），已并入 `main` 并推送，并随 0.5.0 基线保留；改了什么见 §11 与 CHANGELOG [0.5.0]。

---

## 1. 为什么自己写一个

参考过 totp.app 与 2fa.agentd.cn 这类网页工具。它们都能算对码，但作为长期凭据存放地有三个问题：

| | 网页工具 | 手机验证器 App | LocalOTP |
| --- | --- | --- | --- |
| 数据放在哪 | 浏览器 localStorage，**明文** | 厂商云或本机加密导出 | 本机 AES-256-GCM 单文件 |
| 时钟不准时 | 提示「请把设备时间设准」 | 静默出错或需手动同步 | 自己测偏移并持久化，断网也能用上次偏移，且**在界面上写清楚偏差多少** |
| 逐条参数 | 多数只支持 6 位/30 秒 | 支持 | 支持 6–8 位、30/60 秒、SHA1/256/512 逐条独立 |

真正逼我动手的是最后一条：有些站点的种子被截断成 10–19 字节（80–152 位），标准做法是照用，但很多实现会直接拒。这类边界行为只有自己能定。

## 2. v1 有意**没有**的东西

这些不是"待补"，是明确的取舍。写在这里，免得你以为是坏了。

- **没有云同步，没有自动备份。** 跨 App 的进出走设置 →「备份与迁移」（下一节）；本机备份仍然是那一句话：把 `vault.lotp` 拷走，它已经是加密的，而且只有这份完整快照包含条目恢复码。
- **不认摄像头实拍。** 二维码识别只吃本地图片文件（PNG / JPG：截图、相册导出、别的设备发来的图），没有取景框、不支持 WebP。需要扫别的屏幕或纸面时，先拍一张照片存下来再导进来。
- **不做 HOTP / Steam 令牌。** 界面里只有 TOTP。
- **不做多设备同时用。** 同一个种子在两台机器上会算出同样的码，这没问题；但两边各自增删条目不会互相同步。
- **不做自动更新、不做代码签名。** 见 §6 关于 SmartScreen 的说明。
- **安装包分两条路，别混着用。** NSIS 版（`LocalOTP_*_x64-setup.exe`）装给**当前用户**（`%LOCALAPPDATA%\LocalOTP`，写 HKCU），是默认推荐；机器已有兼容 WebView2 时不需要管理员，缺运行库的提权边界见 §6。MSI 版（`LocalOTP_*_x64_zh-CN.msi`）装给**所有用户**（`C:\Program Files\LocalOTP`，通常需要管理员）。两者是两条独立的安装记录，同时装会得到两份程序、两个卸载项；要换包先卸旧的（NSIS 安装时会检测到已有的 MSI 并提示先卸载，反过来 MSI 不认 NSIS 的 HKCU 记录）。卸载**不动用户数据**：`%APPDATA%\dev.localotp.desktop\` 里的 `vault.lotp`、`vault.lotp.bak`、`clock.json` 原样保留，想清干净就手动删那个目录——唯一的例外见 §6 末尾那个卸载勾选框。

### 2.1 设置 → 备份与迁移：导入与导出

当前列表只有置顶、最近使用、发行方、创建时间四种排序，**没有群组/分组能力，也不迁移它**；大码双栏只是展示方式，不是新的数据模型。

**导入**（设置 → 备份与迁移 → 导入…）：三个来源走同一张逐条预览清单 —— 每条单独勾选、疑似重复默认不勾、不认识的条目逐条点名拒绝并给理由，确认后才真正并入。命中「通常随 2FA 发放恢复码（备份码）」站点启发式清单（GitHub / GitLab / Google / Microsoft 等常量子串表，判定在本机跑、不联网）的行会附一句非阻塞提醒；**并入即视为已送达**（条目级标记），此后不再重复轰炸。清单是常量不是站点数据库，误报漏报改一行即修。

- **Aegis 备份文件（.json）**：明文直读；加密文件输**导出方设的备份口令**解锁（scrypt + 双层 AES-256-GCM，按 Aegis 官方格式；这条口令属于那份文件，不是本应用的主口令）。比 Aegis 官方导入更严：HOTP / steam / motp / yandex、MD5（官方会静默改判成 SHA1）、缺 type/name/issuer、totp 缺 period/algo/digits 一律点名拒收；收 SHA1/SHA256/SHA512、6–8 位。
- **Google Authenticator 迁移内容**（`otpauth-migration://offline?data=…`）：完整链接或裸 `data=` Base64 都行，可多行粘贴（多行 = 多个批次）或选 .txt。
- **二维码图片（.png / .jpg）**：从截图或相册导出的图片里识别 `otpauth://` 与 GA 迁移链接，可一次多选。解码在本机 WebAssembly 里跑（zxing-wasm，wasm 资源随应用打包、同源加载），**全程不出网**；识别结果走与其它来源同一张预览清单，链接原文不回显。图里没有二维码、图片读不出来、链接不被识别都会逐条明说，不静默。

边界：图标、群组/分组、Aegis 的 uuid 与置顶标记不迁移（界面上点名）；桌面端首次实际导入确认时会先设置主口令，所选条目一并加密保存，取消则不建库。浏览器模式导入只是内存演示，关闭页面即失。恢复码也不属于跨 App 迁移内容：Aegis、Google 迁移与 otpauth 链接都会排除 `recoveryCodes`，要连恢复码一起搬只能备份完整加密 `.lotp`。识别的输入格式只有 PNG / JPG（内置解码器不支持 WebP）；倾斜、反光、低对比度的实拍图识别率未做量化，解不出来时换截图或放大裁剪再试。

**导出**（设置 → 备份与迁移；加密 JSON 是主行动，迁移链接与明文 JSON 收在「更多导出格式」）：

- **Aegis 加密 JSON**：整库导出成 Aegis 官方格式，口令自设（≥8 位、输两遍）。这条口令只保护这份文件，与本应用主口令无关 —— 忘了它，这份备份就解不开（没有找回）。可被 Aegis 直接导入（仅桌面版）。
- **Google 迁移链接**：生成 `otpauth-migration://` 链接与 .txt，可显示二维码供 GA 手机端扫码导入。**内容是未加密的种子本体**：默认遮蔽显示，复制/保存前必须勾选知悉；二维码默认不渲染，先勾知悉项再点「显示二维码」，遮住时图源即从界面撤除。二维码固定白底墨模块，注意周围环境再扫。容量边界：一次渲染**整批**迁移链接，条目多时会超出 QR v40 @ 纠错 M 的容量（约 2.3 KB，约 10 条量级），此时显式报错不截断 —— 大库请分批导出，或直接用 .txt。
- **Aegis 明文 JSON**：唯一的明文出口，「我明确需要明文文件」+「知晓其中是未加密种子」双勾选才放行。别放同步盘，用完即删。

三条通道都会先检查「目标格式表达不了的参数」：epoch≠0（两个格式都没有 T0 字段）、位数=7 与 30 秒以外的周期（迁移格式表达不了）会进「未包含」点名清单，必须显式勾选「我已知悉以下 N 条未包含」才能保存；位数=7 与 60 秒周期对 Aegis 格式可表达、正常写出。恢复码只随完整加密 `.lotp` 快照保留，Aegis、Google 迁移与 otpauth 链接一律排除；导出前会提示受影响条目数。空库导出、浏览器模式的加密导出会显式报错，不假装成功。

### 2.2 托盘、开机自启与全局热键

设置面板新增「托盘与自启」区（只在桌面壳渲染；浏览器模式没有壳，没有这一区）。四件事的出厂值全部保守，唯一默认可见的变化是多一个托盘图标：

- **系统托盘图标（默认开）**：只多一个图标，不改任何窗口行为。左键单击唤出主窗口；右键菜单三件事：显示主窗口 / 立即上锁 / 退出。「立即上锁」与 `Ctrl+L` 同一条路径——未设防会话与锁定屏下是空操作。
- **关闭按钮隐藏到托盘（默认关）**：出厂时点 X 就是退出；开了之后点 X 变成藏进托盘。藏起来同样触发失焦锁定——唤出时落在解锁屏（锁定语义一行没改）。关掉托盘图标时，这一项被强制关闭（没有图标时把窗口藏起来，等于窗口凭空消失）。
- **开机自启（默认关）**：写入**当前用户**的开机启动项（注册表 `HKCU\...\Run`，值名 `LocalOTP`，值是 exe 路径），不需要管理员，随时取消勾选即删。注意：在哪个 exe 上勾的，注册表里记的就是哪个 exe 的路径——debug 实例上勾的，重启拉起的是 debug 版。
- **全局热键（默认关）**：系统级注册（默认 `Ctrl+Alt+O`，可改），窗口藏进托盘时也能按出主窗口。组合串写错或被别的程序占用时，保存会当场报错并保持原状态，**不会假装注册成功**。

自启与热键这两项在**锁定态启动**时要等解锁后才生效（库里的设置加密着，解锁前读不到）——托盘先按出厂默认出现，这是如实降级，不是静默。

## 3. 安全模型（包括它挡不住什么）

**挡得住：**

- 库文件用 AES-256-GCM 加密。密钥由主口令经 **scrypt（N=2^17, r=8, p=1，约 128 MiB 内存）** 派生：**单次派生约 0.2–0.5 秒**（本机用 node 的 `crypto.scryptSync` 跑同参数实测 243–266 ms）。界面上从点「加密保存 / 解锁」到进列表约 1–1.5 秒 —— 那个数是整段往返（含脚本侧 500 ms 轮询与渲染），不要拿它当派生成本。
- 文件头里的 KDF 参数、iv、时间戳都在 GCM 的 AAD 里：**改掉任何一个字节都解不开**，所以"把 N 改小骗程序用弱参数解密"这条路是死的（`envelope.rs` 有对应的攻击断言测试）。
- 口令错误与文件被篡改返回同一个错误（`bad-key`），不给部分结果，不区分"口令错"和"文件坏"。
- 连续错 3 次之后，每次尝试先罚站 `min(500ms × 次数, 5s)` 再真的去做 scrypt 派生。
- 写文件是原子的：普通更新走临时文件 → `sync_all` → 旧库转成 `vault.lotp.bak` → `rename`；首次建库使用独占临时文件与同文件系统硬链接不覆盖发布，目标已存在就失败关闭。崩溃不会把库劈成半个，也不会覆盖已有库。

**挡不住（诚实清单）：**

- **主口令忘了就是没了。** 没有找回邮件、没有主口令恢复码、没有后门。条目里的站点恢复码只随主库加密保存，不能用来解开 `vault.lotp`，也不会进入跨应用导出；`vault.lotp.bak` 用的也是同一个主口令。旧版应用降级读写新库时还会丢弃 `recoveryCodes`，所以升级前应留一份完整加密 `.lotp` 快照。
- **这 5 秒罚站挡不住离线爆破。** 真正的门槛是 scrypt：攻击者拿到文件后，每台机器只能约每秒一次派生，128 MiB/次。你的口令强度才是主要防线 —— 主口令请当成"唯一口令"来选，别和其它地方复用。
- **解锁期间明文在内存里，而且在 WebView 那一侧。** Rust 侧的密钥用 `Zeroizing` 归零了，但 JS 里的条目对象无法可靠清零（GC 不承诺）。上锁只是把密钥和明文从可达引用里断开，不是把内存洗干净。这也是"失焦立即上锁"默认开着的原因。
- **剪贴板是公共区域。** 复制验证码后我会在设定时间（默认 15 秒）后覆盖掉，但：别的程序可能在此期间读走；Windows 的剪贴板历史（Win+V）或第三方同步工具可能已经存了一份。**建议关掉系统剪贴板历史**，或者干脆看一眼不复制。
- **恶意程序能读到这个用户的内存。** 这台机器被控了，任何本机保管库都救不了你。
- **不做前向保密**：改主口令会整体重新加密，但只保留一份 `.bak`。
- **导出物归你自己管。** 明文 JSON 与迁移链接里就是种子本体；Aegis 加密 JSON 的口令也是你设的 —— 拷到哪、存多久、删没删、口令记没记，程序都帮不了你。

## 4. 时基（这是本程序唯一"复杂"的部分）

TOTP 是双方各自算同一个数：`T = floor((Unix 秒 − T0) / 30)`。本机钟差超过一格（30 秒）就必然错，而 Windows 默认时间同步在睡眠唤醒后可能几十分钟不补 —— 用户看到的却是"我是不是把密钥抄错了"。

所以时基不是一个"同步按钮"，而是一个子系统：

- `trustedNow() = Date.now() + offsetMs + driftPpm × (now − measuredAt)`
- **偏移来源优先级**：SNTP（Rust 侧 UDP/123，毫秒级）→ 缓存偏移（断网时用）→ 手动 `−1s / +1s` 微调。
- 状态条永远说实话：偏差多少秒、多久以前校的、现在算正常还是只信到±多少。断网时显示"使用 N 小时前的偏移"，**不报错、继续出码**。
- 睡眠唤醒会重校：发现两次 tick 之间跳了 120 秒以上，就当作睡过一觉。
- `clock.json` 里只有偏移量，不含任何密钥，所以它可以明文躺着，也支持冷启动立刻出码（不必先联网）。
- DNS 解析带截止时间：填一个解析不出来的域名，对表会在预算内失败，不会把界面挂在那里。

## 5. 文件格式 `.lotp` v1

整数一律小端。

| 偏移 | 长度 | 内容 |
| --- | --- | --- |
| 0 | 5 | 魔数 `LOTP1` |
| 5 | 4 | 版本号（当前 1；**高于本机支持的版本直接拒绝**，不硬解） |
| 9 | 4 | 文件头长度 `hlen` |
| 13 | `hlen` | 文件头 JSON：`{format, kdf{name,log_n,r,p,key_len}, salt(b64,16B), iv(b64,12B), created, updated}` |
| 13+hlen | 8 | `blen` |
| 21+hlen | `blen` | 密文，认证标签附在尾部（16 字节，aead crate 通行格式） |

- **AAD = `MAGIC‖version‖hlen‖header`**。
- 密文解开后是 `{format:"localotp", version:1, entries:[…], settings:{…}}` 的 UTF-8 JSON。条目语义只在前端 `src/core/schema.ts` 定义一处，Rust 侧把它当不透明字节。
- 每条条目长这样：`{id, issuer, name, secret(Base32 原文), algo, digits, period, pinned?, createdAt, lastUsedAt?, recoveryHintAckedAt?, recoveryCodes?, top?}`。`recoveryHintAckedAt` 是恢复码提醒的已送达标记；`recoveryCodes` 是一行一个的不透明字符串，旧库字段缺席即保持缺席，`VAULT_VERSION` 保持 1。**旧版应用降级写回时会丢弃恢复码，且跨应用导出不含恢复码；只有完整加密 `.lotp` 快照能保留它。**
- 空库 501 字节；一条条目 813 字节。

## 6. 自己构建

前置：Rust stable（≥ 1.85，含 `rustfmt` / `clippy`）、Node **24.19.0**、pnpm **11.22.0**、WebView2 运行时（Win11 自带）。版本由 `.node-version` / `.nvmrc` / `rust-toolchain.toml` / `package.json` 固定；装好后先跑 `pnpm check:env`，它会检查当前平台 target、Tauri CLI 和平台前置。

跨平台边界保持简单：**Rust 管安全内核与保管层，TypeScript 管共享纯逻辑与 UI，Tauri 2 管桌面/移动壳**。Windows 使用 `x86_64-pc-windows-msvc`，macOS 使用 `aarch64-apple-darwin` / `x86_64-apple-darwin`；Android 与 iOS 复用 `lotp-store` / `lotp-aegis`，目标分别为 `*-linux-android` 与 `*-apple-ios*`。iOS 构建只能在 macOS + Xcode 完成，CI 已对这些 Rust 内核目标做 `cargo check`。

**从 GitHub 拿源码**（仓库是私有的，克隆需要你自己的凭据 —— HTTPS + PAT 或 SSH key，二选一）：

```powershell
# HTTPS + 个人访问令牌（PAT 至少要 repo 权限）
git clone https://github.com/EDboy-616/localotp.git
cd localotp

# 或 SSH
git clone git@github.com:EDboy-616/localotp.git
cd localotp
```

克隆下来的是 `main`（默认分支，已发布版本与本文档所述一致）。

```powershell
pnpm install
pnpm check:env     # 工具链、当前平台 target、Tauri CLI 与系统前置
pnpm verify        # 环境 + 泄密扫描 + 前端构建/测试 + Rust 全工作区测试
pnpm test          # 只跑前端测试
pnpm test:rust     # 只跑 Rust 测试
pnpm tauri dev     # 开发
pnpm tauri build   # 出安装包与免安装 exe
```

产物在 `src-tauri\target\release\`。以下为 **0.4.0 历史正式构建实测**；0.5.0 实现轮已有构建记录，但最终发布前仍须在最终提交上复跑并回填体积与 SHA-256：

- `localotp.exe` —— 免安装（opt-level=s + lto=true + strip），3,909,120 字节（约 3.73 MiB）
- `bundle\nsis\LocalOTP_0.4.0_x64-setup.exe` —— NSIS，`currentUser` 安装（装到 `%LOCALAPPDATA%\LocalOTP`，注册表写 HKCU），已装兼容 WebView2 时不需要管理员；2,074,158 字节（约 1.98 MiB）
- `bundle\msi\LocalOTP_0.4.0_x64_zh-CN.msi` —— 中文 MSI，装到 `C:\Program Files\LocalOTP`，**所有用户、通常需要管理员**；固定 UpgradeCode 并禁止降级；与 NSIS 包是两条独立安装记录，别混装（见 §2）；2,805,760 字节（约 2.68 MiB）

0.4.0 起 NSIS 使用统一图标、页眉与侧栏品牌位图，提供简体中文与英文；MSI 使用中文语言包与品牌横幅/对话框。两种安装包均未配置代码签名，SmartScreen 边界见下文。

正式构建自检：`pwsh -NoProfile -File tools\release-check.ps1`（验的是只有 release 才有的东西：界面确实来自二进制内嵌资源、文件头里的 KDF 确实是满档 `log_n:17`、正式产物出的码仍然与独立实现一致、**正式 CSP 下二维码识别可用**，跑完会把测试库清掉）。

**第一次打开可能看到 SmartScreen 蓝屏**（"Windows 保护了你的电脑" → 更多信息 → 仍要运行），因为本版不配置代码签名（没有代码签名证书：一年几百到几千块，且需要企业身份）。这不是中毒的证据，但也不等于文件安全已被独立验证。免安装的 `localotp.exe` 只是不经过安装器，它同样没有签名——从网上下载后首次运行一样可能被 SmartScreen 或浏览器拦一道，别把它当成"绕过 SmartScreen"的办法。

WebView2 的提权边界分两种情况，别混为一谈：机器上已有兼容的 WebView2 运行时（Win11 自带）时，NSIS 包以当前用户身份安装（`RequestExecutionLevel user`，注册表只写 HKCU），安装/启动/卸载全程不需要管理员；**Win10 上没有 WebView2 时**，安装器会先联网下载运行库再静默安装，这一步是系统级安装，可能触发 UAC，断网或下载失败则安装中止。免安装 exe 不打包运行库，一样依赖系统里已装的 WebView2。

最后一个卸载提醒：NSIS 卸载确认页有一个「删除应用程序数据」勾选框，**默认不勾**。不勾时卸载只删程序本身，`%APPDATA%\dev.localotp.desktop\` 里的 `vault.lotp`、`vault.lotp.bak`、`clock.json` 原样保留；**一旦勾上，这三种文件连同整个目录一起被删，没有二次确认**——对存 2FA 种子的应用来说等于一键清库，别勾。想清数据就按 §2 说的手动删目录，删之前先导出一份备份。

### 两个会咬人的坑（都真实踩过）

1. **别用 `cargo build --release` 的产物直接跑。** Tauri 的内嵌前端资源在 `custom-protocol` feature 后面，只有 `pnpm tauri build` 会带上它。少了它就得到一个去连 `http://localhost:5173` 的空壳 —— 而 dev 服务器没开时，你看到的是一张 Edge 的"嗯…无法访问此页面"。要出正式产物，只认 `pnpm tauri build`。
2. **debug 实例还开着的时候，别给 release 实例传不同的 `--remote-debugging-port`。** 两个构建共用同一个 WebView2 用户数据目录，第二个进程的浏览器参数会被忽略甚至直接起不来。自动化脚本每次开工前先 `Get-Process localotp | Stop-Process -Force`。

### 一个 pnpm 坑（写下来免得下次再踩）

pnpm 11 删掉了 `onlyBuiltDependencies`/`ignoredBuiltDependencies`，换成 **`allowBuilds` 映射表**，且 `strictDepBuilds` 默认为真。esbuild 有 postinstall 脚本，未裁决时 `pnpm install` 会以 `ERR_PNPM_IGNORED_BUILDS` 退出码 1 失败，连带把 `pnpm test` 一起拖垮。本仓库的解法在 `pnpm-workspace.yaml`：

```yaml
allowBuilds:
  esbuild: true
```

### 推送到 GitHub 时的坑（改 workflow 文件必看）

**报错长这样**：

```
! [remote rejected] main -> main (refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml` without `workflow` scope)
error: failed to push some refs to 'https://github.com/EDboy-616/localotp.git'
```

这不是代码问题，是**凭据的 scope 不够**：GitHub 禁止没有 `workflow` scope 的令牌改动 `.github/workflows/` 下的文件。想确认自己手上的令牌带哪些 scope：拿它打一次 `GET https://api.github.com/user`，读响应头 `x-oauth-scopes`。

**为什么「明明登录了 gh 却还是被拒」**：这台机器上同时存在两个 GitHub 令牌 —— GitHub CLI 的（`gist, read:org, repo`，**缺 `workflow`**）与 Windows 凭据管理器里的另一个（`gist, repo, workflow`）。git 的凭据助手默认指向 gh，于是永远挑中那个窄的。凭据管理器里那个宽的**只有在请求带上仓库路径时**才会被选中，所以要显式打开 `useHttpPath`：

```powershell
# 只对这一条命令覆盖，不动全局配置
git -c credential.helper= -c credential.https://github.com.helper=manager -c credential.https://github.com.useHttpPath=true push origin main
```

其中 `credential.helper=` 是先清空全局那个 gh 助手，`credential.https://github.com.helper=manager` 改用凭据管理器，`useHttpPath=true` 让请求带上 `/EDboy-616/localotp.git` 这个路径。三者缺一，就会退回窄 scope 令牌继续被拒。

**另一个假象**：`gh auth status` 报「未登录」时先看 PATH —— GitHub CLI 是用 scoop 装的，shims 目录不在某些子进程的 PATH 里，于是表现成「没装／没登录」，实际它登着号。直接用绝对路径调 `gh.exe` 就正常了。

## 7. 键盘与行为速查

| 操作 | 结果 |
| --- | --- |
| `/` | 聚焦搜索（按名称、账号、备注分词 AND 匹配） |
| `Esc` | 关闭当前表单 |
| `Ctrl/⌘ + L` | 立即上锁 |
| 点大码 | 复制该条验证码（仍遵守剪贴板自动清除设置） |
| 条目右上角 `…` | 更多菜单：详情、编辑、复制 otpauth 链接、删除；支持方向键 / Home / End / Esc |
| 页脚「遮住 / 显示」 | 临时遮住所有验证码（页脚位于内容流末尾） |
| 设置「备份与迁移」 | 进入备份中心；返回后焦点落到「验证码」标题 |
| 顶栏设置图标 | 打开设置；主界面不再显示计数小字，备份与迁移也从这里进入 |
| 窗口失焦 / 空闲 60 秒 / 切到别的标签 | 自动回到解锁屏（都可关） |
| 全局热键（默认关，设置里配） | 系统级唤出主窗口；窗口藏进托盘时也能按出来 |
| 主界面时基异常提示 / 设置「重新对表」 | 点击短提示直达设置校时区；手动触发 SNTP，失败明说且不影响出码；降级/陈旧时可在设置内 −1s/+1s |

排序规则：置顶 > 最近使用 > 发行方 > 创建时间。

## 8. 与密码本的关系

这个 App 是 TOTP 种子的**日常使用地**，`Agent memory` 里的凭据本仍是**索引与灾备位**（万一这台机器没了，重录需要种子原文）。两者不自动同步，也不互相调用 —— 本程序的代码里没有任何读取那个库的路径。

## 9. 开发期工具（`tools/`，不进产品）

| 脚本 | 干什么 |
| --- | --- |
| `tools/dev.ps1` | 带 `--remote-debugging-port=9223` + 临时库目录起 dev |
| `tools/smoke.ps1` | **端到端冒烟**（打 dev 实例 + 临时库目录）：首次保存取消/口令校验/失败/成功、候选负载加密落盘、两次真实进程重启、恢复码持久化、界面码==独立实现码、失焦上锁、错口令、设置内对表与 ±1s、密文明文扫描。退出码 = 失败项数 |
| `tools/io-check.ps1` | **导入导出真窗口验收**：加密 Aegis vault 的选文件 → 输口令 → 预览 → 并入、错口令被拒、加密导出两步式真写出文件、写出的容器参数全 hex/db 是 base64、再用导出时的口令解回来验种子逐字节不变、**二维码图片识别 → 同一预览 → 并入与「没有二维码」诚实报错**。文件选择与保存对话框用内存 shim 顶替（原生对话框会阻塞自动化），所以它验的是管线不是对话框外观；shim 还带 fetch 外联护栏，识别期间任何非同源请求都会当场红 |
| `tools/release-check.ps1` | **正式构建体检**（打 release exe）：界面来自内嵌资源、文件头 KDF 是满档 2^17、出的码仍与独立实现一致、**正式 CSP 下二维码识别与并入可用**、跑完清掉测试库。有真库时拒绝开跑 |
| `tools/tray-check.ps1` | **托盘/自启/热键真窗口验收**：设置面板「托盘与自启」区渲染与既有控件索引回归、WM_CLOSE→隐藏到托盘进程不退、`SendInput` 发 Ctrl+Alt+O 全局热键唤出且前台进程是 localotp、注册表 Run 键写/删、非法热键串保存诚实报错、还原后 X=退出语义回归。托盘图标与菜单点击本身是自动化盲区，留人肉验 |
| `tools/ui-shots.ps1` | **视觉截图套件**：用 CDP + 临时库产出 16 张关键界面截图，并断言空库单主按钮、无 count/live/footer 小字、43/39px 码字、双列/单列、无卡片、页头几何节奏、详情恢复码入口/高级参数/倒计时/置顶、页面焦点与 390px 次级控件 44px 命中区；0.5.0 实现轮已重跑，2026-11-25 文档收口未重跑 |
| `tools/cdp.ps1` | 单发 `Runtime.evaluate` / `Input.insertText` / 截图，最可靠的一条通路 |
| `tools/shot.ps1` | PrintWindow 截窗口（**不用 CopyFromScreen** —— 它会把压在上面的别的窗口一起拍进来） |
| `tools/a11y.ps1` | UIA 树 dump |
| `scripts/selftest.mjs` | **第二套独立实现**（Node crypto + 自带 Base32），打印 28 组官方向量比对；`node scripts\selftest.mjs <BASE32>` 额外打印 T−1/T/T+1 现场对码表 |

对码这件事不必信我：拿任一枚种子，`node scripts\selftest.mjs <BASE32>` 与手机 Aegis 同格比一眼即可。

## 10. 已知缺口（v1.1 第 1–4 项已完成并纳入 0.4.0）

1. ~~二维码识别~~ 已完成：导入选择器里的「二维码图片」卡，本地 zxing-wasm 解码，识别结果走同一张预览清单（见 §2.1）。
2. ~~系统托盘 + 开机自启 + 全局热窗~~ 已完成（见 §2.2）：托盘菜单与图标点击、真实重启后的自启拉起仍属真机盲区，留待人肉验收。
3. ~~恢复码/备份码的显式管理与提醒~~ 已完成：条目可记录一行一个的恢复码，编辑可沿用或显式清除，详情只显示数量；恢复码随主库加密，不进跨应用导出。旧版降级写回会丢失该字段，完整加密 `.lotp` 快照才是无损备份。
4. 手机端（届时用同一套 core，只做"出码器"，不做密码管理器）。

0.5.0 实现轮已有安装包重建与正式产物检查通过记录；`pnpm verify`、smoke、io-check、tray-check、ui-shots、release-check 均有实跑记录。2026-11-25 文档收口只复跑了 `pnpm verify`、`selftest` 与版本一致性检查，未重跑真窗口脚本或正式构建。发布前仍须在最终提交上复跑，并完成以下人工验收：原生文件选择/保存对话框及取消、系统对话框期间 `lockOnBlur=true` 是否误锁、Blob 兜底文案、NSIS/MSI 中文品牌安装流程、标准用户（已装 WebView2）NSIS、缺 WebView2 场景、真实重启自启、托盘左/右键与三项菜单、被占用热键、隐藏期间 timer、公开合成二维码实拍，以及用 0.4.0 旧版二进制降级读写新库以确认 `recoveryCodes` 的丢失边界。截图、shim 与脚本绿灯不能替代这些原生 OS 证据。

## 11. 0.4.0 之后的重构轮（行为不变）

0.4.0 发版之后又做了一轮**纯重构**：不改行为、不改算法、不改数据格式、不改版本号、不加依赖。目的是把两处「近乎逐字重复」的实现收成一处，让以后改动只需要动一个地方。

- **原生文件选择器收敛到 `src/filepick.ts`**：导入 Aegis 文件、导入迁移文本、导入二维码图片三处共用同一个 `pickFilesNative(gate, accept, multiple)` 脚手架 —— 隐形 input → 抑制失焦锁闸门 → change/cancel 兑现 → 必然撤销闸门 → 移除 input。闸门实例仍由 `app.ts` 持唯一一枚（与保存对话框共用同一个计数器），模块不自建闸门，避免两处计数交错。行为差异只有一处：`click()` 同步抛错时按「选不了文件」如实回报，而不是把闸门悬在半开（半开的闸门 = 失焦锁被永久抑制，比选不了文件糟得多）。
- **`src/core/totp.ts` 的步内秒数只算一次**：`secondsRemaining()` 与 `periodProgress()` 原本各自重算一遍「本步已过多少秒」，现在共用一个私有 `inStepSeconds()`（period 校验也集中在这里，两个公开函数共用）。
- **`src/core/base32.ts` 的查表改无原型对象**：解码热路径逐字符命中这张表，切掉原型链查找，顺带杜绝「`toString` / `constructor` 之类键被当成合法字符值」的隐患。
- **刷新路径每帧每条目只算一次剩余秒数**：`refreshCodes()` 原来在三个分支里各算一遍 `secondsRemaining`，现在每条目每帧算一次；`BigInt(step)` 也只转一次。
- **复制提示语收成一处**：出码、`otpauth://` 链接、迁移链接三处复制共用 `copiedToast(subject, res)`，失败口径与「N 秒后自动清除剪贴板 / 不会自动清除」措辞统一，不会再改一处漏两处。

验证：泄密扫描、`tsc`、前端测试（21 个文件 381 条）、`vite build`、`scripts/selftest.mjs`（28 组官方向量对拍）全绿；Rust 侧本轮零改动，由 CI 的 Windows 作业覆盖。逐笔提交见 `git log --oneline`。
