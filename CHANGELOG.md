# 更新日志

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### 仓库与流程

- 移除 `.github/workflows/ci.yml`：仓库策略只允许 `EDboy-616` 本人名下的 actions，原工作流引用的 `actions/checkout`、`pnpm/action-setup`、`actions/setup-node`、`dtolnay/rust-toolchain`、`Swatinem/rust-cache` 被一律拒绝，2026-12-17 的两次 push 因此产生失败工作流运行与通知（失败运行记录已删除、未读通知已清零）；仓库 Actions 已关闭，提交前闸门以本地 `pnpm verify` 与 `pnpm selftest` 为准，`CLAUDE.md` / `HANDOFF.md` 同步更新。

## [0.7.1] — 2026-12-17

本版是代码审查修复与源码精简体，界面、交互、`.lotp` 格式、`VAULT_VERSION=1`、scrypt / AES-GCM 参数与普通写入语义均未改；版本号在 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 与 `src-tauri/Cargo.lock` 四处同步为 `0.7.1`。

### 修复

- **导入重复 issuer**：只有 issuer、没有账号名的迁移条目（如 issuer 与 name 同为 `GitHub`）在导出迁移码再导入时，账号名会被重复写成 issuer，显示为「GitHub (GitHub)」。现在 `account === issuer` 时清空账号名并计入「已剥掉与 issuer 重复的部分」提示（`src/core/import.ts` 的 `migrationCandidates`，`tests/import.test.ts` 新增回归用例）。
- **录入/编辑参数校验**：提交时 `digits` 必须为 6–8 的整数、`period` 必须为正整数秒，并补上 `epoch` 的有限数校验（此前小数可穿过区间检查，`epoch` 为 `NaN` 时会静默落入待保存对象并触发整库校验失败）。
- **清除已存恢复码写空串**：编辑时勾选「清除已存恢复码」原本写入 `recoveryCodes: ''`，违反 schema「缺席保持缺席」约定；现在在提交前删除该键。
- Rust 侧小修：`lotp-aegis` 的 `random_uuid_v4` 由 `format!` 在 `fold` 中反复拼接（O(n²)）改为一次性分段拼接，删除未使用变量，`hex_to_bytes` 改用切片；`lotp-store` 新增 `StoreError::io(context, source)` 合并 13 处重复的 `Io` 错误构造。

### 精简（行为不变）

- 生产源码（`src/**/*.ts` + `src/styles.css` + `src-tauri/src/**/*.rs` + `src-tauri/crates/*/src/**/*.rs`，不含 tests / unit-tests）从 542,357 字节降到 378,062 字节（−30.29%）；计入 `index.html` 为 547,819 → 382,352（−30.20%）。物理行数 12,323 → 9,867；去注释后的纯代码字节 389,298 → 375,266（−3.6%）。
- 28 个 `src/**/*.ts` 剔除注释与冗余空行（逐文件以 `ts.createPrinter` 比对剔除前后 AST 一致），合并多行 `import`；`src/app.ts` 新增 `setMsg()` 合并 23 处重复的 class/text 赋值。
- Rust 生产文件剔除注释；`envelope`、`kdf`、`clock`、`shell_rules` 的内联测试模块搬到 `src-tauri/unit-tests/` 与 `src-tauri/crates/lotp-store/unit-tests/`，原址以 `#[cfg(test)] #[path = "..."] mod tests;` 引用。
- `src/styles.css` 以 esbuild 压缩为单行（新增 `pnpm minify:css` / `scripts/minify-css.mjs` 供复现）；`index.html` 去注释与缩进。
- 18 个核心文件顶部保留 1 行不变量注释（共 1,784 字节）；原有详细设计依据保留在 git 历史（`v0.7.0` 及以前）。
- 文档：新增 `CONTRIBUTING.md`（开发环境、提交与发版流程、代码风格与体积约定）；README / AGENTS / CLAUDE / HANDOFF 同步更新并去掉会随精简漂移的行号引用。

验证：`pnpm verify` 退出码 0（`check:env`、`check:secrets` 扫描 214 个文件、`tsc --noEmit` 与 `vite build` 通过；前端 28 个测试文件 / 467 条通过；Rust 全工作区 92 条通过、1 条联网校时 ignored）。`node scripts/selftest.mjs` 28/28 一致。`pnpm tauri build` 产出 0.7.1 NSIS 安装版与免安装 EXE；`tools/release-check.ps1 -IsolatedProfile -SandboxRoot $env:APPDATA` 在真实 AppData 通过 31 项。本轮未重跑真窗口 smoke / io-check / tray-check / ui-shots（界面与交互未改）。

### Windows x64 0.7.1 发布版

`pnpm tauri build` 生成 Windows x64 NSIS 安装版和免安装版，两份文件的产品版本均为 0.7.1，均未签名。`tools/release-check.ps1` 以 `-IsolatedProfile -SandboxRoot $env:APPDATA` 在真实 AppData（确认无现有库）通过 31 项。

| 本地文件 | 字节 | SHA-256 |
| --- | ---: | --- |
| `LocalOTP_0.7.1_x64-setup.exe` | 2,129,272 | `9b895b15cceadb5a900a3ea3b6e976801c39a7fdc757d22711e7acda87cf7ac7` |
| `LocalOTP_0.7.1_x64-portable.exe` | 4,029,952 | `d1c6a588e2d1586c2748fcdbc92f6b660b8b8ef1e20b8e97bfb224a1e9a79eea` |

本地交付目录：`LocalOTP-releases/0.7.1/`（含 `SHA256SUMS.txt`）。安装/卸载向导、覆盖升级、SmartScreen 与真人读屏仍待现场人工验收。

**已于 2026-12-17 发布 v0.7.1：tag `v0.7.1` + GitHub Release，产物为 Windows x86_64 的 NSIS 安装版、免安装 EXE 与 `SHA256SUMS.txt`；两份 EXE 均未签名。**

## [0.7.0] — 2026-11-29

本版把 0.6.3 之后的首存与账号管理瘦身转为正式版本：首次保存直接由 Windows 账户保护，应用锁按需开启，本机自动备份随库更新。版本号在 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 与 `src-tauri/Cargo.lock` 四处同步为 `0.7.0`；`.lotp` 格式、`VAULT_VERSION=1`、scrypt / AES-GCM 参数与普通写入语义未改。

### 日常操作精简

- 账号按置顶及名称固定排列。点取验证码在条目内反馈，复制不再写入保管库和自动备份。
- 选择本地文件自动识别二维码图片、Aegis JSON 或迁移链接 TXT，也可直接粘贴迁移链接。选取账号后确认导入。
- 宽屏单条结果让验证码与倒计时靠近。改名时显示已有账号标识，更改密钥或出码参数时显示预览。多个无名账号使用稳定编号。
- 校时设置直接显示当前时基。备份页区分本机自动备份与换机导出。

### 功能与改进

- 首次保存后直接取码，Windows 账户保护本地数据。应用锁可从设置开启。
- 关闭应用锁后的提示明确给出 `vault.escape.lotp` 与关闭时点的主口令，便于设备保护失效时自救。
- 宽屏恢复双列大码，窄窗和单条结果使用单列。设置密钥可先保存再补名称，带账号信息的链接自动填写名称和参数。
- 账号详情并入编辑。设置首屏聚焦应用锁、备份和校时，常用偏好即时保存。备份页直接展示本机备份状态和换机操作。
- 自动创建并更新加密本机副本，主库无法读取时可在启动页确认恢复。
- 首次保存、重开、解锁与睡眠恢复时后台对表，核对换码边界后再复制。

验证：`pnpm verify` 退出码 0（泄密扫描 210 个文件；`tsc --noEmit` 与 `vite build` 通过；前端 28 个测试文件 / 466 条通过；Rust 全工作区 92 条通过、1 条联网校时 ignored）。`node scripts/selftest.mjs` 28/28 一致。隔离库真窗口冒烟全部通过，覆盖首次保存、重启取码、应用锁、本机备份与主库损坏后恢复；`tools/io-check.ps1` 失败 0 项；`tools/tray-check.ps1` 的托盘/自启/热键检查全部通过；`tools/ui-shots.ps1` 的截图与布局断言通过。

### Windows x64 0.7.0 发布版

`pnpm tauri build` 生成 Windows x64 NSIS 安装版和免安装版，两份文件的产品版本均为 0.7.0，均未签名。`tools/release-check.ps1` 以 `-IsolatedProfile -SandboxRoot $env:APPDATA` 在真实 AppData（确认无现有库）通过 31 项；默认 junction 模式在本机 Windows 11 26300 下会把 `MoveFile` 报成 path not found，属验收环境限制，脚本头注与失败诊断已记录。

| 本地文件 | 字节 | SHA-256 |
| --- | ---: | --- |
| `LocalOTP_0.7.0_x64-setup.exe` | 2,128,951 | `ed395e338321faf797e90dd0474789f1a1fea865b83f34d5ddfbf0f374a2eee1` |
| `LocalOTP_0.7.0_x64-portable.exe` | 4,028,928 | `64d917ad8ca0cb76eeff69c477cbebdff7f260f017574aae4f8c72abee7a309d` |

本地交付目录：`LocalOTP-releases/0.7.0/`（含 `SHA256SUMS.txt`）。安装/卸载向导、覆盖升级、SmartScreen 与真人读屏仍待现场人工验收。

**已于 2026-11-29 发布 v0.7.0：tag `v0.7.0` + GitHub Release，产物为 Windows x86_64 的 NSIS 安装版、免安装 EXE 与 `SHA256SUMS.txt`；两份 EXE 均未签名。**

## [0.6.3] — 2026-11-26（Windows x64 本地候选版）

- 首次建立设备保护库时，在快照准备好后由用户主动打开保存框。仅在写入和关闭文件成功后切换设备保护。取消保存可以保留已经建立的主口令库。
- 设备保护库打不开时，锁屏根据后端状态提示是否检测到结构完整的口令副本，并提供自救指引。空库发现打不开的旧设备密钥时，提示建库或恢复时会将旧密钥隔离保留。关闭应用锁后提示副本保存的时点和所需口令。
- 原生另存成功后显示用户实际选择的文件名。复制验证码后显示服务与账号名，验证码临期时单独提示刷新时间。

