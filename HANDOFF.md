# HANDOFF

写给接手这个仓库的 agent（或三个月后的我）。面向接手，不面向用户 —— 用户看 `README.md`。

## 一句话状态

**v0.4.0（2026-11-24）已具备发版条件：v1.1 第 2/3/4 项「二维码图片识别 / 托盘+自启+全局热键 / 恢复码缺口提醒」已完成并纳入本版；本批新增 UI 现代化与可访问性、导出落盘三态、自启失败重试、托盘缺失故障保护、系统模态框期间抑制失焦锁、泄密闸门扩展，以及统一图标与 NSIS/WiX 中文品牌安装包。当前工作区 `pnpm verify`、tray-check、smoke、io-check、release-check 与正式 `pnpm tauri build` 全部通过；0.4.0 NSIS、中文 MSI 与免安装 exe 已产出。剩余仅是真机人工验收项，见下方「0.4.0 终检结论与人工盲区」；细节与边界见 CHANGELOG [0.4.0]。**

**v1.1 第 2 项「二维码识别」已完成（纳入 0.4.0）：导入选择器第三卡「二维码图片（.png / .jpg）」，zxing-wasm 3.1.7 本地解码、wasm 自托管（`?url` 资源 + SHA-256 校验 + `wasm-unsafe-eval` CSP，两处：tauri.conf.json 与 index.html 的 meta —— dev 页面的 CSP 实际来自后者），识别结果走与 Aegis/迁移同一张预览清单（`src/core/qrimport.ts` 纯函数路由，查重/逐条拒绝/知悉全复用）。当前 HEAD 的 io-check [5] 段与 release-check 4b 段已实跑通过。真机盲区：实拍图识别率未量化（见 CHANGELOG [0.4.0]）。**

**v1.1 第 3 项「托盘 + 自启 + 全局热键」已完成（纳入 0.4.0）：托盘/关窗到托盘/自启/热键全部保守默认（关窗到托盘默认关 = X 语义不变，托盘默认开是唯一可见变化），决策住 vault payload、Rust 只执行；capabilities 只加 `core:event:default`；single-instance 双开改为聚焦既有实例。「藏进托盘即锁屏」走 window blur 路径（评审探针实证 visibilityState 保持 'visible'、visibilitychange 不触发，口径与实锤断言见 CHANGELOG [0.4.0] 与 tray-check H 段）。当前 HEAD 的 tray-check、smoke、io-check 已实跑通过；剩余真机盲区（托盘菜单点击、真实重启自启、热键被占用）见下方「托盘/自启/热键 真机盲区」一节。**

**v1.1 第 4 项「恢复码缺口提醒」已完成（纳入 0.4.0）：`src/core/recoveryhint.ts` 纯字符串判定内核（启发式 issuer 子串清单，空 issuer 永不命中）+ `TotpEntry.recoveryHintAckedAt` 可选字段（向后兼容，`VAULT_VERSION` 保持 1；已知降级 = 旧版读新库再写回丢 ack，提示可能复现，仅 UX 无损）+ 导入预览（`planImport` 预写 ack = 预览即送达）与录入/编辑表单（「知道了，不再提醒」条目级 ack 去重）两路非阻塞提醒，出码主路径零改动（抽屉/列表/导出一律不提醒）。当前 HEAD 的 smoke 第 8 段与 io-check [2] 负向控制已实跑通过。同批落地「审查还账 8 项实锤」修复（IPC async 档不再冻 UI、SNTP 毒 T2 设防、解锁后 `vaultExists` 补设、剪贴板读失败覆盖、迁移短种子候选层拒收等，见 CHANGELOG [0.4.0] 修复段）。**

**回归判定（历史环境故障，已根修）：恢复码批之后的一次真窗口回归与基线冒烟曾因 vite dev server 不在 5173 监听而失败，根因是运行前提缺失，不是产品缺陷。三个真窗口脚本后来都已补 `Ensure-DevServer` 自举；这段历史不代表 0.4.0 本轮回归已经通过。**

## 铁律（违反其中任何一条，这个项目的存在理由就没了）

