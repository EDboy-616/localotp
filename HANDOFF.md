# HANDOFF

写给接手这个仓库的 agent（或三个月后的我）。面向接手，不面向用户 —— 用户看 `README.md`。

## 一句话状态

**Windows x64 0.7.1 已发布（GitHub Release v0.7.1）。** 安装版 EXE（NSIS，当前用户安装）和免安装 EXE 共用应用标识和数据目录。0.7.1 是代码审查修复与源码精简体（修复 3 处缺陷，生产源码 −30%），界面与行为不变；0.7.0 把首存直接设备保护、应用锁可选、本机自动备份与账号管理简化转为正式版本。各版本验收和产物校验值记录在 [更新日志](CHANGELOG.md)。

接手本轮工作请先读 [2026-11-25 Windows 0.6.2 开发与交付记录](docs/handoffs/2026-11-25-windows-0.6.2.md)。其中列出了四次产品提交、草稿与恢复的实现入口、两份 EXE 的实测范围，以及后续推送所用的分支。0.7.1 的版本、构建产物与验收证据以 CHANGELOG [0.7.1] 为准。

### 0.7.1 收口：审查修复与源码精简

- **修复**：迁移候选仅 issuer 无账号名时不再把 issuer 重复写成账号名；录入/编辑校验 `digits` 6–8 整数、`period` 正整数秒、`epoch` 有限数；编辑勾选「清除已存恢复码」在提交前 `delete` 该键，不再写空串。Rust：aegis `random_uuid_v4` 改 O(n) 拼接、清未用变量、`hex_to_bytes` 用切片；`lotp-store` 新增 `StoreError::io()` 合并 13 处重复构造。
- **精简（行为不变）**：生产源码 542,357 → 378,062 字节（−30.29%），含 `index.html` 为 547,819 → 382,352（−30.20%）。手段：TS/Rust 注释剔除（TS 逐文件 `ts.createPrinter` 比对 AST 一致）、4 个内联 Rust 测试模块搬到 `unit-tests/` 并以 `#[cfg(test)] #[path]` 挂载、`styles.css` esbuild 压缩为单行（`pnpm minify:css`）、多行 import 合并与 `app.ts` `setMsg()` 去重、`index.html` 去注释缩进；18 个核心文件顶部各留 1 行不变量注释，详细依据见 git 历史。
- **规范**：新增 `CONTRIBUTING.md` 与 `scripts/minify-css.mjs`；README / AGENTS / CLAUDE / HANDOFF 同步 0.7.1，去掉源码行号引用，补「代码风格与体积约定」。
- **验收**：版本号四处均为 0.7.1。`pnpm verify` 退出码 0：前端 28 文件 / 467 条、Rust 92 条 + 1 条联网校时 ignored、泄密扫描 214 文件；`selftest` 28/28。`pnpm tauri build` 产出 0.7.1 NSIS + 免安装；`tools/release-check.ps1 -IsolatedProfile -SandboxRoot $env:APPDATA` 在真实 AppData 通过 31 项。本轮未重跑 smoke / io-check / tray-check / ui-shots（界面未改）。产物校验值见 CHANGELOG [0.7.1]。
- **已发布**：2026-12-17 推送 `next` 与快进后的 `main`（`923a246`），打 annotated tag `v0.7.1` 并创建 GitHub Release v0.7.1（Latest）；资产为 NSIS / 免安装 EXE / `SHA256SUMS.txt`（摘要与 CHANGELOG 一致），两份 EXE 均未签名。

### 0.7.0 收口：首存与账号管理瘦身

- Windows 首存直接走设备建库，手动启用应用锁才设置主口令。空库草稿在确认保存后才建库。已有库使用原保护方式，用户可主动切换。
- `vault.recovery.lotp` 用于恢复最新成功备份。保管层负责发布、校验和回写，前端在确认前检查载荷。恢复时留存原主库。设备保护副本依赖原 Windows 账户，换机仍用手动导出的口令快照。
- 首页在宽窗使用双列大码，窄窗或单个结果使用单列。裸密钥可直接保存并稍后补名，设置的常用偏好即时落盘。后台对表覆盖首次保存、冷启动、解锁、唤醒与网络恢复，显示与复制使用相同的校准时基。
- 版本号在 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 与 `src-tauri/Cargo.lock` 四处同步为 0.7.0。`pnpm verify` 退出码 0：前端 28 文件 / 466 条、Rust 92 条 + 1 条联网校时 ignored、泄密扫描 210 文件；`selftest` 28/28。真窗口 smoke / io-check / tray-check / ui-shots 全部通过。`pnpm tauri build` 产出 0.7.0 NSIS + 免安装；`release-check` 以 `-IsolatedProfile -SandboxRoot $env:APPDATA` 在真实 AppData 通过 31 项（默认 junction 模式在本机 Windows 11 26300 下 `MoveFile` 报 path not found，脚本头注已记录）。产物校验值见 CHANGELOG [0.7.0]。已发布 v0.7.0：tag + GitHub Release，资产为 NSIS / 免安装 / `SHA256SUMS.txt`；两份 EXE 均未签名。

### 0.6.3 候选版收口（历史）