`pnpm tauri build` 生成 Windows x64 NSIS 安装版和免安装版，两份文件的产品版本均为 0.6.3，均未签名。NSIS 归档完整性检查通过。GitHub Release 仍为 `v0.5.0`。

| 本地文件 | 字节 | SHA-256 |
| --- | ---: | --- |
| `LocalOTP_0.6.3_x64-setup.exe` | 2,120,706 | `90719e237a5cf594096c2a0bf7cee12d90058381bc895aa0a3b55b9f701b6a96` |
| `LocalOTP_0.6.3_x64-portable.exe` | 4,001,280 | `f61847a5dac0c76c46402280678cfeea6e6edfd0573c03d8cb3b7784bd27fbd6` |

`pnpm verify` 通过，前端 484 项、Rust 85 项通过，按既有配置跳过 1 项联网校时。独立实现的 28 组公开向量均一致。

Windows 真窗口冒烟 128 项、导入导出 62 项通过。等待首份备份时上锁和真实关窗的探针分别通过 8 项和 7 项，重启后都用原口令打开已保存账号。界面检查生成 20 张截图，覆盖 390 × 640 下的首存、选择保存位置和草稿写入故障提示。托盘和热键的 29 项检查通过，按隔离测试约定跳过自启注册表写入。

免安装程序和 NSIS 提取程序均通过 30 项正式构建检查，涵盖满档 scrypt、重启后取码、二维码导入和模拟设备保护失效。免安装版实时复验共通过 32 项，包括用原生 Windows 保存框改名落盘、实际文件名反馈，以及取消普通备份时保持备份时间和当前解锁状态。用公开测试数据验证关锁副本，再从空库首页用首份快照恢复，两份文件分别恢复各自时点的数据。原设备库、设备密钥和导入用快照的哈希保持一致。两份 EXE 和校验清单保存在本地交付目录 `LocalOTP-releases/0.6.3/`。

安装和卸载向导、覆盖升级、SmartScreen 及真人读屏仍待现场验收。两份 EXE 均未签名。

### 2026-11-26 首批修复与首启闸门（历史记录，未单独打包）

`01bac88` 与 `58c2ae1` 在 0.6.2 的两份 EXE 打包后提交，当时四份版本清单仍为 `0.6.2`。`VAULT_VERSION`、LOTP1 布局、scrypt / AES-GCM 参数与普通写入的 `write_atomic` 语义保持原样。本节保留当时的验收范围。

#### 新增：这台机器的第一个免口令库不再能静默建成

- **强制备份闸门**：桌面壳 + 还没有库 + 默认免口令时，任何一次显式交候选（〔加入保管库〕/〔保存设置〕/导入并入）都不再直接落盘，而是先弹一张硬确认模态（Esc 与点遮罩都不算回答，三个出口：先不建库 / 改用主口令 / 设口令并导出第一份备份）。顺序本身就是保证：① 用主口令建**口令库** → ② 读它的完整字节 → ③ 只有确认落盘（`'saved'`，下载兜底的 `'requested'` 不算）才算拿到逃生凭证 → ④ 才切换成免口令。任何一步取消、失败、被中途上锁，库都停在口令模式，盘上不存在"未备份的免口令库"这个时刻，因此不需要回滚、也没有新增 IPC。判据与文案分叉抽成纯函数 `src/device-init-gate.ts`，编排在 `src/app.ts:1188-1272`。
- **草稿自动保存收紧**：`canSaveDraft` 去掉 `|| model.protection === 'device'`（`src/app.ts:2121`）—— "敲第一个字"不会再顺着草稿写入器把这台机器的第一个免口令库静默建起来。没建库时表单下方直说"点〔加入保管库〕会先要求导出一份带口令的备份，之后草稿才会自动保存"。
- **逃生副本 `vault.escape.lotp`**：每次「关闭应用锁」成功时，把关闭前那一刻的口令版主库**原字节**（不重加密、不换 salt/iv）覆盖发布到这个固定名（`src-tauri/crates/lotp-store/src/store.rs:586-589`）。它与 `vault.lotp.bak` 是两个不互相兼任的角色：`.bak` 每次写入都轮换、活不过第一次成功写入，当不了逃生件；逃生件只在关闭路径刷新，`write_atomic` 永不触碰。发布失败是**硬报错**，与 `.bak` 同一失败域 —— 宁可让这次关闭整体失败并保持口令保护，也绝不静默产出一个"用户以为有逃生件、其实没有"的设备库。主库回到口令保护时随 sidecar 一并清除。

#### 修复

- **录入草稿坏值不再炸整库**：`accountDraft` 类型不符过去直接 `errors.push('录入草稿格式异常')`，把整库判成 corrupt，用户因此打不开自己的账号。现在按同文件里 `recoveryHintAckedAt` 脏值补 null 的同款口径降级 —— 整条丢弃 + 记一条固定 notice（`src/core/schema.ts:327-338`），文案不含字段名、值与长度（草稿里的 `secret` / `recoveryCodes` 可能就是凭据本体）。显式 `null` 视同"没有草稿"、静默丢弃（本应用清除草稿走删键）。**不设长度阈值**：全仓对所有文本字段都没有上限，密钥框允许直接粘 `otpauth://` 链接，任何长度闸门都会把真数据当坏值丢。**条目级红线不动**：坏条目仍整库拒绝，打不开的库不产出 notice。降级提示经 `src/load-notices.ts` 这个唯一接缝，由 `src/platform.ts:177` 在读盘路径采集、`src/app.ts` 在解锁成功 / 首启 / 快照恢复三处只走非阻塞 toast。顺带修掉 `validatePayload` 头注里"UI 层据此提供跳过坏条目继续打开的选项"这句从不存在的话。
- **"保存中"不再冒充"保存失败"，存稿模态不再锁死上锁**：旧的 `persist` 把"没有会话负载（真失败）"与"已有一次写在跑 / 在改密 / 在恢复（忙）"一起返回 false，草稿写入器于是只会报"保存失败"并留一个手动重试按钮，而 `#draft-lock-pending` 那张模态能把空闲锁、失焦锁、托盘与 `Ctrl+L` 三条路一起变成 no-op —— 想锁都锁不上。现在分三态 `'saved' | 'busy' | 'failed'`（分类判定外提成纯函数 `src/persist-busy.ts`，两条早退的顺序与提示口径逐字保留），忙由写入器以 300ms 短延迟自动重试、打满 3 次才降级；状态行多一条"这台机器正忙（有保存在跑），草稿会自动重试…"（`src/draft-writer.ts`）。另加两条承重修复：防抖 timer 与忙等待 timer **分家**（共用一条时，忙等途中一次按键会 clearTimeout 吞掉睡眠 ⇒ 那条 Promise 永不 settle ⇒ 之后每次 flush 复用同一具死 Promise，而退出流程正是 `await flushAccountDraft()`，应用退不出去），以及模态上补常驻逃生口〔丢弃草稿并立即上锁〕（只做本地放弃，锁语义不放松）。
- **上锁不再把一个仍然有效的验证码留在隐藏 DOM 里**：`showView('locked')` 只把 `#stage` 置 hidden、不重绘，`refreshCodes()` 在非 app 视图又直接早退，于是 `#entries` 里上一帧的 `[data-code]` 文字仍在 —— 锁屏挡住了肉眼，没挡住 devtools 与渲染进程内存读取。`doLock` 现在在落锁屏前就地擦成遮码串（`src/lock-scrub.ts`，该常量此前在 `src/app.ts` 内联五处）。
- **解不开的 `vault.device` 不再把首启钉死**：从别的机器/账户拷来库目录（DPAPI 只认原账户）或首次建库中途被打断时，磁盘上没有任何已提交的库，但旧的 `status()` 仍冒错 → `init` / `init_device` 同样被挡 → 屏幕上只剩"请使用便携备份恢复"，而此时压根没有库可恢复。现在这条降级成状态字段 `orphan_device_key`（`store.rs:259-278`），`state` 仍是 `absent`，`create_vault` 把解不开的 sidecar **改名隔离**成 `vault.device.orphan-<pid>-<seq>-<nonce>.lotp` 保留字节供人工取回（不是删除，`store.rs:630`）；隔离动作本身失败则整次建库报错、目录原状。可解 sidecar 的既有行为逐字节不变。

#### 当时尚未接上的事项

以下记录针对首批提交，当前候选版状态见上面的 0.6.3 小节。

- `Status.escape_available` 与 `Status.orphan_device_key` **只在 Rust 侧如实报告**：`src/core/vault.ts` 的 `VaultStatus` 与 `src/platform.ts:104` 的 `RustStatus` 都还没有这两个字段，`tests/vault.test.ts` 末尾用负向断言钉着这个缺口。后果是界面此刻既不知道"这台机器还有没有第二条路"，孤儿 sidecar 被改名隔离、首启悄悄重建成空库这件事**对用户仍是静默的**。
- `58c2ae1` 在 README 说明了 `vault.escape.lotp` 的来源。当时设置里关闭应用锁后的提示仍只说「应用锁已关闭，下次将自动打开」，手工恢复步骤也只写在保管层注释中。
- `escape_available = true` 只代表逃生件**结构自洽**（头部解析通过、声明为口令保护），不等于解得开：GCM 标签要到 open 才校验，且它依赖关闭应用锁那一刻的主口令。UI 与文档都不许把它说成"可以恢复"。
- 逃生件固定在"关闭那一刻"，之后的增删不在里面；纯设备保护出生、从未开过应用锁的库从来没有口令存在过，数学上不存在逃生件 —— 唯一出路仍是便携快照导出。
- 真窗口脚本（smoke / io-check / tray-check / ui-shots / release-check）与 `pnpm tauri build` 本轮**未重跑**（本轮工作环境不执行 `tools/` 下的 `.ps1`）；两张新模态（`.draft-lock-cover` 的两枚按钮、`.device-gate-cover`）都不在 `tools/ui-shots.ps1` 的几何断言范围内 ⇒ 窄窗观感未自动验证。
- **已知冲突（按实读代码得出的预判，未实测，别当已验证）**：脚本会在"还没有库"的状态点〔加入保管库〕—— `tools/smoke.ps1:373`、`tools/io-check.ps1:525`、`tools/tray-check.ps1:487`、`tools/ui-shots.ps1:296`、`tools/release-check.ps1:178`，而这条路本轮起必先弹强制备份闸门（body-append 的 `<dialog class="device-gate-cover">`，**不带 `.dialog` 类**，脚本现有的 `.dialog` 选择器取不到它，多半表现为"等不到预期变化"而不是干净报错）。`tools/smoke.ps1:355-359` 的 2.1–2.3 段还依赖"空库时敲第一个字就能自动存草稿"（`__failNextVaultInitForTest` + 状态行「已保存在本机」），而 `canSaveDraft` 现在要求库里已有 `vaultExists`（`src/app.ts:2121`）。重跑前得先同步断言并补上驱动闸门的步骤 —— `grep -c -E "draft-lock-pending|draft-lock-cover|device-gate-cover|device-init-gate" tools/*.ps1` 对全部 11 个脚本都是 0 命中（本轮实跑）。
- `src-tauri/crates/lotp-store/src/store.rs` 普通写入路径、`.bak` 双发布语义、信封格式与 `VAULT_VERSION` 未动；本轮 Rust 侧新增的只有逃生件发布、孤儿状态字段与隔离改名。