1. **不读、不复制、不引用真实凭据。** 本机另有一套加密凭据体系（Obsidian 库里的密文容器 + `$DSH_HOME\secure\` 下的明文正本）——**它的具体地址不属于本仓库，这是有意的，连路径都不要写**。本仓库的任何代码路径都不该去读那个容器或正本，连"顺手看一眼确认字段"也不行。本 App 与密码本之间没有任何程序化通道，这是设计，不是遗漏。
2. **不要把任何真实种子写进代码、测试、日志、截图、提交信息、对话。** 测试与冒烟只用 RFC 6238/4226 的官方演示种子 `GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ`（它是公开文档里的常量，谁都能查到）。RFC 覆盖不到的格式（如 `otpauth-migration://`）允许用**公开仓库的公开演示向量**（scito/extract_otp_secrets 的 `example_export.txt` 一族），出处必须逐条注明在测试文件头 —— 这是 0.3.0 终审补明的口径，`tests/migration.test.ts` / `tests/qr.test.ts` 已经这么用。
3. **口令不回显**：`tools/*.ps1` 里连调试信息都只报字符数，不报内容。保持这个习惯。
4. **`tools/` 是开发脚手架，不进产品、不进 bundle。** 里面那个 `LOCALOTP_VAULT_DIR` 旁路只在 `#[cfg(debug_assertions)]` 下编译，正式构建没有这条通路 —— 不要为了测试方便把它挪到 release。
5. **debug 构建的便宜 KDF（`dev_default()`，N=2^14）只对"明确指定的临时目录"生效**；落到 `%APPDATA%` 真库目录时一律满档 N=2^17。别放开这个条件，否则一次随手 `tauri dev` 就会把用户真库的 KDF 弱化。

## 常用命令

```powershell
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"   # 每台机器 cargo 都不在 PATH 里，先补
pnpm test / pnpm test:rust / pnpm build / pnpm tauri dev / pnpm tauri build
node scripts\selftest.mjs                     # 28 组官方向量对拍
node scripts\selftest.mjs <BASE32>            # 额外打印 T−1/T/T+1 现场对码表，可与手机 Aegis 比
pwsh -NoProfile -File tools\smoke.ps1         # 真窗口端到端冒烟（打 dev 实例 + 临时库目录；断言条数随版本走）
pwsh -NoProfile -File tools\io-check.ps1      # 导入导出真窗口验收（加密 vault 导入/导出全链路）
pwsh -NoProfile -File tools\release-check.ps1 # 正式构建体检（跑完自己清掉测试库）
```

`tools/` 里逐个的用途见 `README.md` §9。改任何 `.ps1` 之后先做语法体检（不执行）：

```powershell
$errs=$null; [void][System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $p),[ref]$null,[ref]$errs); $errs
```

## 结构上的几个"故意"

- **`src/core/*.ts` 不许 import 任何平台 API**，时钟与随机数从参数注入。这样同一份 core 能跑在 vitest、浏览器、Tauri webview 三处，也是"二期做手机端可以复用"的前提。
- **Rust 侧完全不懂条目语义**：它只接一个 JSON 字符串。schema 的权威定义只有 `src/core/schema.ts` 一处，不会出现两边口径打架。
- **保管层契约测试有两份**（`tests/vault.test.ts` 打内存后端 / `src-tauri/crates/lotp-store/tests/store_contract.rs` 打真文件），语义一一对应。换后端实现时必须两份都绿。
- **`scripts/selftest.mjs` 是第二套实现**（Node `crypto` + 自带 Base32），不是被测代码的镜像。改算法时如果只动一边，对拍立刻红 —— 这是刻意的。
- **`base32.ts` 把"纯解码"和"TOTP 密钥策略"分开**：`decodeBase32()` 不限长度（官方向量里就有 1 字节的 `MY`），`decodeTotpSecret()` 才管 10/20 字节门槛。别把它们合回去。
- **对表失败只降级、不挡路**：出码永远不依赖网络。`clock.rs` 里 DNS 解析也带截止时间，因为解析挂死会把"对表"按钮变成未知死活。

## 踩过的坑（都在近期，别再花时间重新发现）

