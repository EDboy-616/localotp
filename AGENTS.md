# AGENTS.md —— 给进这个仓库干活的任何 agent（含人）

**先读这一页，再读 [`HANDOFF.md`](./HANDOFF.md)**（状态、命令、踩坑表、验收对照）。`README.md` 是给用户看的能力与边界，`DESIGN.md` 是开工前的设计稿（已有两处被实现取代，别照它写代码）。

Windows x64 **0.7.1** 已发布，提供 NSIS 与免安装 EXE。首次保存直接由 Windows 账户保护，应用锁可选。保管层自动更新 `vault.recovery.lotp`，用于本机恢复。关闭应用锁时保留 `vault.escape.lotp`，它记录关锁时点。普通写入还轮换 `vault.lotp.bak`，用于写入回滚。验收和产物校验值见 [HANDOFF.md](HANDOFF.md) 与 [CHANGELOG.md](CHANGELOG.md)。

## 为什么这个仓库规矩多

它将来的用途是把**真实 2FA 种子**存在用户本机。所以这里的风险排序跟普通项目不一样：

| 排序 | 风险 | 后果 |
|---|---|---|
| 1 | 真种子进了代码/测试/日志/截图/提交信息 | **不可逆** —— 历史里删不干净，等于把种子公开 |
| 2 | 算法口径偏离 RFC 6238 | 出的码不对，用户会以为密钥抄错，信任崩塌 |
| 3 | 加密/锁定路径被改动而契约测试没跟着改 | 用户库打不开 = 数据没了 |
| 4 | UI/文案 bugs | 可修，代价最小 |

**改动前按这张表自问一句：我这次动的是第几层。**

## 五条铁律（不可协商，前四条会被 pre-commit 拦）

1. **不读、不写、不引用真实凭据。** 本机另有一套加密凭据体系，它的**路径与内容都不属于本仓库**（连"顺手读一下确认字段"也不行）。本 App 与它没有任何程序化通道 —— 这是设计，不是待办。
2. **测试只用公开常量。** RFC 6238 附录 B 表 1（`GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ` 一族）与 RFC 4226 附录 D；RFC 覆盖不到的格式（如 `otpauth-migration://`）允许用**公开仓库的公开演示向量**（scito/extract_otp_secrets 的 `example_export.txt` 一族），出处必须逐条注明在测试文件头 —— `tests/migration.test.ts` / `tests/qr.test.ts` 已是这么用的口径。要新种子就自己造随机串放临时目录。
3. **口令与种子不回显。** 脚本/日志里只报长度、报"对不对"，永不报内容。`tools/*.ps1` 已经这么做，保持。
4. **`vault.lotp` / `clock.json` 永不入库**（`.gitignore` 已挡；`scripts/check-no-secret.mjs` 会再拦一道）。2026-11-26 起这个家族又多两个**含密文**的名字：`vault.escape.lotp`（关闭应用锁留下的逃生件）与 `vault.device.orphan-*.lotp`（孤儿设备密钥的隔离副本）。两者都靠 `.gitignore` 的 `*.lotp` 与闸门 S3 的文件名判据（原文见 `scripts/check-no-secret.mjs:188`）命中 —— 本轮实测：`git check-ignore -v` 对 `vault.escape.lotp` 和 `vault.device.orphan-1-2-aa.lotp` 都报 `.gitignore:8`，S3 那条正则对这两个名字也判 CAUGHT；而**去掉 `.lotp` 后缀**的 `vault.device.orphan-1-2-aa` 两道闸门都看不见（NOT IGNORED / MISSED，同样本轮实测）。所以**隔离副本必须以 `.lotp` 结尾是承重的**，改名前先读 `store.rs` 的 `quarantine_orphan_sidecar` 注释，那里写了为什么 `vault.device` 的精确匹配看不见任何带后缀的名字。
5. **`tools/` 是开发脚手架**：不进产品、不进 bundle、不进 Rust 依赖图。里面那条 `LOCALOTP_VAULT_DIR` 旁路只在 `#[cfg(debug_assertions)]` 下存在，**别为了测试方便挪到 release**；便宜 KDF 只对临时目录生效，落到真库目录一律满档 scrypt。

## 动手前

```powershell
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"   # cargo 一般不在 PATH
pnpm install          # prepare 会把 core.hooksPath 指到 .githooks
pnpm verify           # 环境自检 + 泄密扫描 + tsc + vite build + 前端测试 + Rust 全工作区测试，一条命令（条数随版本走，不写死在文档里，以输出为准）
```

**跑 `pnpm verify` 绿了再提交。** 只想跑单项：`pnpm test` / `pnpm test:rust`（注意必须带 `--workspace`，这个脚本已经带）/ `pnpm check:secrets`。

## 结构上的不变量（破坏其中任何一条，先讨论再动手）

- `src/core/*.ts` **不 import 任何平台模块**（无 `@tauri-apps/*`，无对 `window` / `document` 的 ES import）。平台能力经 `globalThis` **可选探测并带降级**（`clipboard.ts` 的 navigator/document 兜底、`schema.ts` 的 `randomUUID` 兜底），时钟函数以参数注入、允许 `Date.now()` 作缺省。**已知硬依赖**：`src/core/hotp.ts` 的 `globalThis.crypto.subtle` 缺失即抛错且无注入口，出码主路径因此绑死 WebCrypto —— 手机端复用前必须先补注入或确认目标运行时有 polyfill。平台适配只准待在 `src/platform.ts`，UI 只准待在 `src/app.ts`。这是"二期手机端能复用内核"的前提。（文档里引用源码位置只写文件与符号名，不写行号——精简体后行号会漂。）
- **Rust 侧完全不懂条目语义**：IPC 收发的 payload 就是一个 JSON 字符串，schema 的权威定义只有 `src/core/schema.ts` 一处。别在 Rust 里加字段校验，会出现两边打架的口径。
- **保管层契约测试有两份**并且语义一一对应：`tests/vault.test.ts`（内存后端）与 `src-tauri/crates/lotp-store/tests/store_contract.rs`（真文件）。换后端实现必须两份都绿。
  - 本机自动备份、关闭应用锁的口令副本和隔离件都是文件层语义。真实文件后端的检测、隔离和恢复由 Rust 契约覆盖。改动状态映射时，两份契约都要通过。