- 首建口令库与生成快照后，由下一次点击打开保存框。切换到设备保护必须确认落盘。取消、下载兜底或发出切换请求前上锁，会保留口令库。切换 IPC 与上锁并发时以磁盘结果为准，此时备份已确认保存。用户已有可解的便携快照时，继续走空库恢复入口。
- 保管层状态透传到前端。锁屏按检测结果提示口令副本，空库提示旧设备密钥隔离。README 记录完整保留原库后手工恢复的步骤。
- 保存成功时使用原生文件句柄返回的文件名，复制验证码时反馈服务和账号名以及临期刷新提示。正式构建和真窗口验收数据记录在 [更新日志](CHANGELOG.md)。
- 正式构建体检中，`-ExePath` 可指定便携版或 NSIS 提取程序。真实保存框用 `-NativeFirstBackup -SandboxRoot <AppData 之外的测试根目录>`，以隔离库和公开测试数据验证原生另存。默认模式用脚本拥有的临时快照文件验证落盘顺序。两种方式都不会借用用户库。

### 2026-11-26 首批改动记录（版本号仍为 0.6.2，未单独打包）

基线为 `9e7cf5e`，随后提交 `01bac88` 和 `58c2ae1`。逐条口径与当时的测试证据见 [更新日志](CHANGELOG.md)。下面保留首批交接时的范围和未完成项，当前进展见上方「0.7.0 收口」小节。

1. **这台机器的第一个免口令库不再由任何一条普通写入静默建成。** 判据在 `src/device-init-gate.ts`（纯函数），编排在 `src/app.ts` 的 `runDeviceVaultInit`：先建口令库 → 读快照字节 → 落盘 `'saved'` 才算拿到逃生凭证 → 才 `disableAppLock` 切免口令。`persistDetailed` 在这种情况下只交回 `'needs-backup'`，**不动 model、不写盘、不弹框**（弹框是调用方的事：`openSheet` 里的 `clear(host)` 会吃掉调用方半张面板）。别把它当 `'busy'` 交给草稿写入器重试 —— 那会撞闸门撞出一条永不结束的假忙（`src/persist-busy.ts:56`）。
2. **「忙」与「失败」从此是两件事，别合回去。** 旧的 `persist` 把"另有一条写在跑 / 在改密 / 在恢复"一起返回 false，草稿侧报成"保存失败"，而 `#draft-lock-pending` 模态能把三条上锁路一起变成 no-op、退出流程正 await 那条 flush —— 应用退不出去。`src/draft-writer.ts` 的两条 timer（输入防抖 vs 忙等待）**必须分家**，共用一条会 clearTimeout 吞掉睡眠、留下永不 settle 的 Promise。回归用例在 `tests/draft-writer.test.ts` 的「timer 分家」。
3. **schema 从此有「两级口径」，别把它收成一级。** 条目坏 → 整库拒绝（宁可让用户手工回滚 `.bak`，也不静默丢种子）；便利字段坏 → 就地丢弃 + 一条固定 notice（`src/core/schema.ts` 的 validatePayload 口径与 `tests/schema.test.ts` 钉住；原文曾有一段注释说明为什么 UI 没有"跳过坏条目继续打开"这种能力，0.7.1 精简后见 git 历史）。notice 文案不含字段名 / 值 / 长度，草稿里可能就是凭据本体。core 与 UI 之间唯一的接缝是 `src/load-notices.ts`（append + 取走即清），只在读盘路径采集。
4. **首批只实现保管层状态。** Rust 当时已报告 `Status.escape_available` 与 `Status.orphan_device_key`，前端适配仍未读取。`58c2ae1` 记录了副本来源，设置提示与用户手工恢复步骤留给了 0.6.3。在接入状态时同步更新 `tests/vault.test.ts` 和 `store_contract.rs`，内存后端无对应磁盘文件，因此没有可用的副本或孤儿密钥。
5. **本轮实跑**：`pnpm verify` 退出码 0（泄密扫描 202 文件、前端 29 文件 / 487 条、Rust 全工作区 85 通过 + 1 ignored，其中 `store_contract.rs` 39 条）、`node scripts/selftest.mjs` 28/28、`git check-ignore -v` 与 `check-no-secret.mjs:188` 的 S3 正则逐名实测（新名字带 `.lotp` 结尾两道都命中，去掉后缀两道都看不见）。
6. **真窗口脚本与本轮首启改动已知冲突（这是预判，本轮没跑过它们，也没跑 `pnpm tauri build`）**：五套脚本会在"还没有库"的状态点〔加入保管库〕（`smoke.ps1:373`、`io-check.ps1:525`、`tray-check.ps1:487`、`ui-shots.ps1:296`、`release-check.ps1:178`），这条路现在必先弹强制备份闸门；那张模态是 body-append 的 `<dialog class="device-gate-cover">`，**不带 `.dialog` 类**，脚本现有选择器取不到它。`smoke.ps1:355-359` 的 2.1–2.3 段还依赖"空库时敲第一个字就自动存草稿"，而 `canSaveDraft` 现在要求库里已有 `vaultExists`。`grep -c -E "draft-lock-pending|draft-lock-cover|device-gate-cover|device-init-gate" tools/*.ps1` 对 11 个脚本全是 0 命中 —— 也就是说现有真窗口脚本对新行为零覆盖，重跑前要先同步断言。

### 0.6.0 本地验收