| 现象 | 原因 / 解法 |
| --- | --- |
| `pnpm install` 退出码 1：`ERR_PNPM_IGNORED_BUILDS: esbuild` | pnpm 11 删了 `onlyBuiltDependencies`，换 `allowBuilds` 映射表且 `strictDepBuilds` 默认真。解法在 `pnpm-workspace.yaml` |
| `tauri dev` 编到 380/381 时崩，`EBUSY: resource busy or locked` 指向 `src-tauri\target\...\.exe` | vite/chokidar 在 watch 构建产物。`vite.config.ts` 的 `server.watch.ignored` 已排除 `**/src-tauri/**` |
| release exe 起来是一张 "localhost 拒绝连接" 的 Edge 错误页 | 用 `cargo build --release` 直接产出 —— 少了 `custom-protocol` feature，它去连 devUrl。**只认 `pnpm tauri build`** |
| 第二个实例（release）连不上调试端口、直接退出 | 两个构建共用同一个 WebView2 用户数据目录，`--remote-debugging-port` 不同就打架。自动化前先 `Get-Process localotp \| Stop-Process -Force` |
| 冒烟脚本一点按钮就把刚填的表单清空 | 产品的"失焦即锁 + 空闲 60s"是对的，是我的自动化在抢前台。脚本先临时关掉这两条，验完再打开 |
| Rust 测试函数名写中文报 `missing parameters for function definition` | 中文名必须是一个完整标识符（不能有空格），否则被切成 `fn xxx` + 垃圾 token |
| CDP 报 `页面求值抛错：Uncaught` | 往 JS 里拼字符串忘了 `| ConvertTo-Json`（尤其中文正则字面量）；或应用其实已经上锁、选择器取到 `null` |
| PowerShell 脚本报「`&&` 不是有效语句分隔符」/ 中文变乱码 / 正则匹配不到 | **用了 Windows PowerShell 5.1**。它按 ANSI 解码 UTF-8 无 BOM 的 .ps1，中文全坏。一律 `pwsh`（7.x） |
| 自动化断言「假绿」：明明没发生却报 ok | 等待函数里用了 `Write-Output` 报超时——它会混进返回值，让调用方 `[bool]` 恒真。函数内诊断只用 `Write-Host` |
| 正则写 `\d` 在 CDP 里匹配不到数字 | 表达式是拼进 JS **字符串字面量**的，`\d` 被吞成 `d`。用 `[0-9]`，或整段正则用 `| ConvertTo-Json` |
| `aegis_encrypt` 收到的 db 报「db.entries 缺失」 | 它收的是**内层 db**（`{version, entries}`），不是外层容器（`{version, header, db}`）。别把整个 vault 传进去 |
| 改了 CSP 还是报 wasm 编译被拦（`'unsafe-eval' is not an allowed source`） | CSP 有**两处**：`src-tauri/tauri.conf.json`（release 以响应头下发）+ **`index.html` 的 meta**（dev 页面实际生效的是它 —— tauri 只往自家协议响应里注入 CSP 头，devUrl 页面吃的是 HTML 里的 meta）。两处都要加 `'wasm-unsafe-eval'`；只改 conf 再怎么重编 exe 也不动 dev |
| release-check 3.3 报「字段不可用：NOFOCUS」 | 口令字段选择器没带 `.dialog` / `.gate` 作用域：解锁屏字段 boot 时就 hidden 常驻 DOM，裸 `input[type=password]` 的 ns[0] 命中隐藏框，focus 恒不成立。同理 3.4 的等待条件别用「文本里出现 X」匹配**对话框背后**的背景文本（派生期间就可见）—— 等对话框关闭 + 横幅消失这种真实完成信号 |
| 「release exe 里没有 X 字符串」这种产物断言是假阴性 | tauri-codegen 把前端资源**压缩**嵌入 exe（tauri-codegen 2.7.6 lib.rs:5「Embed, hash, and compress assets」，tauri-utils 走 brotli）—— 对 exe 明文 grep 恒 0 命中，什么都证明不了。要断言产物内容就查 `dist/` 的 bundle 本身；bundle 里有第三方库的 CDN 兜底死代码字符串（如 zxing-wasm 默认 locateFile）不算破防，运行时是否可达才是不变量（wasmBinary 注入短路 + CSP connect-src + io-check fetch 护栏才是实证手段） |
| `Zeroizing::zeroize()` 编译不过 | 需要 `use zeroize::Zeroize`；更简单的做法是直接 `*g = None` 让 Drop 去清 |
| `aes_gcm::Tag<Cipher>` 类型级算术报错 | 别手工拆 tag。用 `Aead::encrypt/decrypt` + `Payload{msg,aad}`，tag 附在密文尾部（现在的 `.lotp` 布局就是这么定的） |
| `KdfParams` derive `Copy` 失败 | 里面有 `String`，只能 `Clone` |
| 真窗口脚本（smoke / io-check / tray-check）一片红：页面是「localhost 拒绝连接」错误页、localStorage 一访问就抛 | 先查运行前提再怀疑产品：debug 二进制按 devUrl 连 localhost:5173，vite dev server 不在跑时 WebView2 只能展示 `chrome-error://chromewebdata/` 连接失败错误页 —— opaque origin 上 localStorage 访问直接抛错，一堆断言跟着红。【已根修，2026-11-23】三个脚本现在都会自举：端口不在听就自己拉 `pnpm dev`（`Ensure-DevServer`，从 tauri.conf.json 的 build.devUrl 解析端口），已在听就复用；只收自己拉的（`devOwned` 记账），复用别人的不碰。跑前手动确认 5173 不再是必要步骤，但收尾别 taskkill 不是自己拉起的 vite —— 下一轮外部闸门还要用 |
| 以为 `#[tauri::command]` 同步命令「跑在 IPC 工作线程」 | tauri-macros 2.7.6 的 wrapper（wrapper.rs:50/425）把同步命令**内联在主线程**跑 —— I/O、scrypt、SNTP 网络请求期间整个 UI 冻结，注释想当然失实。重活标 `#[tauri::command(async)]` 走 sync_threadpool；纯内存命令才保持同步档 |
| PowerShell 函数体里写 JS 语法（`let x`、裸变量名）写的时候没报错 | `let` 在 PowerShell 不是语句，解析器不拦，跑到调用点才抛 `CommandNotFoundException` —— release-check 的 `TypeNth` 带病存活了 0.2/0.3 两个发版（体检闸一直是坏的）。改完 `.ps1` 先跑上面的 Parser::ParseFile 语法体检，这类错当场现形 |