#### 验证（本轮实跑）

- `pwsh -NoProfile -Command '$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"; pnpm verify'` 退出码 0：环境自检通过，泄密扫描 202 个文件无可疑种子 / 无加密库文件 / 无绝对用户目录，`tsc --noEmit` 与 `vite build` 通过，前端 **29 个测试文件 / 487 条**通过，Rust 全工作区 **85 条通过、1 条 ignored**（联网校时；其中 `store_contract.rs` 39 条，含本轮新增的逃生件与孤儿 sidecar 用例）。
- `node scripts/selftest.mjs` 退出码 0：共 28 组公开向量，不一致 0 组（Rust 侧本轮动了保管层但没动算法，第二套实现照旧对拍）。
- 版本一致性（本轮实跑，node 直读四份清单）：`package.json` / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` 全部 `0.6.2`，`consistent: true` —— 本轮没升版本，也没重跑 `pnpm tauri build`，所以没有新产物可记 SHA-256。
- `git check-ignore -v vault.escape.lotp vault.device.orphan-1-2-aa.lotp vault.device.orphan-1-2-aa`：前两个命中 `.gitignore:8 *.lotp`，**第三个（不带 `.lotp` 后缀）不被忽略** —— 隔离副本命名里那个后缀是承重的，契约测试的 `orphan_copies()` 把前缀与后缀一起钉死。
- 全程未读写真实库目录、未运行 `tools/` 下任何脚本、未提交；测试种子只用 RFC 6238 附录 B / 4226 附录 D 公开常量与既有合成串。

## [0.6.2] — 2026-11-25（Windows x64 本地候选版）

> 本节的两份 EXE 是 2026-11-25 那次构建的产物，**不含上方 2026-11-26 工作区改动**；下面记录的校验值、条数与验收范围都只对那两份产物成立。

Windows 的默认构建与交付统一为安装版 EXE（NSIS）和免安装 EXE。两者共用同一套功能和本地保管库。

| 本地文件 | 字节 | SHA-256 |
| --- | ---: | --- |
| `LocalOTP_0.6.2_x64-setup.exe` | 2,116,684 | `be0765feb2792bb7cd96c782d5bbb6aaf6c156f96fd5032051dd3e5e2e7b4118` |
| `LocalOTP_0.6.2_x64-portable.exe` | 3,997,696 | `e8fe31432823f5bcdec60aedf623cdc2f0e2a0a35b9a90c766b22730c63c6532` |

两份 EXE 的产品版本均为 0.6.2，均未签名。`pnpm verify` 通过，前端 410 项、Rust 74 项通过，1 项联网校时测试按配置跳过。独立实现对拍的 28 组 RFC 向量全部匹配。免安装版和从 NSIS 安装包提取的程序分别通过 22 项正式构建检查，覆盖加密保存、退出重开和二维码导入。本轮未在日常 Windows 账户运行安装或卸载向导。

## [0.6.1] — 2026-11-25（Windows x64 本地候选版）

- 左上角、锁屏、任务栏和安装向导使用同一套表盘钥匙图标。精简首次引导、设置与备份说明。草稿、恢复码和明文导出提示保留在相关操作旁。
- README 增加 Windows 安装包选择和首次使用步骤，配图与本地版一致。按项目既有的 MIT 声明补全根目录许可证和包元数据，新增私下反馈安全问题的说明。
- 使用 `pnpm tauri build` 生成以下文件。三项均未签名。中文 MSI 的产品版本为 0.6.1，沿用 0.5.0 的升级标识。真实用户环境中的安装向导与覆盖升级仍待人工验证。

| 本地文件 | 字节 | SHA-256 |
| --- | ---: | --- |
| `LocalOTP_0.6.1_x64-setup.exe` | 2,117,203 | `f490812ea09a2b3c979e083547f6110bcb1bf6d974864be8da2f450a0ff50136` |
| `LocalOTP_0.6.1_x64_zh-CN.msi` | 2,772,992 | `de7b15a40a3e4d380fa68437e062fdf414bbb398f8d8786249cfb6c28621671f` |
| `LocalOTP_0.6.1_x64-portable.exe` | 3,997,696 | `dfbff26c42cc9c74b321010a963ac940ea4df371cec6e1437a6d184044510924` |

`pnpm verify` 通过。前端 410 项、Rust 74 项通过，按既有配置跳过 1 项联网校时测试。独立实现对拍 28 组公开向量，结果全部一致。界面在 320、390、720、1040 像素四种宽度完成检查。

关闭开发服务器后，分别运行免安装 EXE 和从中文 MSI 中提取的程序，两者的正式构建验收均通过 22 项，包括加密保存、重启后读取以及二维码导入。

Windows 真窗口冒烟通过 117 项，导入导出通过 62 项。错口令用例现在等待解锁操作返回结果，避免在慢速设备上抢先重试。托盘、完整截图和恢复流程的专项脚本上次真窗口验收为 0.6.0。

## [0.6.0] — 2026-11-25（本地开发版）

- Windows 默认以当前用户的 DPAPI 凭据保护加密库。账号和设置写入后可以直接重开，已有主口令库保留保护方式。设置中可主动开启或验证原口令关闭应用锁。
- 新账号录入支持加密草稿。退出后继续填写，确认后才加入列表，主动放弃会清除当前草稿。
- 桌面和手机宽度使用同一套三步新手指引，可跳过，也可在设置中重看。设备保护模式导出完整快照时单独设置备份口令，方便在另一台电脑恢复。

#### 改进

- 首次打开时，首页说明添加账号后即可获取登录验证码。列表中的账号名增大到 14px，方便区分同一服务的多个账号。详情页将实时倒计时和验证码复制操作集中到大码旁。
- 导入时先选二维码图片、Aegis 备份或 Google 验证器迁移链接，格式说明随操作出现。首次设置主口令时突出找回与恢复限制，跨应用导出时在确认处提示恢复码的备份方式。

#### 修复

- 更换主口令期间连续点击只会提交一次。此时关闭窗口会等换密结束，失焦上锁会先遮住内容，并在锁屏提示应使用哪个口令。
- 已开启应用锁与失焦锁定时，关窗藏入托盘会触发锁定，包括 WebView 没有发出失焦通知的情况。未开启应用锁的设备库可照常从托盘唤回。
- 首次保存草稿后，备份中心立即提供完整快照导出。保存失败会保留当前输入，正常关窗或从托盘退出会先等未写完的草稿。
- 窗口刚切换到双栏时，较长的验证码或遮码可能把剩余秒数挤出右侧。时间轨现在会随可用宽度缩短，必要时与秒数一起换行。
- Windows 首次启动可直接从完整 `.lotp` 快照恢复账号和恢复码。新库采用默认设置；已有库保留本机设置和当前主口令，并在替换前说明会覆盖的条目数量。
- 编辑条目默认收起已有密钥与恢复码，改名时保留原值。查看或替换可分别操作，编辑预览遵守列表的遮码选择。
- 首次设置主口令时明确说明恢复快照仍需快照原口令。列表的「更多操作」按钮补全三点图标。

## [0.5.0] — 2026-11-25（仅 Windows x86_64）

本版在方向 C「大码双栏」基础上，将桌面端改为**首次实际保存即建立加密保管库**，并新增条目恢复码、极简主界面与设置内备份迁移。`package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 与 `src-tauri/Cargo.lock` 均保持 `0.5.0`。算法、KDF、AES-GCM、LOTP1 布局、`VAULT_VERSION=1` 与普通更新的 `write_atomic` 语义未改；首次建库另加并发互斥与不覆盖发布。**已于 2026-11-25 发布 v0.5.0：tag `v0.5.0` + GitHub Release，产物仅 Windows x86_64（NSIS / 中文 MSI / 免安装 exe），三项 Authenticode 均 `NotSigned`。**

### 新增：首次保存即加密与恢复码保管

- 桌面端无库时启动直接进入零预置空列表，不先弹主口令。首个实际改变条目的动作（添加、编辑、导入确认）先构造完整候选负载，再打开极简「设置主口令」对话框；取消返回原草稿且不建库，失败不转内存、不虚报成功。确认后用候选 payload 调用 `vault.init`，建库即解锁，不再额外 `unlock()`。已有库启动仍先显示解锁屏。浏览器模式仍只是明确标注的内存演示。
- `TotpEntry` 新增可选 `recoveryCodes?: string`，旧库字段缺席即保持缺席，`VAULT_VERSION` 保持 1。恢复码一行一个，仅去首尾空白与空行，保留大小写、内部空格和重复项；只随主库加密，不进日志、搜索、列表、复制链接或跨应用导出，详情最多显示数量。Aegis、Google 迁移与 otpauth 导出明确排除恢复码，完整加密 `.lotp` 快照保留。
- **兼容边界**：旧版应用降级读写新库时会丢弃 `recoveryCodes`；由于版本号保持 1，无法承诺旧版写回无损。恢复码不是主口令恢复码，不能用来解开 `vault.lotp`；跨应用导出也不含恢复码，不能当作完整迁移。