- `pnpm verify` 通过，前端 410 项、Rust 74 项通过，联网校时用例按既有配置跳过 1 项。`node scripts/selftest.mjs` 的 28 组公开向量均匹配。
- Windows 隔离桌面的 `tools/smoke.ps1` 通过 117 项。测试实际关闭并重新启动进程，核对未确认草稿、确认及放弃后的状态、应用锁的开启与关闭。独占临时库模拟写盘故障时，窗口保留输入；解除占用后再次退出，重启能继续填写。
- `tools/ux-check.mjs` 的五个真窗口阶段均通过。首次恢复会接回快照草稿，已有库保留本机草稿与口令。`tools/io-check.ps1` 的 62 项通过，`tools/ui-shots.ps1` 生成 17 张截图。引导在 390 像素宽度显示为单列，1040 像素宽度显示为三列。
- 托盘验收执行的 28 项均通过，包括有锁与免锁两种模式的隐藏和唤回。隔离运行跳过系统启动项读写，热键消息只投递到测试实例，物理键盘与 Windows 登录自启仍需人工验收。
- `pnpm tauri build` 生成 Windows x64 的 NSIS、中文 MSI 和便携程序。使用从 MSI 实际提取的程序完成正式构建体检，22 项通过，覆盖满档 scrypt、保存后重启、二维码识别及独立验证码对拍。安装包沿用 0.5.0 的升级标识。三项均未签名，安装向导和用户日常配置上的覆盖升级未实测。

**v0.5.0（2026-11-25 已发布：tag `v0.5.0` + GitHub Release，仅 Windows x86_64 三项产物）已纳入方向 C「大码双栏」与首次保存/恢复码/建库并发收口：无库首启直接进空列表，桌面端首次实际保存先设主口令并用候选 payload 调 `vault.init`；取消回草稿、失败不转内存；恢复码以可选字符串随主库加密且跨应用导出排除；首次建库使用进程级路径锁、唯一 `create_new` 临时文件与 `hard_link` 不覆盖发布。主界面删除计数/离线小字与页脚备份，备份移到设置，高级参数收进详情。算法、KDF、AES-GCM、LOTP1 布局与 `VAULT_VERSION=1` 未改；普通更新的 `write_atomic` 语义未改。2026-11-25 文档收口复跑 `pnpm verify`（22 文件/396 条、Rust 67 条通过且 1 条 ignored、泄密扫描 162 文件）、`selftest` 28/28 与版本一致性检查均通过；实现轮的 smoke/io-check/tray-check/ui-shots、`pnpm tauri build` 与 release-check 有既有通过记录，本轮未重跑。原生 OS 人工盲区与 0.4.0 旧版二进制降级读写边界为已知开放项。2026-11-25 又按用户级体验反馈落地一轮改进（完整 .lotp 快照一键导出/从快照恢复、备份状态提醒、首次使用一次性告知、详情放码与布局收紧），改动与真窗口验证证据见 CHANGELOG [0.5.0]「改进：备份闭环与首次使用引导」；发布轮已重跑 `pnpm tauri build`、release-check 与四套真窗口脚本（全绿，产物体积/SHA-256/签名状态见 CHANGELOG [0.5.0]），推送触发的 CI 亦 success；剩余仅原生 OS 人工验收与 0.4.0 旧版降级读写边界。**

**v0.4.0（2026-11-24，历史发版记录）已具备发版条件：v1.1 第 2/3/4 项「二维码图片识别 / 托盘+自启+全局热键 / 恢复码缺口提醒」已完成并纳入本版；本批新增 UI 现代化与可访问性、导出落盘三态、自启失败重试、托盘缺失故障保护、系统模态框期间抑制失焦锁、泄密闸门扩展，以及统一图标与 NSIS/WiX 中文品牌安装包。当前工作区 `pnpm verify`、tray-check、smoke、io-check、release-check 与正式 `pnpm tauri build` 全部通过；0.4.0 NSIS、中文 MSI 与免安装 exe 已产出。剩余仅是真机人工验收项，见下方「0.4.0 终检结论与人工盲区」；细节与边界见 CHANGELOG [0.4.0]。**

**v1.1 第 2 项「二维码识别」已完成（纳入 0.4.0）：导入选择器第三卡「二维码图片（.png / .jpg）」，zxing-wasm 3.1.7 本地解码、wasm 自托管（`?url` 资源 + SHA-256 校验 + `wasm-unsafe-eval` CSP，两处：tauri.conf.json 与 index.html 的 meta —— dev 页面的 CSP 实际来自后者），识别结果走与 Aegis/迁移同一张预览清单（`src/core/qrimport.ts` 纯函数路由，查重/逐条拒绝/知悉全复用）。当前 HEAD 的 io-check [5] 段与 release-check 4b 段已实跑通过。真机盲区：实拍图识别率未量化（见 CHANGELOG [0.4.0]）。**

**v1.1 第 3 项「托盘 + 自启 + 全局热键」已完成（纳入 0.4.0）：托盘/关窗到托盘/自启/热键全部保守默认（关窗到托盘默认关 = X 语义不变，托盘默认开是唯一可见变化），决策住 vault payload、Rust 只执行；capabilities 只加 `core:event:default`；single-instance 双开改为聚焦既有实例。「藏进托盘即锁屏」走 window blur 路径（评审探针实证 visibilityState 保持 'visible'、visibilitychange 不触发，口径与实锤断言见 CHANGELOG [0.4.0] 与 tray-check H 段）。当前 HEAD 的 tray-check、smoke、io-check 已实跑通过；剩余真机盲区（托盘菜单点击、真实重启自启、热键被占用）见下方「托盘/自启/热键 真机盲区」一节。**

