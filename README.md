# LocalOTP

本机自用的 TOTP 验证码器（RFC 6238 / 4226）。桌面端，Tauri 2 + 纯 TypeScript 界面。

- **数据只在这台电脑的一个文件里**：`%APPDATA%\dev.localotp.desktop\vault.lotp`
- **首启不强制设主口令**：打开就是能用的界面（未设防会话，条目只存内存，页头横幅持续提醒）。想启用加密落盘时，在设置里自己设定主口令 —— 时机由你决定。不预置任何条目，不读任何其它程序的凭据。
- **出码不联网**：整个程序只有一段代码会外发数据 —— SNTP 对表（可在设置里关掉），它只发一个 48 字节的时间查询包，读不到保管库。

一句话版本：**断网能用、关掉云也还在、口令忘了就真没了。**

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

- **没有导入导出，没有云同步，没有备份按钮。** 库就是那个文件，复制它就是备份。想要异地备份，自己把 `vault.lotp` 拷走（它已经是加密的）。
- **不认二维码。** 需要扫码的站点，先把 `otpauth://` 链接从别处拷出来粘进来，或手工输入 Base32 密钥。
- **不做 HOTP / Steam 令牌。** 界面里只有 TOTP。
- **不做多设备同时用。** 同一个种子在两台机器上会算出同样的码，这没问题；但两边各自增删条目不会互相同步。
- **不做自动更新、不做代码签名。** 见 §6 关于 SmartScreen 的说明。

## 3. 安全模型（包括它挡不住什么）

**挡得住：**

- 库文件用 AES-256-GCM 加密。密钥由主口令经 **scrypt（N=2^17, r=8, p=1，约 128 MiB 内存）** 派生：**单次派生约 0.2–0.5 秒**（本机用 node 的 `crypto.scryptSync` 跑同参数实测 243–266 ms）。界面上从点「启用加密保管 / 解锁」到进列表约 1–1.5 秒 —— 那个数是整段往返（含脚本侧 500 ms 轮询与渲染），不要拿它当派生成本。
- 文件头里的 KDF 参数、iv、时间戳都在 GCM 的 AAD 里：**改掉任何一个字节都解不开**，所以"把 N 改小骗程序用弱参数解密"这条路是死的（`envelope.rs` 有对应的攻击断言测试）。
- 口令错误与文件被篡改返回同一个错误（`bad-key`），不给部分结果，不区分"口令错"和"文件坏"。
- 连续错 3 次之后，每次尝试先罚站 `min(500ms × 次数, 5s)` 再真的去做 scrypt 派生。
- 写文件是原子的：临时文件 → `sync_all` → 旧库转成 `vault.lotp.bak` → `rename`。崩溃不会把库劈成半个。

**挡不住（诚实清单）：**

- **主口令忘了就是没了。** 没有找回邮件、没有恢复码、没有后门。`vault.lotp.bak` 用的也是同一个口令。
- **这 5 秒罚站挡不住离线爆破。** 真正的门槛是 scrypt：攻击者拿到文件后，每台机器只能约每秒一次派生，128 MiB/次。你的口令强度才是主要防线 —— 主口令请当成"唯一口令"来选，别和其它地方复用。
- **解锁期间明文在内存里，而且在 WebView 那一侧。** Rust 侧的密钥用 `Zeroizing` 归零了，但 JS 里的条目对象无法可靠清零（GC 不承诺）。上锁只是把密钥和明文从可达引用里断开，不是把内存洗干净。这也是"失焦立即上锁"默认开着的原因。
- **剪贴板是公共区域。** 复制验证码后我会在设定时间（默认 15 秒）后覆盖掉，但：别的程序可能在此期间读走；Windows 的剪贴板历史（Win+V）或第三方同步工具可能已经存了一份。**建议关掉系统剪贴板历史**，或者干脆看一眼不复制。
- **恶意程序能读到这个用户的内存。** 这台机器被控了，任何本机保管库都救不了你。
- **不做前向保密**：改主口令会整体重新加密，但只保留一份 `.bak`。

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
- 每条条目长这样：`{id, issuer, name, secret(Base32 原文), algo, digits, period, pinned?, createdAt, lastUsedAt?, top?}`。
- 空库 501 字节；一条条目 813 字节。

## 6. 自己构建

前置：Rust stable（MSVC 工具链）、Node 20+、pnpm 11、WebView2 运行时（Win11 自带）。

```powershell
pnpm install
pnpm test          # 前端：133 条，含 RFC 6238 表 1 全 18 组 + RFC 4226 附录 D 全 10 组
pnpm test:rust     # 保管层与 SNTP：35 条
pnpm tauri dev     # 开发
pnpm tauri build   # 出安装包与免安装 exe
```