## 验收对照（m00086 批准的计划里那 5 条）

| # | 标准 | 现状与证据 |
| --- | --- | --- |
| 1 | 单测断言 RFC 6238 表 1 全 18 组 + RFC 4226 附录 D 全 10 条，另有对码表 | `pnpm test` 全绿；`node scripts\selftest.mjs` 28/28 一致 |
| 2 | 出可双击的安装包，首启 = 空列表，零预置 | 0.4.0 `pnpm tauri build` 出 NSIS 1.98 MiB / 中文 MSI 2.68 MiB / exe 3.73 MiB；`release-check.ps1` 全段通过（首启是**未设防会话**，口令改在设置面板里启用） |
| 3 | 断网可出码、倒计时正常、状态条显示用的是多久前的偏移而不报错 | `smoke.ps1` 第 6 段用必然解析失败的域名模拟断网：6.2 明说对表失败、6.3 仍在出码、6.4 降级态的码仍与独立实现一致 |
| 4 | 同一假种子同一 30 秒格与手机 Aegis 出同一个码 | 已做机器版（4.1/6.4/`release-check` 4.1：界面码 == `selftest.mjs` 的 T−1/T/T+1）；人肉对 Aegis 尚未执行，等用户 |
| 5 | 空闲 60 秒或失焦必须重新解锁 | `smoke.ps1` 5.1/5.2（失焦回解锁屏、锁屏看不到条目），默认值在 `DEFAULT_SETTINGS`（未设防会话下这两条不生效，是设计） |

### v1.1 导入导出的验收（2026-11-22 补，真窗口已过）

| 项 | 证据 |
| --- | --- |
| 加密 Aegis vault 能导入：选文件 → 输口令 → 预览 → 并入 | `tools\io-check.ps1` 第 2 段；错口令被拒且进不到预览 |
| 加密导出能真的写出文件，且是官方口径容器 | 同脚本第 3 段：`version=1`、salt/key 64 hex、nonce 24 hex、tag 32 hex、db 体带填充 base64 |
| 导出物能用导出时的口令解回来，种子与参数逐字节不变 | 同脚本第 4 段（SHA1 / 6 位 / 30 秒 / 原种子字符串） |
| 导入导出的格式互认与出码等价 | `tests/parity-io.test.ts`（第二实现禁读源码，手写 protobuf + scrypt + AES-GCM + TOTP） |
| **未覆盖** | 原生保存/打开对话框的外观（自动化用内存 shim 顶替）；与真实 Aegis 应用导出文件的互测 |

## 多 agent 协同（私有远端 `EDboy-616/localotp`，默认分支 `main`）

规矩只有三条，都是为了不让两个 agent 互相踩掉没提交的活：

1. **动前先定基线**：`git status --short` 必须干净、`git log --oneline -1` 记下来。工作区里"改了没提交"的东西对另一个 agent 不可见，而且会被格式化/构建脚本无冲突覆盖。
2. **小步快提**：一个可编译可测的改动就是一次提交，提交前 `pnpm verify`。别攒半天。
3. **同一时刻只许一个实例在跑界面**：debug 与 release 抢同一个 WebView2 用户数据目录（见上面踩坑表）。跑 `tools/*.ps1` 之前先 `Get-Process localotp | Stop-Process -Force`。

要真并行，用 worktree 而不是共享目录：

```powershell
git worktree add ..\2FA-feat-import -b feat/import-export
```

换机器 / 离线传给别的 agent（不需要远端）：

```powershell
git bundle create ..\localotp.bundle --all      # 对方：git clone localotp.bundle 2FA
```

2026-11-24 已按用户批准推送到私有仓库 `EDboy-616/localotp`，默认分支已切为 `main`，旧分支 `zcode/demo1` 保留。推送前执行了 `pnpm check:secrets` 全仓扫描。`.github/workflows/ci.yml` 已随首次推送触发（windows 跑 Rust 测试、ubuntu 跑前端测试 + 泄密扫描；测试条数随版本走，不写死在文档与 workflow 名里）；CI 状态以 GitHub Actions 运行记录为准，本地 verify 仍是提交前硬闸门。