**v1.1 第 4 项「恢复码缺口提醒」已完成（纳入 0.4.0）：`src/core/recoveryhint.ts` 纯字符串判定内核（启发式 issuer 子串清单，空 issuer 永不命中）+ `TotpEntry.recoveryHintAckedAt` 可选字段（向后兼容，`VAULT_VERSION` 保持 1；已知降级 = 旧版读新库再写回丢 ack，提示可能复现，仅 UX 无损）+ 导入预览（`planImport` 预写 ack = 预览即送达）与录入/编辑表单（「知道了，不再提醒」条目级 ack 去重）两路非阻塞提醒，出码主路径零改动（抽屉/列表/导出一律不提醒）。当前 HEAD 的 smoke 第 8 段与 io-check [2] 负向控制已实跑通过。同批落地「审查还账 8 项实锤」修复（IPC async 档不再冻 UI、SNTP 毒 T2 设防、解锁后 `vaultExists` 补设、剪贴板读失败覆盖、迁移短种子候选层拒收等，见 CHANGELOG [0.4.0] 修复段）。**

**回归判定（历史环境故障，已根修）：恢复码批之后的一次真窗口回归与基线冒烟曾因 vite dev server 不在 5173 监听而失败，根因是运行前提缺失，不是产品缺陷。三个真窗口脚本后来都已补 `Ensure-DevServer` 自举；这段历史不代表 0.4.0 本轮回归已经通过。**

### 0.5.0 当前收口（2026-11-25，已发布，仅 Windows x86_64）

- **版本**：`package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock` 均为 `0.5.0`；本轮未升版本、未改 UI/算法/加密语义/数据格式版本或 Rust 普通写路径，只收口三份文档。
- **行为口径**：无库首启直接进空列表；桌面端首次添加/编辑/导入确认先构造候选负载并弹极简主口令框，取消保留草稿且不建库，失败不转内存；`vault.init` 成功即解锁。已有库启动仍先解锁。恢复码只随完整加密 `.lotp` 保存，跨应用导出排除；旧版降级写回会丢 `recoveryCodes`。
- **文档收口实跑证据**：
  - `pwsh -NoProfile -Command '$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"; pnpm verify'` 退出码 0：环境自检通过，泄密扫描 162 文件，22 个前端测试文件 / 396 条通过，Rust 全工作区 67 条通过且 1 条 ignored，`tsc` 与 `vite build` 通过。
  - `node scripts/selftest.mjs` 退出码 0：共 28 组向量，不一致 0 组。
  - 版本一致性脚本输出 `package/tauri/cargo/lock` 均为 `0.5.0`，`consistent: true`。
- **本轮未执行**：`tools/smoke.ps1`、`tools/io-check.ps1`、`tools/tray-check.ps1`、`tools/ui-shots.ps1`、`tools/release-check.ps1`、`pnpm tauri build`。实现轮已有这些检查的通过记录（含 0.5.0 NSIS 1.98 MiB / 中文 MSI 2.61 MiB），但文档收口不把它们冒充成本轮重跑。
- **未覆盖项**：除下文原生 OS 人工盲区外，新增一项需发布前确认——用 0.4.0 旧版二进制实际降级读写 0.5.0 新库，验证 `recoveryCodes` 丢失边界；本轮未执行。恢复码不进入 Aegis/Google 迁移/otpauth 导出，因此跨 App 迁移不是完整恢复码备份。
- **已发布**：四套真窗口脚本、`ui-shots`、`pnpm tauri build` 与 `release-check` 已在最终提交上重跑全绿，产物体积/SHA-256/签名状态已回填 CHANGELOG [0.5.0]；已按用户指令提交、推送、打 tag `v0.5.0` 并创建 GitHub Release（仅 Windows x86_64 三项产物）。发布说明写明首次保存行为变化与恢复码边界。剩余开放项：原生 OS 与旧版降级人工验收、三项产物未签名、其他平台未发布。

## 铁律（违反其中任何一条，这个项目的存在理由就没了）

1. **不读、不复制、不引用真实凭据。** 本机另有一套加密凭据体系（Obsidian 库里的密文容器 + `$DSH_HOME\secure\` 下的明文正本）——**它的具体地址不属于本仓库，这是有意的，连路径都不要写**。本仓库的任何代码路径都不该去读那个容器或正本，连"顺手看一眼确认字段"也不行。本 App 与密码本之间没有任何程序化通道，这是设计，不是遗漏。
2. **不要把任何真实种子写进代码、测试、日志、截图、提交信息、对话。** 测试与冒烟只用 RFC 6238/4226 的官方演示种子 `GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ`（它是公开文档里的常量，谁都能查到）。RFC 覆盖不到的格式（如 `otpauth-migration://`）允许用**公开仓库的公开演示向量**（scito/extract_otp_secrets 的 `example_export.txt` 一族），出处必须逐条注明在测试文件头 —— 这是 0.3.0 终审补明的口径，`tests/migration.test.ts` / `tests/qr.test.ts` 已经这么用。
3. **口令不回显**：`tools/*.ps1` 里连调试信息都只报字符数，不报内容。保持这个习惯。
4. **`tools/` 是开发脚手架，不进产品、不进 bundle。** 里面那个 `LOCALOTP_VAULT_DIR` 旁路只在 `#[cfg(debug_assertions)]` 下编译，正式构建没有这条通路 —— 不要为了测试方便把它挪到 release。
5. **debug 构建的便宜 KDF（`dev_default()`，N=2^14）只对"明确指定的临时目录"生效**；落到 `%APPDATA%` 真库目录时一律满档 N=2^17。别放开这个条件，否则一次随手 `tauri dev` 就会把用户真库的 KDF 弱化。

## 常用命令