- `scripts/selftest.mjs` 是**独立第二套实现**（node:crypto + 自带 Base32），不是被测代码的镜像。改算法只动一边，对拍立刻红 —— 这是刻意的，别把它改成 import 生产代码。
- 出码路径**永不依赖网络**。校时失败只降级、只说实话，不弹阻塞对话框、不拒绝出码。
- 格式变化必须**向后兼容**：`.lotp` 的 `version` 与 `clock.json` 的 `version` 一旦递增，旧文件还要能读或者明确报错，不许静默读错。

## 代码风格与体积约定（0.7.1 起）

- **生产源码保持紧凑**：0.7.1 把生产源码（`src/**/*.ts` + `src/styles.css` + `src-tauri` 生产 `.rs`）从 542,357 字节压到约 378,000 字节（−30%）。新代码不要再堆长篇注释：每个核心生产文件只在顶部保留 1 行说明不变量/口径；详细依据写进 `CHANGELOG.md`、`HANDOFF.md` 或函数/测试名里。不要为了“补文档”把注释量涨回去。
- **Rust 单元测试不写在生产文件里**：壳/SNTP 测试放 `src-tauri/unit-tests/`，`lotp-store` 的信封/KDF 测试放 `src-tauri/crates/lotp-store/unit-tests/`，在生产文件里用 `#[cfg(test)] #[path = "../unit-tests/xxx.rs"] mod tests;` 挂载；集成契约测试仍在 `crates/*/tests/`。新增内联测试请直接放到对应 `unit-tests/` 目录。
- **`src/styles.css` 是压缩后的单行文件**：手工修改前先格式化展开，改完执行 `pnpm minify:css`（`scripts/minify-css.mjs`，走 vite 自带的 esbuild）恢复紧凑形态，再跑 `pnpm build`。
- **TypeScript 保持单行 import 等紧凑写法**；改完以 `pnpm verify` 为准，不要凭文件大小目测。

## 提交与分支

- **远端为私有仓库 `EDboy-616/localotp`**（2026-11-24 用户批准推送），默认分支 `main`；`next` 作预发布分支。旧分支 `zcode/demo1` 已于 2026-12-14 按用户要求删除（其尖端 `18a09ca` 当时已是 `main` 祖先、无独有提交，删除未丢任何工作；要恢复只需 `git push origin 18a09ca:refs/heads/zcode/demo1`）。协同仍优先同一个工作目录 / `git worktree` / `git bundle`，三条硬规矩与具体搬法见 `HANDOFF.md` 的「多 agent 协同」节。发版流程（版本号、tag、GitHub Release 资产与本地交付目录）见 [CONTRIBUTING.md](CONTRIBUTING.md)。
- 直推 `main` 可以（单人项目）；要并行就开短命分支 + worktree，一个功能一个。
- 提交信息写清**为什么**，不写"update code"。修掉自己写的 bug 时，把它归到 CHANGELOG 的「修复」段 —— 这个仓库的 CHANGELOG 是诚实清单，不是营销稿。
- 版本号在 `package.json` + `src-tauri/tauri.conf.json` + `Cargo.toml` + `Cargo.lock` **四处**，发版时一起改；自动同步校验尚未实现，当前靠人工比对（见 `CHANGELOG.md` [0.5.0] 验证节）。
- 不要跑 `cargo build --release` 当产物 —— 只认 `pnpm tauri build`（原因见 HANDOFF 的踩坑表）。

## v1.1 的既定顺序（要插队先说明理由）

1. **导入导出 + 备份通道**（Aegis 加密 JSON、`otpauth-migration://`）—— **已完成，随 0.3.0 发版**（当初"只能录进来、没有出口"是最大的风险面，比任何功能缺失都严重）。
2. 二维码识别（`zxing-wasm`，本地跑，绝不上传）—— **已完成，纳入 0.4.0，自动闸门与正式构建已通过**。
3. 托盘 + 自启 + 全局热窗 —— **已完成，纳入 0.4.0，自动闸门与正式构建已通过**。
4. 恢复码缺口提醒 —— **已完成，纳入 0.4.0，自动闸门与正式构建已通过**。
5. 手机端：复用 `src/core/`，只做"出码器"，不做密码管理器。

明确**不做**：云同步、忘记密码找回、遥测/统计/崩溃上报、MD5/SHA320 之类非标参数。这些不是排期问题，是立场问题。

## 边界

- 不要为了"看起来更完整"往界面里加预置条目、示例账号、演示种子。出厂必须是空的。
- 不要把任何本机绝对路径写死进代码/文档（跨两机开发，S4/S5 判据会拦）。用 `%USERPROFILE%` / `$DSH_HOME` / Tauri 的 `app_data_dir()`。
- 改了 `src/core/` 或 `lotp-store` 而**没跑对拍与两套契约测试**的提交，视为未完成。