**`gh` CLI 其实已登录，但 `gh auth status` 会报 "You are not logged into any GitHub hosts"** —— 这是 **PATH 造成的假象**：gh 是 scoop 装的（`%USERPROFILE%\scoop\apps\gh\current\bin\gh.exe`），scoop shims 在用户 PATH 里，但某些子进程（agent 沙箱子进程）继承不到 ⇒ 看起来像没装。用**绝对路径**调 gh 即可（`gh run list --repo EDboy-616/localotp` 能查 CI 绿灯、能开 PR）。凭据在 git 里也可用：`git ls-remote --heads origin` 通即证连通。

**改 `.github/workflows/` 下的文件时，push 可能被 GitHub 拒收**（`refusing to allow an OAuth App to create or update workflow ... without workflow scope`）—— 这是**凭据 scope 不够，不是代码问题**。本机同时存在两个 GitHub 令牌：gh 的（`gist, read:org, repo`，缺 `workflow`）与 Windows 凭据管理器里的（`gist, repo, workflow`）；git 的凭据助手默认指向 gh，于是永远挑中窄的那个，而 GCM 里宽的那个**只有请求带上仓库路径时**才被选中 ⇒ 必须显式开 `useHttpPath`。能推的写法（不改全局配置）：`git -c credential.helper= -c credential.https://github.com.helper=manager -c credential.https://github.com.useHttpPath=true push origin main`。查 scope 的办法：拿令牌打 `GET https://api.github.com/user` 读响应头 `x-oauth-scopes`。README §6 有同一节的完整说明。

**本机 `core.hooksPath` 未设置** ⇒ `.githooks/pre-commit`（只扫暂存文件的泄密闸门）**实际不生效**，安装靠 `pnpm install` 的 prepare 脚本 `git config core.hooksPath .githooks`。装不上或换了工作目录时，提交前**手动**跑 `node scripts/check-no-secret.mjs`（全仓）再提交 —— 铁律①的闸门不能靠"钩子应该会跑"来兜底。

### 0.4.0 之后的纯重构轮（2026-11-24，已并入 main）

5 笔提交，**不改行为、不改算法、不改数据格式、不改版本号、不加依赖、不碰 Rust**：`6539c14`（抽 `src/filepick.ts`，三处原生文件选择器共用 `pickFilesNative(gate, accept, multiple)`，闸门仍由 `app.ts` 持唯一实例）→ `2752e1d`（`totp.ts` 抽私有 `inStepSeconds`）→ `f6899e1`（`base32.ts` 的 `LOOKUP` 改 `Object.create(null)`）→ `583e3ac`（`refreshCodes` 每帧每目只算一次 `secondsRemaining`、`BigInt(step)` 只转一次）→ `ea60cea`（`clipboardClearMs()` + `copiedToast(subject, res)` 收敛三处复制 toast）。`app.ts` 净减约 40 行。

接手者要注意的三个坑：

- `src/filepick.ts` **不自建闸门** —— 失焦锁抑制的闸门实例必须由 `app.ts` 注入（与保存对话框共用同一个计数器）。模块里再自建一个就会两处计数交错。
- `pickFilesNative` 里 `settled` 标志是承重的：`change`/`cancel`/`click()` 抛错三条路径都走同一个 `finish`，闸门 `enter`/`exit` 必须成对 —— 半开的闸门意味着失焦锁被永久抑制。
- 这轮只动了前端内部结构，**真窗口脚本与正式构建未重跑**（开发期 `tsc`/前端测试/`vite build`/`selftest.mjs` 全绿）。要重新发版或对外宣称产物更新，先把 smoke / io-check / tray-check / release-check 与 `pnpm tauri build` 重跑一遍。

## 0.3.0 未解决清单（终审/终检批输出，2026-11-23 固化）

以下是 0.3.0 终审与合并前终检的逐条结论，原样存档；每条末尾的【状态】是本次文档同步时的处理进展（以本文档所在提交为准），接手者按状态决定要不要再动。前 3 条是能力缺口（多数需用户参与），第 4 条是提交纪律留痕，其余是文档口径问题。