```powershell
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"   # 每台机器 cargo 都不在 PATH 里，先补
pnpm check:env     # 固定工具链、当前平台 target、Tauri CLI 与系统前置
pnpm verify        # 环境 + 泄密扫描 + 前端构建/测试 + Rust 全工作区测试
pnpm test / pnpm test:rust / pnpm build / pnpm tauri dev / pnpm tauri build
node scripts\selftest.mjs                     # 28 组官方向量对拍
node scripts\selftest.mjs <BASE32>            # 额外打印 T−1/T/T+1 现场对码表，可与手机 Aegis 比
pwsh -NoProfile -File tools\smoke.ps1         # 真窗口端到端冒烟（打 dev 实例 + 临时库目录；断言条数随版本走）
pwsh -NoProfile -File tools\io-check.ps1      # 导入导出真窗口验收（加密 vault 导入/导出全链路）
pwsh -NoProfile -File tools\release-check.ps1 # 正式构建体检（跑完自己清掉测试库）
```

2026-11-24 开发环境基线：Node 24.19.0、pnpm 11.22.0、Rust stable 1.100.0（含 rustfmt/clippy）。Windows target 为 `x86_64-pc-windows-msvc`；Android 的 `aarch64/armv7/x86_64-linux-android*` 与 iOS 的 `aarch64-apple-ios` / `aarch64-apple-ios-sim` / `x86_64-apple-ios` 已安装，`lotp-store` 与 `lotp-aegis` 在六个移动 target 上均 `cargo check` 通过。历史 Rust 代码尚未全量 rustfmt，CI 暂不设格式硬门槛，但 Clippy 已纳入 Windows/macOS 闸门。

真窗口脚本的覆盖范围见上方「0.6.0 本地验收」。修改 `.ps1` 后，用 PowerShell 7 检查脚本语法。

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
- **`vault.lotp.bak` 与 `vault.escape.lotp` 是两个角色，不许合并**（2026-11-26）：`.bak` 是每次写入都轮换的断电回滚件，活不过第一次成功写入；逃生件只在「关闭应用锁」这条路径上刷新，`write_atomic` 永不触碰它。谁"顺手"让普通写入也更新逃生件，它就退化成另一份 `.bak`，DPAPI 失效时最后那道凭证会被后续写入覆盖掉。这条分工原本写在 `store.rs` 的长注释里，0.7.1 精简体后长注释只保留在 git 历史（`git show v0.7.0:src-tauri/crates/lotp-store/src/store.rs`），行为仍由 `store_contract.rs` 的 `escape_copy_survives_later_writes_…` 钉（同一批写入里 `.bak` 变了而逃生件没变）。
- **`Status` 里"结构完整"与"解得开"不许混着说**：`escape_available` 只做了头部解析与长度自洽，GCM 标签要到 open 才校验，解开它还依赖关闭应用锁那一刻的主口令 —— 所以 true 不等于"可以恢复"。契约测试同时钉了正反两面（改标签/改 salt 仍是 true，改 version/blen 才 false），就是为了拦住"把这个字段拿去承诺用户"的下一次改动。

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
| 想给 `vault.device` 加个 `.orphan-*` 后缀，用 `Path::with_extension` 一行搞定 | 它会把这个 Path 最后一段（`vault.device`）的**整段扩展名**替换掉，产出 `vault.orphan-*` —— 名字里既没有 `vault.device` 也没有 `.lotp`，两道泄密闸门当场瞎掉：`.gitignore` 里 `vault.device` 是精确名匹配、S3 正则 `vault\.device$` 锚在行尾。本轮实测（`git check-ignore -v` + 按 `scripts/check-no-secret.mjs:188` 那条正则逐名跑 node）：`vault.escape.lotp` 与 `vault.device.orphan-1-2-aa.lotp` 两道都命中，去掉 `.lotp` 后缀的 `vault.device.orphan-1-2-aa` 两道都看不见。隔离件里是 DPAPI 密文，掉出闸门视野就是往"顺手 commit"的方向开门 —— 改法只许**字符串拼接**，`store_contract.rs::orphan_copies()` 把前缀与后缀一起钉死 |
| 把「忙」当「失败」报给用户，代价不只是文案 | 草稿写入器拿到 false 就 `notify('failed')` 并只留一个手动重试按钮，而 `#draft-lock-pending` 那张模态还在 —— 空闲锁、失焦锁、托盘、`Ctrl+L` 全被开头那句 `if ($('draft-lock-pending')) return` 变成 no-op；退出流程又正 await 同一条 flush，Rust 侧退出闸门没有超时（只在 JS 显式 finish/cancel 才推进）⇒ 应用退不出去。所以 `persist` 拆成三态（`src/persist-busy.ts`），忙自动短延迟重试、模态另配常驻「丢弃草稿并立即上锁」。同一个坑的姊妹条：防抖 timer 与忙等待 timer 若共用一个变量，忙睡途中一次按键的 `clearTimeout` 会让那条 Promise **永不 settle**，之后所有 flush 复用同一具死 Promise（`tests/draft-writer.test.ts`「timer 分家」钉住） |
| 在 `src-tauri/src/*.rs` 里找不到内联测试模块 / 想新增 Rust 单测 | 0.7.1 起单元测试搬到 `src-tauri/unit-tests/`（壳与 SNTP）和 `src-tauri/crates/lotp-store/unit-tests/`（信封与 KDF），生产文件只用 `#[cfg(test)] #[path = "..."] mod tests;` 挂载；新单测放对应 `unit-tests/` 目录，集成契约测试放 `crates/*/tests/`。别改回内联（会把生产文件体积涨回去） |
| 改 `src/styles.css` 时整个文件只有一行、无从下手 | 0.7.1 起样式以 esbuild 压缩后的单行形态入库。改前先格式化展开，改完跑 `pnpm minify:css`（`scripts/minify-css.mjs`）恢复紧凑形态，再 `pnpm build` |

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
3. **真窗口验收串行运行**。debug 与 release 可能争用同一个 WebView2 用户数据目录。使用隔离测试账户或脚本支持的临时库，测试实例走正常退出流程，等写盘结束。若日常使用的 LocalOTP 正在运行，另约测试时间。需显示窗口时优先使用副屏。