产物在 `src-tauri\target\release\`（本机实测体积）：

- `localotp.exe` —— 免安装，**3.1 MiB**（opt-level=s + lto=true + strip）
- `bundle\nsis\LocalOTP_0.1.0_x64-setup.exe` —— **1.14 MiB**，NSIS，`currentUser` 安装，不需要管理员
- `bundle\msi\LocalOTP_0.1.0_x64_en-US.msi` —— **1.73 MiB**

正式构建自检：`pwsh -NoProfile -File tools\release-check.ps1`（15 项，验的是只有 release 才有的东西：界面确实来自二进制内嵌资源、文件头里的 KDF 确实是满档 `log_n:17`、正式产物出的码仍然与独立实现一致，跑完会把测试库清掉）。

**第一次打开会看到 SmartScreen 蓝屏**（"Windows 保护了你的电脑" → 更多信息 → 仍要运行），因为我没有代码签名证书（一年几百到几千块，且需要企业身份）。这是预期的，不是中毒。想彻底避开就用免安装的 `localotp.exe`。

### 两个会咬人的坑（都真实踩过）

1. **别用 `cargo build --release` 的产物直接跑。** Tauri 的内嵌前端资源在 `custom-protocol` feature 后面，只有 `pnpm tauri build` 会带上它。少了它就得到一个去连 `http://localhost:5173` 的空壳 —— 而 dev 服务器没开时，你看到的是一张 Edge 的"嗯…无法访问此页面"。要出正式产物，只认 `pnpm tauri build`。
2. **debug 实例还开着的时候，别给 release 实例传不同的 `--remote-debugging-port`。** 两个构建共用同一个 WebView2 用户数据目录，第二个进程的浏览器参数会被忽略甚至直接起不来。自动化脚本每次开工前先 `Get-Process localotp | Stop-Process -Force`。

### 一个 pnpm 坑（写下来免得下次再踩）

pnpm 11 删掉了 `onlyBuiltDependencies`/`ignoredBuiltDependencies`，换成 **`allowBuilds` 映射表**，且 `strictDepBuilds` 默认为真。esbuild 有 postinstall 脚本，未裁决时 `pnpm install` 会以 `ERR_PNPM_IGNORED_BUILDS` 退出码 1 失败，连带把 `pnpm test` 一起拖垮。本仓库的解法在 `pnpm-workspace.yaml`：

```yaml
allowBuilds:
  esbuild: true
```

## 7. 键盘与行为速查

| 操作 | 结果 |
| --- | --- |
| `/` | 聚焦搜索（按名称、账号、备注分词 AND 匹配） |
| `Esc` | 关闭当前表单 |
| `Ctrl/⌘ + L` | 立即上锁 |
| 点条目卡 | 展开/收起详情抽屉（复制在抽屉主按钮，或卡片右上角迷你按钮） |
| 顶栏眼睛按钮 | 临时遮住所有验证码 |
| 窗口失焦 / 空闲 60 秒 / 切到别的标签 | 自动回到解锁屏（都可关） |
| 「重新对表」 | 手动触发一次 SNTP；失败就明说失败，不影响出码 |

排序规则：置顶 > 最近使用 > 发行方 > 创建时间。

## 8. 与密码本的关系

这个 App 是 TOTP 种子的**日常使用地**，`Agent memory` 里的凭据本仍是**索引与灾备位**（万一这台机器没了，重录需要种子原文）。两者不自动同步，也不互相调用 —— 本程序的代码里没有任何读取那个库的路径。

## 9. 开发期工具（`tools/`，不进产品）

| 脚本 | 干什么 |
| --- | --- |
| `tools/dev.ps1` | 带 `--remote-debugging-port=9223` + 临时库目录起 dev |
| `tools/smoke.ps1` | **端到端冒烟**（打 dev 实例 + 临时库目录）：自己拉实例、CDP 点界面、端到端断言（首启未设防零预置 / 录入 / 设置里启用加密保管 / 界面码==独立实现码 / 失焦上锁 / 错口令 / 对表失败降级 / 落盘明文扫描）。退出码 = 失败项数 |
| `tools/release-check.ps1` | **正式构建体检**（打 release exe）：界面来自内嵌资源、文件头 KDF 是满档 2^17、出的码仍与独立实现一致、跑完清掉测试库。有真库时拒绝开跑 |
| `tools/cdp.ps1` | 单发 `Runtime.evaluate` / `Input.insertText` / 截图，最可靠的一条通路 |
| `tools/shot.ps1` | PrintWindow 截窗口（**不用 CopyFromScreen** —— 它会把压在上面的别的窗口一起拍进来） |
| `tools/a11y.ps1` | UIA 树 dump |
| `scripts/selftest.mjs` | **第二套独立实现**（Node crypto + 自带 Base32），打印 28 组官方向量比对；`node scripts\selftest.mjs <BASE32>` 额外打印 T−1/T/T+1 现场对码表 |

对码这件事不必信我：拿任一枚种子，`node scripts\selftest.mjs <BASE32>` 与手机 Aegis 同格比一眼即可。

## 10. 已知缺口（v1.1 想做的顺序）

1. **导入导出**（Aegis 加密 JSON + `otpauth-migration://`）——现在"一条条录进去、没有备份通道"是最大的风险面。
2. 二维码识别（本地 zxing-wasm，拖图片进来即可）。
3. 系统托盘 + 开机自启 + 全局热窗。
4. 恢复码/备份码的显式管理与提醒（GitHub 这类站点只有种子没有恢复码，是已知的单点）。
5. 手机端（届时用同一套 core，只做"出码器"，不做密码管理器）。