### 修复：首次建库并发与临时文件隔离

- 编辑表单的 `textarea` 初值改为写入 `value/defaultValue`；此前 `setAttribute('value', …)` 会让重开编辑框时的密钥/恢复码显示为空，掩盖重启持久化结果。
- 首次建库增加按规范化库文件绝对路径的进程级互斥；每次使用进程号、原子计数与随机 nonce 生成唯一临时文件，并以 `create_new(true)` 独占创建。
- 发布改为同文件系统 `hard_link(tmp, target)` 原子不覆盖；目标已存在或硬链接不受支持时失败关闭，不回退覆盖式 `rename`。RAII 只清理本次创建的临时文件。普通更新的既有 `write_atomic` 语义未改。

### 改进：主界面与设置精简

- 主界面删除计数、离线小字、页脚备份与未设防长说明；空库只留「库里还没有条目」和添加按钮。备份与迁移移到设置，异常时基只在主界面显示一条可点击短提示，重新对表与 ±1s 收进设置。
- 添加/编辑表单只留名称、账号、密钥、恢复码；算法、位数、周期、起点与备注收进详情「高级参数」。
- 详情恢复码卡新增「查看 / 编辑恢复码」入口，打开编辑表单并直接聚焦恢复码框；390px 下页脚动作、更多按钮与弹窗关闭按钮的触控命中区至少 44px，视觉尺寸保持 C 原型。
- 浏览器模式移除「启用加密保管」入口与文案，添加/设置/备份中心统一明确「不加密、不落盘」；首次主口令取消返回后预览定时器显式重启。io-check 的 CDP 接收增加 60 秒超时，避免验收脚本无限挂起。

### 改版：方向 C「大码双栏」

- 表现层采用纸白、深墨、深青的 C 原型方向：顶栏保留品牌、搜索、锁/设置图标与圆形添加入口；主列表是无卡片背景的顶部分隔双栏，宽窗码字 43px、≤760px 单列 39px，大码与秒数/小进度轨同排。点大码直接复制。
- 更多菜单收纳详情、编辑、复制链接、删除，保留原生按钮与完整键盘路径；条目详情从内联抽屉改成独立模态，仍保留密钥显隐、备注、参数、复制与置顶/编辑/删除。详情置顶只原位更新按钮状态，不再重绘模态。
- 顶栏 tab 删除，条目页与备份中心改为普通 region；进入备份与返回列表分别主动聚焦页面标题。遮罩移到内容流末尾的页脚并与文字共同渲染。备份中心保留三种导入与三种导出，加密通道为主行动，迁移链接/明文出口收进「更多」。
- 设置按安全、外观、校时、桌面壳、加密保管分组；锁定前同步停止预览、清空模态/焦点栈并解除 inert，锁定屏按居中轻量样式展示。
- 方向 C 改版轮自身不新增群组/分组能力；随后 0.5.0 实现轮新增 `recoveryCodes` 字段。真窗口脚本已迁移稳定 ID，并补上详情截图/冒烟前先关闭详情的时序、43/39px 与双列/单列断言、菜单与页面焦点断言。
- 复审收口：未设防页脚不再显示「数据保存在本机」；浏览器无校时通道时不显示死路「重新对表」按钮；泄密闸门负向测试显式 pipe 子进程 stderr，预期失败夹具不再污染 `pnpm verify` 输出，断言与退出码检查保持不变。

### 改进：备份闭环与首次使用引导（2026-11-25 用户级体验轮）

- **完整 .lotp 快照一键导出 / 从快照恢复**：备份中心新增「导出加密快照…」「从快照恢复…」；`vault_snapshot` 原样读出密文字节，`vault_restore_snapshot` 落到唯一临时目录、用快照自己的主口令解开（不碰当前库，用完即删）。前端按有无库走 `vault.init`（空库用快照口令建库）或 `vault.write`（已有库保留当前口令、只替换条目内容，自动留 .bak）。恢复码只在这份快照里，Aegis / 迁移 / otpauth 出口仍排除。
- **落盘三态扩展到二进制**：`src/save.ts` 新增 `saveBinaryFile`，与文本共用 `saveAny` 的三态判定；只有原生 picker `close()` 成功才说「已保存」。新增 3 条单测钉住 bytes 写入、取消与下载兜底。
- **备份状态提醒**：`platform.backupStamp()/markBackup()` 用本机 localStorage 记时间（只作提示，不随库迁移、不参与加密）；导出 `saved` 自动记，下载兜底给「标记为已备份」手动入口，绝不谎报落盘。
- **首次使用一次性说清**：添加表单副标题预告「第一次保存会设主口令（无法找回）」与「默认失焦即锁」；主口令框写明不可逆、只能靠完整 .lotp 快照恢复、建议长口令；校时提示改成用户语言并说明会向 NTP 发一次查询、不影响出码；解锁屏去掉 `scrypt N=...`，设置里收进「加密参数（诊断）」折叠。
- **出码主路径**：详情顶部放当前码 + 剩余秒数 + 复制（与列表同一刷新源）；单条目时宽窗不再双栏留白；textarea 与预览码卡收紧、恢复码框默认更矮；空库隐藏无意义的「遮住」。
- **验证**：`pnpm verify` 全绿（前端 22 文件 399 条、Rust 全工作区 67 通过 1 ignored、泄密扫描 185 文件、tsc + vite build），`selftest.mjs` 28/28。真窗口 dev 实例（临时库 + CDP）复验：首屏/表单/主口令文案、详情码、单条目单列（946px）、备份中心四个入口；`vault_snapshot` 932 字节且头部 `LOTP1`；正确口令解出 1 条目、错口令 `bad-key / 主口令不正确`；用内存 shim 走通导出（toast「已保存」+ 状态行更新）与恢复（错口令被拒、正确口令恢复成功 + .bak 提示）；`showSaveFilePicker` 在真机 WebView2 实测为 `function`。
- **未覆盖**：原生保存/文件选择对话框的真实外观与取消、把 `vault.lotp` 落到真实外部介质、真实 Aegis 互测、手机对码、托盘/自启/热键等 OS 级项仍按既有盲区保留；本次「恢复」用内存 File shim 顶替原生选框，未验真机文件对话框。

### 修复：文档口径与交叉引用（2026-11-25）

- `AGENTS.md` 一句话现状从 0.4.0 更新到 0.5.0 实况：首次实际保存即建库、方向 C 大码双栏、恢复码边界、已提交已推送（当时尚未打 tag / 未发布）；删去已被实现取代的「首启未设防会话」「主口令在设置面板启用」「晨光纸白」。
- `HANDOFF.md` / `CHANGELOG.md` 的「0.5.0 未提交、未推送」改为与 git 事实一致：`346112b` 实现轮与两笔 README 提交已推送到 `main`/`origin/main`（`66994e5`），当时尚未打 tag、未产出正式发布安装包。两者「本轮未执行提交/推送」的措辞限定为文档收口轮。
- 修正四处悬空引用：`AGENTS.md` 的 `README §2/§6/§11`、`HANDOFF.md` 的 `README §9` 与「README §6 的 workflow scope 完整说明」（该节已随 README 重写移除，口径以 HANDOFF 本节为准）；README 的 CI badge 文件名 `verify.yml` → `ci.yml`。`HANDOFF.md`「0.3.0 未解决清单」属原样存档，其中的 `README §2.1` 不改。
- `AGENTS.md` 结构不变量一条改为与代码一致：core 不 import 平台模块，但平台能力经 `globalThis` 可选探测、时钟允许 `Date.now()` 缺省；明确标出 `core/hotp.ts:91` 对 WebCrypto `subtle` 的硬依赖是手机端复用前待解决的注入口。版本号由三处改为四处（含 `Cargo.lock`），并注明自动同步校验尚未实现；`pnpm verify` 的注释补齐 `check:env` 与 `vite build`。
- **纯文档改动**：不碰 `src/`、`src-tauri/`、算法、KDF、数据格式与版本号。

### 验证

**2026-11-25 文档收口复跑：**

- `pwsh -NoProfile -Command '$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"; pnpm verify'` 退出码 0：环境自检通过，泄密扫描 162 文件，22 个前端测试文件 / 396 条通过，Rust 全工作区 67 条通过且 1 条 ignored，`tsc` 与 `vite build` 通过。
- `node scripts/selftest.mjs` 退出码 0：共 28 组向量，不一致 0 组。
- 版本一致性检查输出 `package/tauri/cargo/lock` 均为 `0.5.0`，`consistent: true`。

**0.5.0 实现轮既有实跑记录（本轮未重跑）：**

- `tools/smoke.ps1`：首次取消/短口令/不一致/失败/成功、两次真实进程重启、恢复码持久化、时基操作全部通过。
- `tools/io-check.ps1` 失败 0 项；`tools/tray-check.ps1` 全部通过；`tools/ui-shots.ps1` 16 张截图、几何与 44px 触控命中区断言通过。
- `pnpm tauri build` 产出 0.5.0 NSIS 1.98 MiB / 中文 MSI 2.61 MiB；`tools/release-check.ps1` 正式产物全段通过。

### 0.5.0 发布状态与已知边界（2026-11-25）