要真并行，用 worktree 而不是共享目录：

```powershell
git worktree add ..\2FA-feat-import -b feat/import-export
```

换机器 / 离线传给别的 agent（不需要远端）：

```powershell
git bundle create ..\localotp.bundle --all      # 对方：git clone localotp.bundle 2FA
```

2026-11-24 已按用户批准推送到私有仓库 `EDboy-616/localotp`，默认分支已切为 `main`，旧分支 `zcode/demo1` 保留（**更正**：该分支已于 2026-12-14 按用户要求删除，尖端 `18a09ca` 当时已是 `main` 祖先、无独有提交；本条其余内容仍准确）。推送前执行了 `pnpm check:secrets` 全仓扫描。`.github/workflows/ci.yml` 曾随首次推送触发（windows 跑 Rust 测试、ubuntu 跑前端测试 + 泄密扫描；测试条数随版本走，不写死在文档与 workflow 名里）。**2026-12-17 已删除该工作流并在仓库设置关闭 Actions**：仓库策略只允许 `EDboy-616` 本人名下的 actions，`actions/checkout`、`pnpm/action-setup`、`actions/setup-node`、`dtolnay/rust-toolchain`、`Swatinem/rust-cache` 一律被拒，CI 跑不起来；失败运行记录与未读通知已清理，本地 `pnpm verify` 与 `selftest` 是唯一硬闸门。

**`gh` CLI 其实已登录，但 `gh auth status` 会报 "You are not logged into any GitHub hosts"** —— 这是 **PATH 造成的假象**：gh 是 scoop 装的（`%USERPROFILE%\scoop\apps\gh\current\bin\gh.exe`），scoop shims 在用户 PATH 里，但某些子进程（agent 沙箱子进程）继承不到 ⇒ 看起来像没装。用**绝对路径**调 gh 即可（`gh run list --repo EDboy-616/localotp` 能查 CI 绿灯、能开 PR）。凭据在 git 里也可用：`git ls-remote --heads origin` 通即证连通。

**改 `.github/workflows/` 下的文件时，push 可能被 GitHub 拒收**（`refusing to allow an OAuth App to create or update workflow ... without workflow scope`）—— 这是**凭据 scope 不够，不是代码问题**。本机同时存在两个 GitHub 令牌：gh 的（`gist, read:org, repo`，缺 `workflow`）与 Windows 凭据管理器里的（`gist, repo, workflow`）；git 的凭据助手默认指向 gh，于是永远挑中窄的那个，而 GCM 里宽的那个**只有请求带上仓库路径时**才被选中 ⇒ 必须显式开 `useHttpPath`。能推的写法（不改全局配置）：`git -c credential.helper= -c credential.https://github.com.helper=manager -c credential.https://github.com.useHttpPath=true push origin main`。查 scope 的办法：拿令牌打 `GET https://api.github.com/user` 读响应头 `x-oauth-scopes`。该说明曾见 README §6，已随 README 重写移除；完整口径以本节为准。

本轮工作树的 `git config --get core.hooksPath` 返回 `.githooks`，提交钩子会扫描暂存文件。新检出由 `pnpm install` 的 prepare 脚本配置此路径。全仓扫描可运行 `node scripts/check-no-secret.mjs`。

### 0.4.0 之后的纯重构轮（2026-11-24，已并入 main）

5 笔提交，**不改行为、不改算法、不改数据格式、不改版本号、不加依赖、不碰 Rust**：`6539c14`（抽 `src/filepick.ts`，三处原生文件选择器共用 `pickFilesNative(gate, accept, multiple)`，闸门仍由 `app.ts` 持唯一实例）→ `2752e1d`（`totp.ts` 抽私有 `inStepSeconds`）→ `f6899e1`（`base32.ts` 的 `LOOKUP` 改 `Object.create(null)`）→ `583e3ac`（`refreshCodes` 每帧每目只算一次 `secondsRemaining`、`BigInt(step)` 只转一次）→ `ea60cea`（`clipboardClearMs()` + `copiedToast(subject, res)` 收敛三处复制 toast）。`app.ts` 净减约 40 行。

接手者要注意的三个坑：

- `src/filepick.ts` **不自建闸门** —— 失焦锁抑制的闸门实例必须由 `app.ts` 注入（与保存对话框共用同一个计数器）。模块里再自建一个就会两处计数交错。
- `pickFilesNative` 里 `settled` 标志是承重的：`change`/`cancel`/`click()` 抛错三条路径都走同一个 `finish`，闸门 `enter`/`exit` 必须成对 —— 半开的闸门意味着失焦锁被永久抑制。
- 这轮只动了前端内部结构，**真窗口脚本与正式构建未重跑**（开发期 `tsc`/前端测试/`vite build`/`selftest.mjs` 全绿）。要重新发版或对外宣称产物更新，先把 smoke / io-check / tray-check / release-check 与 `pnpm tauri build` 重跑一遍。

### 方向 C「大码双栏」表现层改版（2026-11-24 改版实跑，未提交）