1. **showSaveFilePicker 在真机 WebView2 的可用性未验（三态保存与 Blob 兜底在位）** —— `io-check.ps1` 步骤[1] 的 `typeof` 检查发生在步骤[0] shim 替换之后（shim 无条件覆盖 `window.showSaveFilePicker`），验不出原生可用性；0.4.0 的保存 helper 只有原生 picker `close()` 成功才说「已保存」，取消静默，Blob + `a[download]` 只报「已触发下载」。【状态】未解决，需真机手工验原生选择/保存、取消与 `lockOnBlur=true`。
2. **plugin-dialog 后备通道未实现**。【状态】未解决（showSaveFilePicker 与 Blob 兜底两条通路就位后未触发过，优先级低）。
3. **与真实 Aegis 导出文件互测、手机 Aegis 人肉对码（需用户参与）**。【状态】未解决，等用户（对照上方验收表 #4 与 v1.1 验收的「未覆盖」行）。
4. **[medium] 提交 74b71df（tools/io-check.ps1）：提交信息与内容不匹配** —— 标题正文逐字重复 4fd78f6（@returns {never} + 二维码渲染），但 diff 只有 io-check.ps1 的 dev server 等待启动、trap 清理与收尾合并 63 行，信息里只字未提 —— 疑为 rebase 拆分残留，「每条提交说清为什么」对这条不成立。【状态】存档不修：不改写已有历史；教训是 rebase/拆分提交之后，逐条核对提交信息与 diff 对得上。
5. **[medium] AGENTS.md:5：一句话现状仍写「v0.2.0 … 无导入导出」，0.3.0 发版后已失实** —— 本批更新了 HANDOFF/README/CHANGELOG 三处文档却漏了这份给 agent 的第一页文档，能力边界表述错误。【状态】已修（本次文档同步把 AGENTS.md 一句话现状更新为 0.3.0，顺带去掉其中写死的测试条数、给 v1.1 第 1 项打上已完成标记）。
6. **[low] tools/io-check.ps1:92：else 分支 `[int]$Match` 引用不存在的自动变量（$Matches 少了 s，恒为 null→0），devUrl 一旦不带端口会去探 0 端口** —— 当前 devUrl 恒为 localhost:5173，属潜伏死代码。【状态】已修：终检批 10c377b 改为 devUrl 无端口当场 throw（`io-check.ps1:92-95`），此条为终审时快照存档，勿重复追。
7. **[low] CHANGELOG.md:5：版本头标「[0.3.0] — 2026-11-22」，但同节「发版结账」写 2026-11-23 实跑、发版提交 1a87036 时间戳也是 11-23 00:34 (+0800)，日期自相矛盾**。【状态】已修（本次文档同步把 0.3.0 版本头改为 2026-11-23，与发版提交时间戳一致）。
8. **[low] tests/qr.test.ts:21-22：复用了 scito/extract_otp_secrets 的公开演示向量（raspberrypi 条目），不属于 AGENTS 铁律②明列的 RFC 6238/4226 两个来源** —— 该向量是公开合成演示数据且基线 `tests/migration.test.ts` 文件头已注明出处，非真实凭据、泄密扫描绿，但「允许的种子来源」文字没把这条路写进去，下批照抄仍会踩口径。【状态】已修（本次文档同步把 AGENTS.md 铁律②与 HANDOFF 铁律 2 补上「公开仓库公开演示向量 + 出处注明」这条通道；测试文件本身不动）。
9. **[low] README.md:48 / CHANGELOG.md:28：声称「可显示二维码供 GA 手机端扫码导入」但未写容量边界** —— 一次渲染整批迁移链接，条目多时必超 QR v40 @ 纠错 M 容量（约 2.3KB，约 10 条量级）→ 显式报错不截断（`tests/qr.test.ts` 钉住、行为诚实），但大库用户预期会落空且文档未交代。【状态】已修（本次文档同步在 README §2.1 与 CHANGELOG 二维码节补上容量边界与「分批导出」指引）。

以下三条是 v1.1 第 2/3/4 项批（二维码识别 / 托盘自启热键 / 恢复码提醒）新产生的真机盲区，2026-11-23 随文档同步追加；开发期自动化有通过记录，0.4.0 发版前须重跑，剩这些 OS 级 / 观感级只能等用户人肉：

10. **托盘/自启/热键的真机 OS 级行为**：托盘图标显示与右键菜单三项的真实点击、真重启后被自启拉起、`Ctrl+Alt+O` 被其他程序占用时的真实报错观感、隐藏期间 timer 行为 —— `tray-check.ps1` 在开发期覆盖了脚本可验部分，0.4.0 须重跑；剩余逐条见下方「托盘/自启/热键 真机盲区」专节。【状态】未解决，等用户人肉验收。
11. **二维码识别对真实图片的识别率**：倾斜/反光/低对比度实拍图未量化 —— io-check [5] 与 release-check 4b 用的是合成 fixture PNG；WebP 不支持是内置解码器（stb_image 一族）的格式边界，选择器只放行 PNG/JPG。【状态】未解决，需人肉验一次。
12. **恢复码提醒行的真机视觉布局**：不遮挡、不顶开表单未自动化验收 —— 文本存在性与「知道了」行为已由 smoke 第 8 段断言。【状态】未解决，可用 `tools/a11y.ps1` dump 树人肉核对。