- 四处版本号与锁文件均保持 0.5.0；依赖版本未升级。已打 tag `v0.5.0` 并创建 GitHub Release，仅挂 Windows x86_64 三项产物。
- **发布轮实跑证据**：`pnpm tauri build` 产出 NSIS `LocalOTP_0.5.0_x64-setup.exe`（2,085,787 字节）、中文 MSI `LocalOTP_0.5.0_x64_zh-CN.msi`（2,740,224 字节）、免安装 `LocalOTP_0.5.0_x64-portable.exe`（3,934,208 字节）；三项 Authenticode 均 `NotSigned`。SHA-256：setup `25c35fe8185cabf051a8c03247de3e73b2734d3d7ddd90b6dccd82fc674ba0c8`、MSI `146441ee31b96b801f984f96debeb9dee9fceda8f0322d60f06ce6f723f57f71`、portable `b7620f952dc8fd37d41d9bd92aec4443a479963c5dbce1ceb90b4b45ab2d84f3`。
- `tools/release-check.ps1` 全段通过：界面来自二进制内嵌资源、文件头 `LOTP1` 且 `log_n:17`（满档 scrypt）、正式 CSP 下二维码识别与并入、失焦锁与满档解锁。四套真窗口脚本重跑全绿：smoke（含 6.5 校时文案断言同步）、io-check 失败 0 项、tray-check 全段、ui-shots 13 张（含单条目单列断言同步）；两处断言改动均通过 pwsh 7 Parser 语法体检。推送触发的 CI `verify` 亦 success。
- **首次保存行为变化与恢复码边界**：跨应用导出不含恢复码，完整加密 `.lotp` 快照才是无损备份；旧版降级写回可能丢失 `recoveryCodes`。本版新增「导出加密快照… / 从快照恢复…」，恢复码只随完整快照。
- **仍然开放**：原生 OS 人工验收项（原生文件对话框外观与取消、真实重启自启、托盘菜单点击、热键被占用、隐藏 timer、实拍二维码、真实 Aegis 互测与手机对码）与用 0.4.0 旧版二进制做一次新库降级读写确认；三项产物未做代码签名；平台仅 Windows，macOS / Android / iOS 未发布。

0.4.0 发版之后的一轮**纯重构**：不改行为、不改算法、不改数据格式、不改版本号、不加依赖、不碰 Rust。目的是把两处近乎逐字重复的实现收成一处，让以后改动只需要动一个地方。

### 改进：重复实现收敛

- **原生文件选择器抽到 `src/filepick.ts`**（`6539c14`）：导入 Aegis 文件、导入迁移文本、导入二维码图片三处共用同一个 `pickFilesNative(gate, accept, multiple)` 脚手架 —— 隐形 input → 抑制失焦锁闸门 → change/cancel 兑现 → 必然撤销闸门 → 移除 input。闸门实例仍由 `app.ts` 持唯一一枚（与保存对话框共用同一个计数器），模块不自建闸门，避免两处计数交错。`click()` 同步抛错时按「选不了文件」如实回报，而不是把闸门悬在半开 —— 半开的闸门意味着失焦锁被永久抑制，比选不了文件糟得多。`app.ts` 净减约 40 行。
- **步内秒数只算一次**（`2752e1d`）：`src/core/totp.ts` 里 `secondsRemaining()` 与 `periodProgress()` 原本各自重算一遍「本步已过多少秒」，现在共用私有 `inStepSeconds()`；`assertPeriod` 的校验也集中到这一处，两个公开函数共用。
- **Base32 查表改无原型对象**（`f6899e1`）：`src/core/base32.ts` 的 `LOOKUP` 改用 `Object.create(null)`，解码热路径逐字符命中它时切掉原型链查找，顺带杜绝「`toString` / `constructor` 之类键被当成合法字符值」的隐患。
- **刷新路径每帧每条目只算一次剩余秒数**（`583e3ac`）：`refreshCodes()` 原来在三个分支里各算一遍 `secondsRemaining`，现在每条目每帧算一次；`BigInt(step)` 也只转一次（原来每个分支各转一次）。
- **复制提示语收成一处**（`ea60cea`）：新增 `clipboardClearMs()`（剪贴板自动清除设置，未设防会话按全局默认 15 秒）与 `copiedToast(subject, res)`，出码 / `otpauth://` 链接 / 迁移链接三处复制共用 —— 失败口径与「N 秒后自动清除剪贴板 / 不会自动清除」的措辞统一，不会再改一处漏两处。

### 验证

- 泄密扫描全仓通过（162 个文件，无可疑种子 / 无加密库文件 / 无绝对用户目录）。
- `tsc --noEmit` 0 错；前端测试 21 个文件 381 条全过；`vite build` 通过（index js 165.31 kB / gzip 60.45 kB）。
- `node scripts/selftest.mjs` 28 组官方向量对拍，不一致 0 组（第二套独立实现，Rust 侧本轮零改动，由 CI 的 Windows 作业覆盖）。
- 真窗口脚本（smoke / io-check / tray-check / release-check）与正式构建本轮未重跑 —— 这批只改了前端内部结构，但 0.4.0 的原生 OS 人工验收项仍按 0.4.0 段的清单保留。

## [0.4.0] — 2026-11-24

本版纳入 v1.1 第 2/3/4 项（二维码图片识别、托盘+自启+全局热键、恢复码缺口提醒），并完成 0.4.0 的 UI 现代化、桌面风险收口与 Windows 安装器品牌化。**当前状态：自动闸门与正式构建全部通过，已具备发版条件；原生 OS 人工验收项仍按下方清单保留。** `pnpm verify`、tray-check、smoke、io-check、release-check 均在当前工作区实跑通过；0.4.0 NSIS、中文 MSI 与免安装 exe 已由 `pnpm tauri build` 产出。本批不做手机端。

### 新增：0.4.0 界面与可访问性

- 导入选择器三张来源卡改为原生 `button`，键盘可达；补齐 tabs、`aria-expanded`、`aria-pressed`、`role=alert`、表单 `label[for]` 与对话框 `aria-modal` 等语义。
- 模态框焦点管理：打开时移入焦点、Tab/Shift+Tab 循环、背景 `inert`、关闭归还焦点，嵌套关闭回退到上一层。
- 空库首屏增加「添加 / 导入 / 启用加密」三步引导与两个主行动，仍保持零预置条目、零示例种子。
- 主列表与锁屏不再常驻绝对路径；锁屏改为可折叠诊断行，备份中心与设置面板提供库路径及复制按钮。
- 新增纯函数模块 `src/save.ts`、`src/autostart.ts`、`src/system-modal.ts` 与对应前端测试，把保存三态、自启重试和系统模态框失焦锁抑制从 UI 中拆出可测判定。
- 新增 `tools/ui-shots.ps1` 截图套件；2026-11-24 当前 HEAD 已重跑并产出 11 张截图，独立视觉评审/复审发现的两条 medium（原生密码显示控件重复、启用加密表单 Enter 提交）已修复并重新构建验证。

### 新增：0.4.0 品牌与 Windows 安装器

- `tools/make-icon.py` 改为单一母题生成器（纸白圆角方块、深青倒计时环、两条代码条，色值取自界面令牌），重画 `app-icon.png` 并重新生成应用图标与安装器图标。
- 新增 NSIS 页眉/侧栏位图与 WiX 横幅/对话框位图；NSIS 配置当前用户安装、简体中文/英文、开始菜单文件夹、安装/卸载图标与品牌页面。
- MSI 配置中文语言包 `wix_zh-CN.wxl`、品牌横幅/对话框、固定 UpgradeCode，并设置 `allowDowngrades=false`。
- 主窗口默认尺寸调整为 1040×820，最小 720×560；版式、焦点环、空态、路径区与对话框内滚随新尺寸收口。

### 新增：恢复码缺口提醒（v1.1 第 4 项）

GitHub 这类站点通常随 2FA 发放恢复码（备份码）——库里只有种子、没把恢复码另存一份，丢了种子就会被锁在账号门外。这条提醒把「去存恢复码」在两个入口说一句，非阻塞、可关闭、同一目标不重复轰炸；**出码主路径零改动**，不进 toast/横幅/抽屉/列表。

- **判定内核**：新增 `src/core/recoveryhint.ts`（纯字符串判定，零平台 API 零时钟零随机）。`RECOVERY_HINT_ISSUERS` 是小写 issuer 子串清单（github / gitlab / bitbucket / npm / google / microsoft / apple / amazon / aws / discord / cloudflare / stripe / binance / coinbase / kraken 初版），空 issuer 永不命中。它是**启发式**不是站点数据库：误报代价 = 一行提示，漏报 = 少提醒，改一行常量即修。
- **导入预览路径**：命中行在参数行尾附一句提示，注记区汇总一条「N 条来自通常随 2FA 发放恢复码的站点」；无新勾选项、无闸门。`planImport` 对命中候选把 `recoveryHintAckedAt` 预写为注入的 now —— **预览即送达**，并入后录入表单不再重复。
- **录入/编辑表单路径**：issuer 字段正下方渲染非阻塞提示行（匹配源 = issuer 输入框值 ∪ otpauth 链接解析出的 issuer），带「知道了，不再提醒」linklike 按钮；保存时点过才写 ack，未点保持 null —— 提示只会在用户主动打开的编辑表单里复现。已 ack 的条目不再显示。
- **schema 向后兼容**：`TotpEntry` 增可选字段 `recoveryHintAckedAt`（纯 UX，不碰种子与参数），`VAULT_VERSION` 保持 1 —— 旧库无此字段照读（validatePayload 补 null，`lastUsedAt` 同款写法）、带字段的负载往返保留、脏值回落 null。**已知降级（诚实记入）**：旧版应用读新库再写回会把 ack 丢弃（validatePayload 只认已知字段）→ 提示可能复现，仅 UX 无损。
- **范围**：抽屉/列表/导出对话框一律不提醒；导出格式（Aegis / 迁移）表达不了该字段，本来就不携带、无新增排除项。
- **验证**：`tests/recoveryhint.test.ts` 新建（命中/不命中口径、常量卫生、文案口径）；`tests/schema.test.ts` 钉住向后兼容三态；`tests/import.test.ts` 钉住 ack 预写与查重语义不变；`tools/smoke.ps1` 新增第 8 段（真窗口：提示行出现 → 加入保管库未禁用 → 点「知道了」消失 → 入库 → 重开编辑表单无提示）；`tools/io-check.ps1` [2] 段追加负向控制（issuer=IOCHECK 不命中 → 注记无恢复码字样）。开发期这些路径有通过记录，0.4.0 发版前须重跑；提示行的视觉布局（不遮挡、不顶开表单）仍属真机盲区。