- UI 改版只落在 `src/app.ts`、`src/styles.css`、`index.html`（新增返回箭头 SVG）、五个真窗口脚本与 README/CHANGELOG/HANDOFF；`src/core/`、`src/platform.ts`、Rust、schema、数据格式均未改。随后 0.5.0 文档收口只改三处版本号、Cargo.lock 与文档。未新增群组/分组能力。
- 第二轮复审的高风险时序已闭合：`smoke.ps1` 在详情仍打开时直接上锁并解锁，再进入设置段；`ui-shots.ps1` 先拍独立详情，关闭并等焦点回退到 `#main-title` 后才拍宽窗主列表、再打开设置，不再让 inert 模态挡住后续操作。
- 前后端复审逐条修订：页头恢复「标题 / 标题下过滤计数」与右侧离线点，校时/未设防事实移到页脚次级状态；390px 恢复 22px 边距、8px 条目内距、40/44px 控件与 145px 单条；页脚回到内容流并恢复备份/设置（遮码为保留的产品入口，已同步进 C 原型）；品牌/设置图标换成 C 原型；搜索占位恢复「搜索」。另修复筛选计数、锁定同 task 清理与 session epoch 在途结果隔离、Shift+Tab/Esc、页脚 inert、解锁清空搜索。
- 最终实跑：PowerShell 7 中 `$env:PATH="$env:USERPROFILE\.cargo\bin;$env:PATH"; pnpm verify` 通过（21 个前端测试文件 / 381 条、Rust 全工作区、泄密扫描 162 文件、tsc/vite build）；`node scripts/selftest.mjs` 28/28 一致。
- `pwsh -NoProfile -File tools\ui-shots.ps1` 最终重跑通过，13 张截图落在 `.zcode/artifacts/ui/`；断言覆盖空库页脚/备份入口、两个导入 ID 各唯一、1040px 双列 43px、720px 单列 39px、主单元透明无阴影、详情倒计时与置顶原位更新、关闭详情焦点回退、普通 region、备份/返回标题焦点、720×560 设置保存按钮可见。复审新增几何断言实跑：宽窗 intro 62.390625px / 列表 y=210.390625；390px intro 31.89px / 列表 y=169.89、列表 x=22 宽 346、码字 x=30、控件 40/44px、单条 145px、页脚在 stage 内容流内。
- `pwsh -NoProfile -File tools\smoke.ps1` 全部通过：空库页脚、筛选计数 0→1、详情打开时锁定清理、lock Promise 未落定的同一 JS task 内模态/inert 已清、解锁后搜索清空、锁屏非 inert/口令可聚焦、遮码图标与文字、更多菜单方向键、Home、End、Esc、Tab、Shift+Tab、编辑与恢复码提醒、失焦/错口令、校时失败仍出码。`tools/io-check.ps1` 失败 0 项；`tools/tray-check.ps1` 含 A.5b 四个壳层开关与热键串默认几何可见。
- `pnpm tauri build` 正式构建成功，`pwsh -NoProfile -File tools\release-check.ps1` 全段通过（内嵌界面、满档 scrypt、正式 CSP 下二维码识别与并入）；脚本收尾后实测 app-data junction 已不存在、无 localotp 残留进程。未用 `cargo build --release` 代替。
- `pwsh -NoProfile -File tools\a11y.ps1 -Process localotp` 在临时库 dev 实例上实跑，UIA 树显示品牌/图标按钮、region 内容、页脚遮码与备份按钮均有可访问名称与几何矩形（空库搜索按设计隐藏）；同一条辅助命令里的页脚 CDP 几何查询因 PowerShell 引号拼接报错，未作为通过证据。
- stderr 复盘：`pnpm verify` 出现的 19 处临时夹具报告来自 `tests/secret-gate.test.ts` 的预期负向用例，不是仓库泄密；`execFileSync` 在子进程失败时默认把 stderr 透传，导致日志像失败。两个闸门测试 helper 已显式 `stdio: ['pipe','pipe','pipe']`，仍捕获并断言 status/stderr，但不再污染父进程 stderr；复跑 `pnpm verify` 退出码 0，负向夹具报告不再出现。
- 过程记录：首轮 smoke 抓到两个真实 UI 缺陷（`data-code` 放在包含秒数的按钮上导致取码混入倒计时；`applyMaskButton()` 清空后未重建文字），均已修复并重跑通过。另有一次复用了未刷新的 Vite 进程，重启 dev server 后通过；最终结果来自新起实例。开发期 debug exe 先用 `cargo build --manifest-path src-tauri/Cargo.toml` 生成（`tauri build --debug` 的 bundle 形态走 tauri.localhost，不是 dev 脚本所需的 devUrl）。
- 未完成/盲区不变：原生文件选择/保存取消、系统模态框下失焦锁、真实重启自启、托盘菜单点击、被占用热键、隐藏 timer、实拍二维码、真实 Aegis 互测与手机对码仍需人肉；本轮没有提交或推送。

### 0.5.0 版本同步轮（2026-11-24 历史记录，已被后续实现轮取代）

以下是版本号同步时的旧记录；其后首次保存/恢复码/建库并发实现轮已重跑并通过，最新证据以上方「0.5.0 当前收口（2026-11-25，已发布，仅 Windows x86_64）」为准。