## 0.4.0 终检结论与人工盲区（2026-11-24 实跑）

自动闸门已在当前工作区全部通过；下列「需人肉」项不是自动闸门失败，而是脚本无法证明的 OS/实拍/交互行为。

1. **版本与锁文件**：`package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 与 `src-tauri/Cargo.lock` 均为 0.4.0；`cargo metadata --locked --no-deps` 通过。
2. **全量自动闸门**：`pnpm verify` 全绿（381 前端测试、Rust 全工作区、泄密扫描 161 文件）；`node scripts/selftest.mjs` 28/28；PowerShell Parser、Node `--check`、Python AST 解析均通过。
3. **四套真窗口脚本**：tray-check、smoke、io-check、release-check 当前 HEAD 全部实跑通过。tray-check 的 G.1b 单元素数组回归已修；release-check 用临时 junction 隔离正式 app-data，真实目录未放置测试库，收尾无残留。
4. **视觉截图**：`tools/ui-shots.ps1` 当前 HEAD 重跑 11 张；独立视觉评审/复审完成。两条 medium（WebView2 原生密码眼睛重复、启用加密表单 Enter 提交）已修复，修复后 verify、ui-shots、正式构建与 release-check 再次通过。
5. **正式产物**：`pnpm tauri build` 产出 0.4.0 NSIS（2,074,158 字节）、中文 MSI（2,805,760 字节）、portable exe（3,909,120 字节）。三处版本一致；MSI 固定 UpgradeCode、禁止降级、中文语言包；三项 Authenticode 均 `NotSigned`。SHA-256 清单见 CHANGELOG [0.4.0]。本机无 `7z`，`7z t` 记为未执行。
6. **仍需人肉**：原生文件选择/保存/取消与 Blob `requested` 文案；`lockOnBlur=true` 下系统模态框；NSIS/MSI 逐页安装；Win10 缺 WebView2 的联网/UAC；真实重启自启；托盘左/右键与三项菜单；热键被占用；隐藏 timer；真实图片识别率；恢复码提示布局；真实 Aegis 互测与手机对码。
7. **合并**：自动闸门全绿后，`release/0.4.0` 快进合并 `main`；不 push、不改历史。合并结果以 git log/ancestor 检查为准。【状态】已按用户指示更新：0.4.0 合并后又推送到私有远端（见「多 agent 协同」节），0.4.0 之后的纯重构轮也已快进合并 `main` 并推送。

## 托盘/自启/热键 真机盲区（v1.1 第 3 项，2026-11-23 落地，等用户人肉验收）

`tools/tray-check.ps1` 在开发期覆盖了 WM_CLOSE 到托盘、SendInput 全局热键、注册表写删、非法热键串报错与**加密会话的「隐藏即锁屏」实锤断言**（H 段：隐藏态探针实测 `visibilityState` 保持 `'visible'`——锁走 `window` blur 路径，`visibilitychange` 机制不存在，见第 4 条与 lib.rs 窗口事件注释）；当前 HEAD 已实跑通过。以下是脚本真验不了的，逐条留给人肉：

1. **托盘图标与菜单**：图标显示/tooltip/左键唤出、右键菜单「显示主窗口 / 立即上锁 / 退出」三项的真实点击。菜单「立即上锁」的 `emit → listen → doLock` 链路没有端到端自动断言——未设防会话点它应无动作，加密会话应回解锁屏，人肉各点一次即可确认。
2. **真实开机自启**：注册表键的写入与删除已验（值名 `LocalOTP`），但「真重启后被拉起」没验过。且注册表记的是勾选时那个 exe 的路径——**debug 实例上勾的，重启拉起的是 debug 版**；正式用要在 release exe 上重新勾一次。
3. **热键被占用**：非法组合串（`Fake+Key`）的诚实报错已验；「Ctrl+Alt+O 已被其他程序占用」的真实报错与观感未验（同一条失败路径，但占用场景的文案真实观感值得看一眼）。
4. **隐藏窗口的 timer 行为**：评审探针实证（本机真窗口）——托盘隐藏期间**无节流**（`setTimeout(3000)` 实耗 3010ms、`setInterval(1000)` tick 间隔 999–1011ms），因为 tao 的 hide 不动 WebView2 controller 的 IsVisible，Chromium 不认为页面进了后台。倒计时照走、唤出即见正确值；「重新对表」发生在解锁路径（app.ts 解锁成功段 `calibrate('auto')`），不是 visibilitychange（该事件在隐藏态从不触发）。若未来 WebView2 改掉这条行为（隐藏即节流/失焦），tray-check H 段会红。

## 下一步（v1.1 的顺序，别打乱）

1. **导入导出 + 备份通道 —— 已完成并随 0.3.0 发版**：Aegis 明文/加密 JSON 与 `otpauth-migration://` 的导入导出全通，格式表达不了的参数逐条点名 + 显式知悉勾选，绝不静默丢；GA 迁移链接二维码渲染落地（`src/qr.ts` + 导出对话框「显示/遮住二维码」，知悉项闸门不变）；导入纯逻辑已进 `src/core/import.ts`（查重键 / planImport / 迁移候选剥离规则，GA 导出→回灌同键语义有测试钉住）；能力与边界见 CHANGELOG [0.3.0]。剩尾巴：① `tools/smoke.ps1` 主冒烟仍未含导入导出路径（真窗口覆盖走 `tools/io-check.ps1`）；② `showSaveFilePicker` 在真机 WebView2 的原生可用性未验 —— `io-check.ps1` 的 typeof 检查发生在 shim 替换之后，验不出原生（原生对话框的「指定目录 / 感知取消」同样未验，自动化用内存 shim 顶替；Blob + `a[download]` 兜底在位）；③ plugin-dialog 后备通道未实现（前两条通路就位后未触发过）；④ 与真实 Aegis 导出文件互测、手机 Aegis 人肉对码未做（需用户参与）。逐条最新状态以「0.3.0 未解决清单」一节为准。
2. 二维码识别（`zxing-wasm`，本地跑，不上传）—— **已完成（纳入 0.4.0）**：导入选择器第三卡「二维码图片（.png / .jpg）」，本地 wasm 解码（自托管 + SHA-256 校验，CSP 加 `'wasm-unsafe-eval'`，dev/release 两处），识别结果走同一张预览清单（查重 / 逐条拒绝 / 知悉全复用，链接原文不回显）。分层：路由在 `src/core/qrimport.ts`（纯函数）、wasm 装配与多图解码在 `src/qrdecode.ts`（UI 层，与 `src/qr.ts` 同位）、app.ts 只加选图 helper 与第三卡；Rust 零改动。真窗口覆盖：io-check [5] 段 + release-check 4b 段，当前 HEAD 已通过。真机盲区：倾斜/反光/低对比度实拍图识别率未量化，WebP 不支持（内置解码器格式边界，选择器只放行 PNG/JPG）。
3. **托盘 + 自启 + 全局热窗 —— 已完成（纳入 0.4.0）**：设置面板「托盘与自启」区（只桌面壳渲染）；托盘/热键/自启全部 Rust 侧执行，capabilities 只加 `core:event:default`；关窗到托盘默认关（X=退出语义逐字节不变）、托盘默认开（唯一可见变化）、自启与热键默认关。决策住 vault payload（schema.ts `VaultSettings` 加 5 字段 + `normalizeSettings` 归一化，老库照读），Rust `ShellPrefs` 只存最近推送状态、不加语义校验。锁定态启动先按出厂默认跑、解锁后补推（如实降级）。single-instance 双开改「聚焦既有实例」。真窗口覆盖 `tools/tray-check.ps1`，当前 HEAD 已通过；剩余真机盲区见上方「托盘/自启/热键 真机盲区」一节。
4. **恢复码缺口的显式提醒 —— 已完成（纳入 0.4.0）**：GitHub 这类站点只有种子没有恢复码 = 单点。判定内核 `src/core/recoveryhint.ts`（`RECOVERY_HINT_ISSUERS` 启发式 issuer 子串清单初版 + `needsRecoveryHint`，空 issuer 永不命中；是启发式不是站点数据库，误报代价 = 一行提示，改一行常量即修）；schema 加 `TotpEntry.recoveryHintAckedAt` 可选字段（向后兼容，`VAULT_VERSION` 保持 1；已知降级 = 旧版读新库再写回丢 ack，提示可能复现，仅 UX 无损）；两路非阻塞提醒——导入预览（命中行尾注 + 注记汇总，`planImport` 预写 ack = 预览即送达，并入后不再轰炸）、录入/编辑表单（issuer 字段正下方提示行 + 「知道了，不再提醒」linklike，未点保存保持 null，复现被结构性限定在用户主动打开的表单里）；范围：抽屉/列表/导出对话框一律不提醒（导出格式本来表达不了该字段，无新增排除项）。真窗口覆盖：smoke 第 8 段 + io-check [2] 负向控制，当前 HEAD 已通过。真机盲区：提示行视觉布局（见未解决清单第 12 条）。能力与边界见 CHANGELOG [0.4.0]。
5. 手机端：复用 `src/core/`（这正是它不 import 平台 API 的回报），只做"出码器"，不做密码管理器。**未动工。**

`DESIGN.md` 是开工前的设计稿（v0.1，里面"一期做 PWA"的判断已被用户 2026-11-22 的"先做桌面端"取代）—— 留作决策考古，不作现状说明。