### 新增：托盘、开机自启与全局热键（v1.1 第 3 项）

三件壳层事一并落地，设置面板新增「托盘与自启」区（只在桌面壳渲染，浏览器模式没有壳、没有这一区）。开关与热键串住 vault payload（老库无新字段照读、全部取保守默认），Rust 只执行决策、不加条目语义校验。

- **托盘（默认开，唯一可见变化）**：tauri 官方 tray-icon + muda（`tray-icon` feature，两只 crate 本就在依赖解析图里，无新增版本）。左键唤出主窗口；右键菜单「显示主窗口 / 立即上锁 / 退出」——「立即上锁」走 `emit → 前端 listen → doLock`，与 `Ctrl+L` 同一条路径，未设防会话与锁定屏下空操作。托盘图标与菜单点击是真机自动化盲区，留人肉验收（见 README §2.2 / HANDOFF）。
- **关窗到托盘（默认关）**：X 的既有语义（退出）逐字节不变；开了之后 X=隐藏到托盘，隐藏触发真实 `blur` → 失焦锁照旧生效，唤出落在解锁屏（`tray-check` H 段有加密会话实锤断言）。机制口径（评审探针实证，版本钉死）：tao-0.37.3 的 hide 只 `ShowWindow(SW_HIDE)`，不动 WebView2 controller 的 IsVisible（wry-0.57.3 只有 `webview.set_visible` 才调），所以 `visibilityState` 保持 `'visible'`、`visibilitychange` 永不触发——锁走的是 `window.addEventListener('blur')`，不走 visibilitychange。托盘关掉时这项被强制关（前端 `normalizeSettings` 归一化 + Rust 双保险）——没有图标时把窗口藏起来等于窗口凭空消失。三件里其余开关默认全关是刻意的：出厂值不改变任何现有窗口行为与冒烟脚本断言路径。
- **开机自启（默认关）**：tauri-plugin-autostart，写**当前用户** `HKCU\...\Run`（值名 `LocalOTP` = productName，值是当前 exe 路径），免管理员，取消勾选即删。注意在哪个 exe 上勾的记的就是哪个 exe 的路径（debug 实例上勾的，重启拉起的是 debug 版）。
- **全局热键（默认关）**：tauri-plugin-global-shortcut，默认 `Ctrl+Alt+O` 可改，窗口隐藏时也能系统级唤出。注册失败（组合串非法/被占用）在保存时当场报错并保持原热键状态——先注册新键、成功才释放旧键——**绝不假装注册成功**。
- **新增 single-instance 插件**：双开从「两个实例抢 WebView2 用户数据目录的未定义行为」（HANDOFF 踩坑表）变成确定的「聚焦既有实例后退出」，注册顺序放第一位（官方要求）。多实例脚本纪律不变（开工先杀实例）。
- **capabilities 只加 `core:event:default`**（前端 `listen` 托盘上锁事件用）：自启/热键/托盘可见性/关窗拦截全部在 Rust 侧执行，前端只经自研 `shell_apply_settings` / `shell_set_autostart` 推决策结果，插件命令权限一个没开。
- 锁定态启动时库里设置读不到，托盘/热键先按出厂默认跑，解锁后补推——如实降级，非静默。
- 新增 `tools/tray-check.ps1`（真窗口验收，详见其文件头）；`tools/smoke.ps1` 覆盖既有控件索引与失焦锁语义回归。开发期有通过记录，0.4.0 发版前须重跑。

### 新增：二维码识别（v1.1 第 2 项）

导入选择器追加第三张卡「二维码图片（.png / .jpg）」：从截图或相册导出的本地图片里识别 `otpauth://` 与 `otpauth-migration://` 链接，可一次多选。识别出的内容走与 Aegis / 迁移粘贴**同一张**逐条预览清单（查重键、逐条拒绝、知悉语义全部复用，链接原文不回显），不另起一套。

- **绝不联网的硬保障**：zxing-wasm 默认从 jsDelivr CDN 取 wasm —— 这里改为自托管：wasm 资源由 vite `?url` 导入打进产物（build 进 `dist/assets/`），喂给 wasm 前按包导出的 `ZXING_WASM_SHA256` 做 SHA-256 校验（npm 安装是信任根，校验防资源损坏与版本错配，不防 npm 供应链本身）。CSP 的 connect-src 保持 `'self' ipc: http://ipc.localhost` 无 CDN 域名，误配也发不出去；io-check 的 shim 带 fetch 外联护栏，识别期间任何非同源请求当场红。
- **CSP**：`script-src` 追加 `'wasm-unsafe-eval'`（MDN 口径，有 CSP 的页面编译 wasm 必需）。两处都改 —— `src-tauri/tauri.conf.json`（release 以响应头下发）与 `index.html` 的 CSP meta（**dev 页面的 CSP 实际来自这个 meta**，之前以为 dev 无 CSP 是错的）；漏一处 wasm 编译就被拦。
- **分层**：识别路由进 `src/core/qrimport.ts`（纯函数，零平台 API，与 core 同口径）；wasm 装配与多图解码在 `src/qrdecode.ts`（UI 层，与 `src/qr.ts` 同位，wasm 字节来源可注入）；`src/app.ts` 只加选图 helper 与第三卡。Rust 侧零改动。
- **失败路径诚实**：图片读不出来、图里没有二维码、链接不被识别（非 otpauth 文本）、HOTP/Steam/坏参数，全部逐条点名带理由，整批不抛异常；解码器装不起来（资源校验失败）整批显式报错。GA 分批导出的多张码按 batch_id 聚合对账：整批都识别到了不打扰，缺张才逐批点名一次「声明共 N 张，只收到 X 张」，绝不逐枚重复一句与事实相反的「只有这一张」。
- 已知边界：输入只收 PNG / JPG（内置解码器走 stb_image 一族，不支持 WebP，选择器不放行假装支持）；倾斜/反光/低对比度实拍图的识别率未量化，需人肉验一次。

### 改进：0.4.0 视觉与信息架构

- 首帧由 `index.html` 的静态 `data-theme="light"` 钉住浅色；只有 JS 读到显式 `dark` / `system` 设置后才切深色，schema 缺失或非法 `theme` 回落 `light`，消除系统深色下的首帧闪白。
- 顶栏在极窄视口换行，条目卡增加轻量悬停反馈，搜索框恢复可见键盘焦点环；对话框改为头部/底栏固定、主体内滚，短窗口也能看到保存动作。
- 口令框统一显示/遮蔽按钮与 Caps Lock 提示；来源卡、路径复制、诊断折叠和空态行动均保留既有元素 id/选择器。
- README 的安装说明补齐 NSIS/MSI 两条独立安装记录、当前用户与所有用户权限差异、WebView2 两种场景、未签名/SmartScreen 边界、禁止降级与卸载保留数据警告；正式产物体积已回填。

### 修复：0.4.0 桌面风险与验收安全

- **导出落盘三态诚实化**：只有原生保存 picker 走到 `close()` 成功才报「已保存」；用户取消静默；Blob + `a[download]` 兜底只报「已触发下载」，不再把无法确认的下载说成落盘成功。
- **开机自启期望值 / 已应用值分离**：注册表写入失败会留下待补目标，下次保存即使开关没改也重试；成功后才清空，不再出现库里已写 `true`、OS 从未生效却报「已保存」。
- **托盘缺失时强制关窗不隐藏**：关窗到托盘必须同时满足托盘真实存在、用户启用托盘、用户请求隐藏；托盘构建失败时退回 X=退出，避免窗口无入口消失。debug 失败注入只在 `cfg(debug_assertions)` 下存在。
- **系统文件对话框期间抑制失焦锁**：原生选文件/保存框抢焦点不再误触 `lockOnBlur`；抑制闸门可重入并在 `finally` 成对撤销，不修改用户设置，关闭后真实失焦锁恢复。
- **泄密闸门对齐产品输入形态**：补小写与空格/连字符/下划线分组 Base32、scheme 与查询参数名大小写、percent 编码、Unix 家目录判据；合成负向夹具验证会报且报告不回显内容，公开演示常量继续放行。
- **托盘验收脚本安全预检**：只认精确值名 `LocalOTP`；开跑前已有自启值即拒绝，避免脚本覆盖用户真实启动项。
- **tray-check 单元素值名回归**：`Get-RunKeyNames` 用 `Write-Output -NoEnumerate` 保留数组，避免 PowerShell 把唯一值名展开成字符串后让 `$names[0]` 取成首字符 `L`，再按不存在的注册表属性名报错；模拟注册表聚焦回归通过，未触碰真实注册表。
- **release-check 的 APPDATA 隔离失效**：Windows 上 Tauri 通过 `SHGetKnownFolderPath` 解析漫游数据目录，单纯修改 `APPDATA` 环境变量会把测试库写进真实目录；改为在真实路径创建指向 `%TEMP%` 沙箱的临时 junction，真实目录已存在即拒绝，`finally` 只删 junction 与沙箱。修复后 `pwsh -NoProfile -File tools/release-check.ps1` 全段通过。

### 修复（tools 脚手架，都是 release-check 的潜伏 bug，本轮跑识别段时被暴露）

- 3.3/5.1 的口令字段选择器未带 `.dialog` / `.gate` 作用域：解锁屏字段 boot 时就 hidden 常驻 DOM，裸选择器的 `ns[0]` 命中隐藏框，`focus()` 恒 NOFOCUS，口令根本没输进去（smoke.ps1 的同类调用早就是作用域写法）。
- 3.4 的等待条件是「文本里出现库里还没有条目」—— 那是对话框背后条目页的空态文案，派生期间就可见，等于不等完成就 break，把中间态当完成态（连锁 4.1 加码对话框打不开、4b 计数错位、5.2 匹配不到条目）。改为等真实完成信号：对话框关闭 + 未设防横幅消失。

### 修复（tools 脚手架，启动前提自举：vite 不在听时冒烟/托盘验收必红）