- `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 三处版本号改为 0.5.0；`cargo update --manifest-path src-tauri/Cargo.toml -p localotp` 输出 `Updating localotp v0.4.0 ... -> v0.5.0`，仅更新锁文件本地包，未升级依赖。
- PowerShell 7 逐项读取三份清单与 Cargo.lock，输出 `package/tauri/cargo/lock` 均为 `0.5.0`，`version consistency: PASS`；`cargo metadata --manifest-path src-tauri/Cargo.toml --locked --no-deps --format-version 1` 直接执行退出码 0，输出中本地包为 `localotp` 0.5.0。
- PowerShell 7 中执行 `$env:PATH="$env:USERPROFILE\.cargo\bin;$env:PATH"; pnpm verify`，退出码 0：环境自检通过、泄密扫描 162 文件、21 个前端测试文件 / 381 条通过、Rust 全工作区 65 条通过且 1 条 ignored、tsc 与 vite build 通过。`node scripts/selftest.mjs` 输出「共 28 组向量，不一致 0 组」。
- 未重跑真窗口脚本（ui-shots / smoke / io-check / tray-check / release-check），未执行 `pnpm tauri build`；0.5.0 安装包、SHA-256 与正式产物检查仍待发布轮完成。未修改 CI、工具链或算法，未提交、未推送。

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

1. **导入导出 + 备份通道已随 0.3.0 发版。** 支持 Aegis JSON、Google 迁移链接与迁移二维码。查重和导入规则见 `src/core/import.ts`，真窗口覆盖见 `tools/io-check.ps1`。真实 Aegis 文件互测与手机对码仍待验证。原生另存的现场证据见当前候选版 CHANGELOG。
2. 二维码识别（`zxing-wasm`，本地跑，不上传）—— **已完成（纳入 0.4.0）**：导入选择器第三卡「二维码图片（.png / .jpg）」，本地 wasm 解码（自托管 + SHA-256 校验，CSP 加 `'wasm-unsafe-eval'`，dev/release 两处），识别结果走同一张预览清单（查重 / 逐条拒绝 / 知悉全复用，链接原文不回显）。分层：路由在 `src/core/qrimport.ts`（纯函数）、wasm 装配与多图解码在 `src/qrdecode.ts`（UI 层，与 `src/qr.ts` 同位）、app.ts 只加选图 helper 与第三卡；Rust 零改动。真窗口覆盖：io-check [5] 段 + release-check 4b 段，当前 HEAD 已通过。真机盲区：倾斜/反光/低对比度实拍图识别率未量化，WebP 不支持（内置解码器格式边界，选择器只放行 PNG/JPG）。
3. **托盘 + 自启 + 全局热窗 —— 已完成（纳入 0.4.0）**：设置面板「托盘与自启」区（只桌面壳渲染）；托盘/热键/自启全部 Rust 侧执行，capabilities 只加 `core:event:default`；关窗到托盘默认关（X=退出语义逐字节不变）、托盘默认开（唯一可见变化）、自启与热键默认关。决策住 vault payload（schema.ts `VaultSettings` 加 5 字段 + `normalizeSettings` 归一化，老库照读），Rust `ShellPrefs` 只存最近推送状态、不加语义校验。锁定态启动先按出厂默认跑、解锁后补推（如实降级）。single-instance 双开改「聚焦既有实例」。真窗口覆盖 `tools/tray-check.ps1`，当前 HEAD 已通过；剩余真机盲区见上方「托盘/自启/热键 真机盲区」一节。
4. **恢复码缺口的显式提醒 —— 已完成（纳入 0.4.0）**：GitHub 这类站点只有种子没有恢复码 = 单点。判定内核 `src/core/recoveryhint.ts`（`RECOVERY_HINT_ISSUERS` 启发式 issuer 子串清单初版 + `needsRecoveryHint`，空 issuer 永不命中；是启发式不是站点数据库，误报代价 = 一行提示，改一行常量即修）；schema 加 `TotpEntry.recoveryHintAckedAt` 可选字段（向后兼容，`VAULT_VERSION` 保持 1；已知降级 = 旧版读新库再写回丢 ack，提示可能复现，仅 UX 无损）；两路非阻塞提醒——导入预览（命中行尾注 + 注记汇总，`planImport` 预写 ack = 预览即送达，并入后不再轰炸）、录入/编辑表单（issuer 字段正下方提示行 + 「知道了，不再提醒」linklike，未点保存保持 null，复现被结构性限定在用户主动打开的表单里）；范围：抽屉/列表/导出对话框一律不提醒（导出格式本来表达不了该字段，无新增排除项）。真窗口覆盖：smoke 第 8 段 + io-check [2] 负向控制，当前 HEAD 已通过。真机盲区：提示行视觉布局（见未解决清单第 12 条）。能力与边界见 CHANGELOG [0.4.0]。
5. **Windows 候选版交给用户本地试用后，再处理首录高级参数。** 让手填算法、位数和周期在第一次保存前可见，实时预览、加密草稿和最终条目使用同一套参数。原生安装、卸载、覆盖升级、SmartScreen 及真人读屏的现场验收记录见 [CHANGELOG](CHANGELOG.md)。
6. 手机端计划复用 `src/core/` 做离线验证码器。独立工作树 `codex/mobile-port-wip` 保留原型，尚待主线集成。先验证目标 WebView 的 WebCrypto 支持，或为 `src/core/hotp.ts` 接入可替换实现。Windows 在线更新仍在讨论，状态见 [2026-11-25 交付记录](docs/handoffs/2026-11-25-windows-0.6.2.md)。

`DESIGN.md` 是开工前的设计稿（v0.1，里面"一期做 PWA"的判断已被用户 2026-11-22 的"先做桌面端"取代）—— 留作决策考古，不作现状说明。