- `tools/smoke.ps1` 与 `tools/tray-check.ps1` 只拉 debug exe、不自举 vite dev server（`smoke.ps1` 注释原话「dev 服务器是本脚本的运行前提，不是脚本能自起的」），环境里没有 `pnpm dev` 在跑时（上一轮收尾收掉、CI/新终端首跑）脚本直接抛「vite dev 服务器未在 5173 端口运行」。三个真窗口脚本里只有 io-check.ps1 有自举。移植 io-check 已验证的 `Ensure-DevServer` 同款实现（从 tauri.conf.json 的 build.devUrl 解析端口，HTTP 探测就绪，启动即退出/60s 超时报日志），dev server 已在听就复用、只收自己拉的（`devOwned` 记账 + 进程树 taskkill），复用别人的不动不收；`Wait-DevPage` 的报错文案同步改口径（走到那里时端口已确保就绪，再失败是页面级问题）。开发期实跑复验覆盖了 smoke、tray-check 的自举与收尾路径；0.4.0 发版前仍须重跑。

### 修复（审查还账：全局评审 8 项实锤，逐个最小修复）

- **14 个 IPC 命令全是同步档，实际内联在 UI 线程跑**（`src-tauri/src/lib.rs`）：tauri-macros 2.7.6 的 wrapper 把同步命令内联进主线程（wrapper.rs:50/425），原注释「跑在 IPC 工作线程」失实 —— I/O、scrypt 派生、SNTP 网络请求期间整个界面冻结。I/O+scrypt+网络命令标 `#[tauri::command(async)]` 走 sync_threadpool，纯内存的 `vault_lock` / `vault_path` / `vault_kdf` 保持同步，注释改为如实描述线程模型。
- **SNTP 毒 T2 不设防**（`src-tauri/src/clock.rs`）：秒字段早于 Unix 纪元的时间戳此前 debug panic / release 回绕成「未来」时间。`timestamp_to_unix_ms` 改 `checked_sub`，T2 与 T3 过同一道合理区间闸，防 ±27 年的 offset 被 `serializeClock` 持久化进 `clock.json`；单测补 None 用例。
- **解锁成功不补设 `vaultExists`**（`src/app.ts`）：boot 兜底路径（status / kdfLabel / clock.load 任一抛错）之后解锁，整会话按「未设防」运转 —— 编辑只进内存、关窗即丢、手动锁不可用。解锁成功本身就是库存在的证据，成功路径补设。
- **剪贴板读失败不覆盖**（`src/core/clipboard.ts`）：清除逻辑与注释承诺相反 —— `readText` 被拒时走 catch 不覆盖，一次性码留在剪贴板。改为读失败按「读不了」处理走无条件覆盖；该模块此前零直接测试，新增 `tests/clipboard.test.ts` 钉住全部清除分支。
- **迁移短种子候选层放行**（`src/core/import.ts`）：迁移候选层不查种子长度，短候选被算成「可导入」，用户点「并入」才被 validatePayload 整批拒绝。照 Aegis 口径在候选层按 `TOTP_SECRET_MIN_BYTES` 点名拒收，`tests/import.test.ts` 补短种子用例。
- **抽屉倒计时 selector 永不命中**（`src/app.ts`）：`.d-meta` 不在 `data-entry` 元素子树里，「本格剩余 X 秒」渲染后冻结。改按 `article[data-id]` 查找；顺带把「下一格」初始渲染从墙钟统一到 `trustedNowMs`，与刷新路径同口径。
- **release-check 脚本里写了 JavaScript 语法**（`tools/release-check.ps1`）：`TypeNth` 用了 `let got` / 裸 `got` —— PowerShell 无 `let`，0.2.0 引入后脚本跑到第一个调用点必炸、体检走不完，0.2/0.3 两次发版都缺了这道闸。两处补 `$`；探针证实修复形态可执行、原形态抛 `CommandNotFoundException`。
- **泄密闸门对 `otpauth-migration://` 零判据**（`scripts/check-no-secret.mjs`）：S2 覆盖完整链接形态（`data=` 参数标准 Base64 ≥24 位，兼容 %2B/%2F/%3D），scito/extract_otp_secrets 公开演示向量逐条注明出处入白名单，`tests/migration.test.ts` 的公开常量不再拆串躲 S1；负向探针证实新判据会响、白名单静默放行。
- 本批自查（该批结账时点）：`pnpm test`、`pnpm test:rust`（含 store 契约）、`pnpm check:secrets`、`pnpm build` 有通过记录；条数随版本走，0.4.0 发版前须重跑。

### 开发期验证记录（托盘/自启/热键批，非 0.4.0 发版终检）

- `pnpm test`：新增壳层设置用例（旧负载无新字段照读取保守默认、五字段往返保留、`trayEnabled=false ⇒ closeToTray` 归一化纯函数、热键串留空回落默认常量）。种子口径同前：RFC 6238/4226 官方向量。
- `pnpm test:rust` 与 `pnpm build`（tsc + vite）当时通过。
- `tools/smoke.ps1` 覆盖既有控件索引回归 + 失焦锁语义回归；`tools/io-check.ps1` 覆盖导入导出与识别链路不受 capabilities 变化影响；`tools/tray-check.ps1` 覆盖关窗到托盘、`SendInput` 全局热键、注册表 Run 键写/删、非法热键串报错与加密会话隐藏即锁。以上均为开发期记录，0.4.0 必须重跑。
- 评审还账 low 三条一并收口：Rust 端 `close_to_tray` 在托盘可见性生效后先落记账，热键注册失败提前 `Err` 时托盘/关窗标志账实一致（`platform.ts` 注释同步改准确）；`build_tray` 失败降级不拦启动；热键等价变体不再误报「被别的程序占用」。评审后当时重跑的 tray-check / smoke / io-check / 前端测试 / Rust 测试 / build / 泄密扫描均通过，但不作为 0.4.0 本轮证据。

### 验证（二维码识别批）
- `tools/io-check.ps1` 新增 [5] 段：fixture PNG → 识别 → 预览「可导入 1 条 · 拒收 0 条」→ 并入落库 → 无 QR 图显式报「没有识别到二维码」且预览行不出现 → fetch 记录只有同源 wasm。
- `tools/release-check.ps1` 新增 4b 段：正式 CSP（meta 实测含 `'wasm-unsafe-eval'`）下识别 → 预览 → 并入全链路落库；`dist/assets/` 里 `zxing_reader-*.wasm` 本地资源在位。4b 段注释同批评审还账修正：删掉与本批已修正口径矛盾的旧话（「dev 页面由 vite 服务、没有 CSP；只有这段能真验」——dev 页面 CSP 实际来自 index.html 的 meta），改为如实陈述该段独有价值：验证 release 组合形态（响应头下发的 CSP + custom-protocol + 压缩内嵌资源）。
- 口径勘误（独立评审指出）：bundle `dist/assets/index-*.js` 里**含有** zxing-wasm 默认 `locateFile` 的 jsDelivr CDN 字符串——那是包内置的兜底死代码，运行时不可达（readBarcodes 前恒有 wasmBinary 注入短路它，CSP connect-src 也只有 `'self' ipc: http://ipc.localhost`，io-check fetch 护栏实测全程仅 1 次同源 wasm 请求）。「永不联网」这条不变量成立，但此前一句「release exe 内零 jsdelivr 引用」是拿明文 grep exe 当验证手段得出的——tauri-codegen 是压缩嵌入前端资源（tauri-codegen 2.7.6 lib.rs:5「Embed, hash, and compress assets」），对 exe 明文 grep 恒为假阴性，该验证手段无效，此经验已进 HANDOFF 踩坑表。
- 2026-11-24 当前 HEAD 已正式执行 `pnpm tauri build`，产出 0.4.0 NSIS、中文 MSI 与免安装 exe；release-check 在当前正式产物上全段通过。

### 0.4.0 发版状态与已知盲区

- **自动闸门（2026-11-24 当前工作区实跑）**：`pnpm verify` 全绿（381 前端测试、Rust 全工作区、泄密扫描 161 文件）；`node scripts/selftest.mjs` 28/28；tray-check、smoke、io-check、release-check 全部通过。tray-check 的 G.1b 单元素数组回归已修复并重跑；release-check 使用临时 junction 隔离正式 app-data，真实目录未放置测试库，收尾无残留。
- **正式产物**：`pnpm tauri build` 已产出 `localotp.exe`（3,909,120 字节）、`LocalOTP_0.4.0_x64-setup.exe`（2,074,158 字节）、`LocalOTP_0.4.0_x64_zh-CN.msi`（2,805,760 字节）。三处版本与 Cargo.lock 均为 0.4.0；MSI 固定 UpgradeCode、禁止降级、中文语言包；三项 Authenticode 状态均 `NotSigned`。SHA-256：portable `67c8a19785d04aa5bd6dcb303b4234820a979897fcee17ac71a7bf25b27a7b4c`；NSIS `af6857c70b26405478f03ab182ebd52e279e48fdbe048a3766c1ae53e9df38da`；MSI `e36d73b04cf5ac3aeecc7106070d2f4c931447aba20a4ade3f96e3bb23968bc9`。本机无 `7z`，因此压缩包完整性测试记为「未执行」；构建器自身成功产出不等于 `7z t` 通过。
- **视觉验收**：`tools/ui-shots.ps1` 在当前 HEAD 重跑 11 张截图；独立视觉评审/复审完成。两条 medium 已在终检后手工修复并重新构建：隐藏 WebView2 原生 `::-ms-reveal` 重复眼睛；用外部 submit 按钮的 `form` 属性恢复启用加密表单的 Enter 提交。修复后 `pnpm verify`、ui-shots、正式构建与 release-check 再次通过。
- **仍需用户人肉验收**：原生文件选择/保存对话框与取消、Blob `requested` 文案、`lockOnBlur=true` 下系统模态框；NSIS/MSI 逐页安装体验；真实重启自启；托盘左/右键与三项菜单；热键被占用；隐藏 timer；真实图片识别率；恢复码提示布局；真实 Aegis 文件互测与手机 Aegis 对码。
- 本版不配置代码签名；免安装 exe 不保证避开 SmartScreen，MSI 不保证免管理员。NSIS 卸载默认保留 `vault.lotp`、`vault.lotp.bak`、`clock.json`，勾选「删除应用程序数据」会删整个数据目录。
- 手机端未动工，不属于 0.4.0。2026-11-24 已推送私有仓库 `EDboy-616/localotp`（默认分支 `main`），GitHub Actions 已触发；CI 结果以运行记录为准。

## [0.3.0] — 2026-11-23

v1.1 第 1 项「导入导出 + 备份通道」落地（分支 `feat/import-export`，已合并并随本版发出）。分层不变：格式编解码与逐条查重在 `src/core/`（纯 TS，新增 `aegis.ts` / `migration.ts` / `base64.ts`）；Aegis 容器的加解密（scrypt N=2^15/r=8/p=1 + 双层 AES-256-GCM，按 Aegis 官方格式口径）在新 Rust crate `lotp-aegis`，主库保管层 `lotp-store` 零改动；文件读写只在 `src/app.ts` 与 `src/platform.ts`。条目 schema 零改动。

### 新增：导入（备份中心 → 导入…）

两个来源走同一张逐条预览清单：每条单独勾选、疑似重复默认不勾、不认识的条目**逐条点名拒绝并给理由**，确认后才并入。

- **Aegis 备份文件（.json）**：明文直读；加密文件输导出方设的备份口令解锁（该口令属于那份文件，不是本应用主口令）。只收 TOTP（SHA1/SHA256/SHA512、6–8 位）；比 Aegis 官方导入更严 —— HOTP/steam/motp/yandex、MD5（官方会静默改判成 SHA1）、缺 type/name/issuer、totp 缺 period/algo/digits 的条目一律点名拒收，不静默改参数。
- **Google Authenticator 迁移内容**（`otpauth-migration://`）：多行粘贴或选 .txt，兼容完整链接与裸 `data=` Base64，多行 = 多个批次；容器 `version > 1` 照常解析并告警（向后兼容，不静默读错）。
- 边界（界面上写明）：图标与群组/分组信息不迁移；Aegis 条目的 uuid 与置顶标记不在本应用条目模型里，经备注通道点名；未设防会话导入的条目只存内存，关闭程序即失。

### 新增：导出（备份中心 → 导出，三条通道）

- **Aegis 加密 JSON**：整库导出成 Aegis 官方格式，口令自设（≥8 位、输两遍），可被 Aegis 直接导入；仅桌面版。
- **Google 迁移链接**：生成 `otpauth-migration://` 链接与 .txt。链接内容是**未加密的种子本体**——默认遮蔽显示，复制/保存前必须勾选知悉；二维码渲染见下节。
- **Aegis 明文 JSON**：唯一的明文出口，「我明确需要明文文件」与「知晓其中是未加密种子」双勾选才放行。
- **不静默丢参数**：epoch≠0（Aegis 与迁移格式都没有 T0 字段）、位数=7 与 30 秒以外的周期（迁移格式表达不了）会让该条目进「未包含」点名清单，必须显式勾选「我已知悉以下 N 条未包含」才能保存；位数=7 与 60 秒周期对 Aegis 格式可表达、正常写出。
- 空库导出、浏览器模式的加密导出显式报错，不假装成功。

### 新增：GA 迁移链接二维码渲染

导出对话框可显示 `otpauth-migration://` 链接的二维码，供 GA 手机端扫码导入。二维码内容是**未加密的种子本体**：默认遮蔽，知悉项勾选前按钮锁死、绝不渲染；显示后可再遮住，遮住时把图源从 DOM 撤掉（不是仅 CSS 藏起来）。二维码固定白底墨模块，扫描对比度不随主题漂移。容量边界：一次渲染的是**整批**迁移链接，条目多时会超出 QR 版本 40 / 纠错 M 的容量（约 2.3 KB，约 10 条量级），此时显式报错、绝不截断渲染（`tests/qr.test.ts` 钉住）—— 大库请分批导出，或直接用 .txt。测试与依赖开销见下方「验证」。

### 修复

- 复制 `otpauth://` 链接（条目抽屉）不再永久留在剪贴板：清除策略对齐全局剪贴板清除设置（默认 15 秒）。链接内容就是种子本体，此前「复制了就一直留着」是真实风险。

### 内部

- 导入纯逻辑移进 `src/core/import.ts`（行为零变化）：查重键、导入计划与迁移候选从 `src/app.ts` 移出，app.ts 只留 UI 调用层；迁移候选保留「issuer 在场且 name 以 `Issuer:` 开头则剥前缀」规则。新增 `tests/import.test.ts` 19 条钉住语义，含「GA 导出 → 回灌同一条目不误判为新条目」场景。`src/core/` 仍不 import 任何平台 API。

### 验证

- `pnpm test` 272 条通过：新增 `tests/aegis.test.ts` 61（官方公开 fixture、拒收矩阵、加密层篡改矩阵、全链路 roundtrip）、`tests/migration.test.ts` 37（四条公开向量逐字段/逐字节对拍、恶意输入矩阵、编码排除点名）、`tests/parity-io.test.ts` 16（独立第二实现对拍，立场同 `scripts/selftest.mjs`）。
- `pnpm test:rust` 62 条通过：新增 `lotp-aegis` 契约测试 27 条（salt/wrapped key/nonce/tag 小写 hex、仅 db 带 padding Base64、口令精确 UTF-8 字节进 scrypt 等编码口径由官方 fixture 与 node 第二实现双向钉死）。
- `scripts/check-no-secret.mjs` 全绿（文件数随批次增长，不写死 —— 本版结账实跑时为 139）。
- 二维码渲染：`pnpm test` 301 条通过，新增 `tests/qr.test.ts` 10 条（确定性 / 非法输入抛错且不回显 / SVG 结构 / dataURL 与 SVG 同源）；运行时新增 `qrcode` 依赖（本地编码库，只取 `create` 的模块矩阵，SVG 与 dataURL 由 `src/qr.ts` 手绘），打包 +27.4 kB / gzip +11.0 kB。
- 发版结账（2026-11-23 实跑）：`pnpm test` 301 条 / 14 个文件全绿（已含导入纯逻辑与二维码渲染两批的新增）；`pnpm test:rust` 62 条全绿（4 + 27 + 12 + 19，另 1 条 ignored）；`scripts/check-no-secret.mjs` 泄密扫描通过。

### 已知边界（诚实清单）

- `tools/smoke.ps1` 主冒烟仍未含导入导出路径（真窗口的导入导出覆盖走 `tools/io-check.ps1`）；`showSaveFilePicker` 在真机 WebView2 的可用性**未验**——`io-check.ps1` 的 `typeof` 检查发生在步骤[0] 无条件 shim 替换之后，验不出原生可用性；原生保存对话框的「指定目录 / 感知取消」也未验（自动化以内存 shim 顶替；0.4.0 起 Blob + `a[download]` 兜底只报「已触发下载」）。
- 迁移格式不含备注与置顶；Aegis 导出不含图标与群组。

## [0.2.0] — 2026-11-22

界面整体改版：经四个设计方向（晨光纸白 / 工程密度 / 暮色玻璃 / 纸上账本）的并行探索与对比选型，采用「晨光纸白」重做了整个表现层。**算法内核（`src/core/`）、平台适配层（`src/platform.ts`）与 Rust 保管层零改动**——上一版的 133 + 35 条测试与全部安全性质原样继承。

### 变更

- `src/styles.css` 全量重写：暖纸白 #faf9f7 + 白卡软阴影 + 内容列最宽 1120px（`--col-w`），≥900px 时条目区双列网格（展开详情的卡跨双列，窄视口回落单列居中）；深青 #0f766e 是唯一强调色，只落在选中卡 / 当前格 / 主按钮 / 焦点环；字体用 Windows 系统栈（Segoe UI / Cascadia Mono），零外部资源。
- `src/app.ts` 全量重写表现层：条目卡上直接放大码，卡底一条「时间轨」随周期排空（末 5 秒转警示红）；点击条目卡内联展开详情抽屉（grid-rows 0fr→1fr 过渡），参数 chips、下一格码与到格时刻、密钥显隐、otpauth:// 复制都在抽屉里；顶栏 tab 切换「条目 / 备份中心」。
- **新增备份中心视图**：把「复制 vault.lotp 就是备份」讲清楚（导出/导入的 Aegis JSON、GA 迁移二维码、批量导入以「计划中」标注，对应 v1.1 排期，不假装可用）。
- 新增「夜色纸」深色主题（同一套版式的暖炭变体），设置里的外观三档全部真实可用。
- 交互变化：**点条目卡 = 展开/收起详情**（复制在抽屉主按钮与卡片右上角迷你按钮）；顶部常驻「遮住验证码」按钮。
- **首启不再强制设主口令**（用户拍板）：打开就是能用的界面 —— 未设防会话，条目只存在内存、关闭即失，页头横幅持续提醒；主口令挪进设置面板，何时启用加密落盘由用户决定。设定时会把会话里已录入的条目一并加密落盘。未设防会话没有「锁」可言：上锁按钮与自动上锁/失焦锁只在库存在时生效。

### 修复（旧界面真实存在、本次重写顺带修掉的）

- 设置面板复选框行布局损坏：`label.field input { width:100% }` 命中 checkbox，复选框被拉到 276px 宽、文字被挤到最右（Chromium 把图标画在加宽输入框中央）。
- 编辑条目「密钥留空=不改」是死代码：提交先解析空输入直接报错，留空分支永远走不到 ⇒ 用户被迫重新粘贴种子。
- 录入表单的实时预览 `setInterval` 在 Esc/点遮罩关闭时不清理 ⇒ 残留定时器每秒对已移除 DOM 跑一次 HMAC。
- 从未校时却显示「时基正常 · 偏差 0 秒」（首次使用/离线首启）：现在按设计承诺明说「未校时：使用本机时钟」。

### 兼容性

- 库格式、`clock.json`、IPC 契约、KDF 参数全部不变：0.1.0 建的库在 0.2.0 直接打开，无需迁移。
- `tools/smoke.ps1` / `tools/release-check.ps1` 的界面断言随新文案与新选择器同步更新，断言语义不变（对码一致性、失焦上锁、错口令、对表降级、落盘明文扫描逐条保留）。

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
