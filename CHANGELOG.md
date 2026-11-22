# 更新日志

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [未发布]

### 新增：恢复码缺口提醒（v1.1 第 4 项）

GitHub 这类站点通常随 2FA 发放恢复码（备份码）——库里只有种子、没把恢复码另存一份，丢了种子就会被锁在账号门外。这条提醒把「去存恢复码」在两个入口说一句，非阻塞、可关闭、同一目标不重复轰炸；**出码主路径零改动**，不进 toast/横幅/抽屉/列表。

- **判定内核**：新增 `src/core/recoveryhint.ts`（纯字符串判定，零平台 API 零时钟零随机）。`RECOVERY_HINT_ISSUERS` 是小写 issuer 子串清单（github / gitlab / bitbucket / npm / google / microsoft / apple / amazon / aws / discord / cloudflare / stripe / binance / coinbase / kraken 初版），空 issuer 永不命中。它是**启发式**不是站点数据库：误报代价 = 一行提示，漏报 = 少提醒，改一行常量即修。
- **导入预览路径**：命中行在参数行尾附一句提示，注记区汇总一条「N 条来自通常随 2FA 发放恢复码的站点」；无新勾选项、无闸门。`planImport` 对命中候选把 `recoveryHintAckedAt` 预写为注入的 now —— **预览即送达**，并入后录入表单不再重复。
- **录入/编辑表单路径**：issuer 字段正下方渲染非阻塞提示行（匹配源 = issuer 输入框值 ∪ otpauth 链接解析出的 issuer），带「知道了，不再提醒」linklike 按钮；保存时点过才写 ack，未点保持 null —— 提示只会在用户主动打开的编辑表单里复现。已 ack 的条目不再显示。
- **schema 向后兼容**：`TotpEntry` 增可选字段 `recoveryHintAckedAt`（纯 UX，不碰种子与参数），`VAULT_VERSION` 保持 1 —— 旧库无此字段照读（validatePayload 补 null，`lastUsedAt` 同款写法）、带字段的负载往返保留、脏值回落 null。**已知降级（诚实记入）**：旧版应用读新库再写回会把 ack 丢弃（validatePayload 只认已知字段）→ 提示可能复现，仅 UX 无损。
- **范围**：抽屉/列表/导出对话框一律不提醒；导出格式（Aegis / 迁移）表达不了该字段，本来就不携带、无新增排除项。
- **验证**：`tests/recoveryhint.test.ts` 新建（命中/不命中口径、常量卫生、文案口径）；`tests/schema.test.ts` 钉住向后兼容三态；`tests/import.test.ts` 钉住 ack 预写与查重语义不变；`tools/smoke.ps1` 新增第 8 段（真窗口：提示行出现 → 加入保管库未禁用 → 点「知道了」消失 → 入库 → 重开编辑表单无提示）；`tools/io-check.ps1` [2] 段追加负向控制（issuer=IOCHECK 不命中 → 注记无恢复码字样）。本批结账实跑：`pnpm test` 349 条 / `pnpm test:rust` 62 条 / build / 泄密扫描 / smoke（含第 8 段）/ io-check（含负向控制，38 项）全绿。提示行的视觉布局（不遮挡、不顶开表单）属真机盲区，文本存在性已由 smoke 断言，可用 `tools/a11y.ps1` dump 树人肉核对。

### 新增：托盘、开机自启与全局热键（v1.1 第 3 项）

三件壳层事一并落地，设置面板新增「托盘与自启」区（只在桌面壳渲染，浏览器模式没有壳、没有这一区）。开关与热键串住 vault payload（老库无新字段照读、全部取保守默认），Rust 只执行决策、不加条目语义校验。

- **托盘（默认开，唯一可见变化）**：tauri 官方 tray-icon + muda（`tray-icon` feature，两只 crate 本就在依赖解析图里，无新增版本）。左键唤出主窗口；右键菜单「显示主窗口 / 立即上锁 / 退出」——「立即上锁」走 `emit → 前端 listen → doLock`，与 `Ctrl+L` 同一条路径，未设防会话与锁定屏下空操作。托盘图标与菜单点击是真机自动化盲区，留人肉验收（见 README §2.2 / HANDOFF）。
- **关窗到托盘（默认关）**：X 的既有语义（退出）逐字节不变；开了之后 X=隐藏到托盘，隐藏触发真实 `blur` → 失焦锁照旧生效，唤出落在解锁屏（`tray-check` H 段有加密会话实锤断言）。机制口径（评审探针实证，版本钉死）：tao-0.37.3 的 hide 只 `ShowWindow(SW_HIDE)`，不动 WebView2 controller 的 IsVisible（wry-0.57.3 只有 `webview.set_visible` 才调），所以 `visibilityState` 保持 `'visible'`、`visibilitychange` 永不触发——锁走的是 `window.addEventListener('blur')`，不走 visibilitychange。托盘关掉时这项被强制关（前端 `normalizeSettings` 归一化 + Rust 双保险）——没有图标时把窗口藏起来等于窗口凭空消失。三件里其余开关默认全关是刻意的：出厂值不改变任何现有窗口行为与冒烟脚本断言路径。
- **开机自启（默认关）**：tauri-plugin-autostart，写**当前用户** `HKCU\...\Run`（值名 `LocalOTP` = productName，值是当前 exe 路径），免管理员，取消勾选即删。注意在哪个 exe 上勾的记的就是哪个 exe 的路径（debug 实例上勾的，重启拉起的是 debug 版）。
- **全局热键（默认关）**：tauri-plugin-global-shortcut，默认 `Ctrl+Alt+O` 可改，窗口隐藏时也能系统级唤出。注册失败（组合串非法/被占用）在保存时当场报错并保持原热键状态——先注册新键、成功才释放旧键——**绝不假装注册成功**。
- **新增 single-instance 插件**：双开从「两个实例抢 WebView2 用户数据目录的未定义行为」（HANDOFF 踩坑表）变成确定的「聚焦既有实例后退出」，注册顺序放第一位（官方要求）。多实例脚本纪律不变（开工先杀实例）。
- **capabilities 只加 `core:event:default`**（前端 `listen` 托盘上锁事件用）：自启/热键/托盘可见性/关窗拦截全部在 Rust 侧执行，前端只经自研 `shell_apply_settings` / `shell_set_autostart` 推决策结果，插件命令权限一个没开。
- 锁定态启动时库里设置读不到，托盘/热键先按出厂默认跑，解锁后补推——如实降级，非静默。
- 新增 `tools/tray-check.ps1`（真窗口验收，30 项断言，详见其文件头）；`tools/smoke.ps1` 零改动照绿——设置面板新控件只追加在既有控件之后，`SetSettings` 按索引定位的假设未移位。

### 新增：二维码识别（v1.1 第 2 项）

导入选择器追加第三张卡「二维码图片（.png / .jpg）」：从截图或相册导出的本地图片里识别 `otpauth://` 与 `otpauth-migration://` 链接，可一次多选。识别出的内容走与 Aegis / 迁移粘贴**同一张**逐条预览清单（查重键、逐条拒绝、知悉语义全部复用，链接原文不回显），不另起一套。

- **绝不联网的硬保障**：zxing-wasm 默认从 jsDelivr CDN 取 wasm —— 这里改为自托管：wasm 资源由 vite `?url` 导入打进产物（build 进 `dist/assets/`），喂给 wasm 前按包导出的 `ZXING_WASM_SHA256` 做 SHA-256 校验（npm 安装是信任根，校验防资源损坏与版本错配，不防 npm 供应链本身）。CSP 的 connect-src 保持 `'self' ipc: http://ipc.localhost` 无 CDN 域名，误配也发不出去；io-check 的 shim 带 fetch 外联护栏，识别期间任何非同源请求当场红。
- **CSP**：`script-src` 追加 `'wasm-unsafe-eval'`（MDN 口径，有 CSP 的页面编译 wasm 必需）。两处都改 —— `src-tauri/tauri.conf.json`（release 以响应头下发）与 `index.html` 的 CSP meta（**dev 页面的 CSP 实际来自这个 meta**，之前以为 dev 无 CSP 是错的）；漏一处 wasm 编译就被拦。
- **分层**：识别路由进 `src/core/qrimport.ts`（纯函数，零平台 API，与 core 同口径）；wasm 装配与多图解码在 `src/qrdecode.ts`（UI 层，与 `src/qr.ts` 同位，wasm 字节来源可注入）；`src/app.ts` 只加选图 helper 与第三卡。Rust 侧零改动。
- **失败路径诚实**：图片读不出来、图里没有二维码、链接不被识别（非 otpauth 文本）、HOTP/Steam/坏参数，全部逐条点名带理由，整批不抛异常；解码器装不起来（资源校验失败）整批显式报错。GA 分批导出的多张码按 batch_id 聚合对账：整批都识别到了不打扰，缺张才逐批点名一次「声明共 N 张，只收到 X 张」，绝不逐枚重复一句与事实相反的「只有这一张」。
- 已知边界：输入只收 PNG / JPG（内置解码器走 stb_image 一族，不支持 WebP，选择器不放行假装支持）；倾斜/反光/低对比度实拍图的识别率未量化，需人肉验一次。

### 修复（tools 脚手架，都是 release-check 的潜伏 bug，本轮跑识别段时被暴露）

- 3.3/5.1 的口令字段选择器未带 `.dialog` / `.gate` 作用域：解锁屏字段 boot 时就 hidden 常驻 DOM，裸选择器的 `ns[0]` 命中隐藏框，`focus()` 恒 NOFOCUS，口令根本没输进去（smoke.ps1 的同类调用早就是作用域写法）。
- 3.4 的等待条件是「文本里出现库里还没有条目」—— 那是对话框背后条目页的空态文案，派生期间就可见，等于不等完成就 break，把中间态当完成态（连锁 4.1 加码对话框打不开、4b 计数错位、5.2 匹配不到条目）。改为等真实完成信号：对话框关闭 + 未设防横幅消失。

### 修复（tools 脚手架，启动前提自举：vite 不在听时冒烟/托盘验收必红）

- `tools/smoke.ps1` 与 `tools/tray-check.ps1` 只拉 debug exe、不自举 vite dev server（`smoke.ps1` 注释原话「dev 服务器是本脚本的运行前提，不是脚本能自起的」），环境里没有 `pnpm dev` 在跑时（上一轮收尾收掉、CI/新终端首跑）脚本直接抛「vite dev 服务器未在 5173 端口运行」。三个真窗口脚本里只有 io-check.ps1 有自举。移植 io-check 已验证的 `Ensure-DevServer` 同款实现（从 tauri.conf.json 的 build.devUrl 解析端口，HTTP 探测就绪，启动即退出/60s 超时报日志），dev server 已在听就复用、只收自己拉的（`devOwned` 记账 + 进程树 taskkill），复用别人的不动不收；`Wait-DevPage` 的报错文案同步改口径（走到那里时端口已确保就绪，再失败是页面级问题）。实跑复验：`pwsh -NoProfile -File tools/smoke.ps1` 全段绿（含第 8 段）、`tools/tray-check.ps1` 30 项全绿，两者自举与收尾路径都走到了。

### 修复（审查还账：全局评审 8 项实锤，逐个最小修复）

- **14 个 IPC 命令全是同步档，实际内联在 UI 线程跑**（`src-tauri/src/lib.rs`）：tauri-macros 2.7.6 的 wrapper 把同步命令内联进主线程（wrapper.rs:50/425），原注释「跑在 IPC 工作线程」失实 —— I/O、scrypt 派生、SNTP 网络请求期间整个界面冻结。I/O+scrypt+网络命令标 `#[tauri::command(async)]` 走 sync_threadpool，纯内存的 `vault_lock` / `vault_path` / `vault_kdf` 保持同步，注释改为如实描述线程模型。
- **SNTP 毒 T2 不设防**（`src-tauri/src/clock.rs`）：秒字段早于 Unix 纪元的时间戳此前 debug panic / release 回绕成「未来」时间。`timestamp_to_unix_ms` 改 `checked_sub`，T2 与 T3 过同一道合理区间闸，防 ±27 年的 offset 被 `serializeClock` 持久化进 `clock.json`；单测补 None 用例。
- **解锁成功不补设 `vaultExists`**（`src/app.ts`）：boot 兜底路径（status / kdfLabel / clock.load 任一抛错）之后解锁，整会话按「未设防」运转 —— 编辑只进内存、关窗即丢、手动锁不可用。解锁成功本身就是库存在的证据，成功路径补设。
- **剪贴板读失败不覆盖**（`src/core/clipboard.ts`）：清除逻辑与注释承诺相反 —— `readText` 被拒时走 catch 不覆盖，一次性码留在剪贴板。改为读失败按「读不了」处理走无条件覆盖；该模块此前零直接测试，新增 `tests/clipboard.test.ts` 钉住全部清除分支。
- **迁移短种子候选层放行**（`src/core/import.ts`）：迁移候选层不查种子长度，短候选被算成「可导入」，用户点「并入」才被 validatePayload 整批拒绝。照 Aegis 口径在候选层按 `TOTP_SECRET_MIN_BYTES` 点名拒收，`tests/import.test.ts` 补短种子用例。
- **抽屉倒计时 selector 永不命中**（`src/app.ts`）：`.d-meta` 不在 `data-entry` 元素子树里，「本格剩余 X 秒」渲染后冻结。改按 `article[data-id]` 查找；顺带把「下一格」初始渲染从墙钟统一到 `trustedNowMs`，与刷新路径同口径。
- **release-check 脚本里写了 JavaScript 语法**（`tools/release-check.ps1`）：`TypeNth` 用了 `let got` / 裸 `got` —— PowerShell 无 `let`，0.2.0 引入后脚本跑到第一个调用点必炸、体检走不完，0.2/0.3 两次发版都缺了这道闸。两处补 `$`；探针证实修复形态可执行、原形态抛 `CommandNotFoundException`。
- **泄密闸门对 `otpauth-migration://` 零判据**（`scripts/check-no-secret.mjs`）：S2 覆盖完整链接形态（`data=` 参数标准 Base64 ≥24 位，兼容 %2B/%2F/%3D），scito/extract_otp_secrets 公开演示向量逐条注明出处入白名单，`tests/migration.test.ts` 的公开常量不再拆串躲 S1；负向探针证实新判据会响、白名单静默放行。
- 本批自查（该批结账时点，条数后续批次继续增长）：`pnpm test` 307 条 / `pnpm test:rust` 全绿（含 store 契约）/ `pnpm check:secrets` / `pnpm build` 全绿。

### 验证（托盘/自启/热键批，2026-11-23 补，评审还账后更新）

- `pnpm test` 333 条通过：新增 4 条壳层设置用例（旧负载无新字段照读取保守默认、五字段往返保留、`trayEnabled=false ⇒ closeToTray` 归一化纯函数、热键串留空回落默认常量）。种子口径同前：RFC 6238/4226 官方向量。
- `pnpm test:rust` 62 条全绿；`pnpm build`（tsc + vite）绿。
- `tools/smoke.ps1` 38 项零改动全绿（既有控件索引回归 + 失焦锁语义回归）；`tools/io-check.ps1` 37 项全绿（导入导出与识别链路不受 capabilities 变化影响）。
- `tools/tray-check.ps1` 30 项全绿：关窗到托盘（WM_CLOSE → `IsWindowVisible=false` 且进程存活）、`SendInput` Ctrl+Alt+O 全局热键唤出且前台进程是 localotp、注册表 Run 键写/删、非法热键串 `Fake+Key` 保存诚实报错且对话框不自动收起、加密会话 WM_CLOSE 藏托盘落在解锁屏（隐藏态探针：`visibilityState` 保持 `'visible'`，锁走 blur）+ 热键唤出仍在解锁屏 + 解锁回列表、还原后 X=退出语义回归。调试中挖出并修掉一个产品 bug：设置保存是 async，await 期间壳层推送原依赖 `model.payload`（锁屏会把它清空）——推送改为携带刚构造的 next（`pushShellSettings(prefsOverride)`），保存不再因锁屏静默短路成「已保存」而壳层停在旧值。
- 同批评审还账 low 三条一并收口：Rust 端 `close_to_tray` 在托盘可见性生效后先落记账，热键注册失败提前 `Err` 时托盘/关窗标志账实一致（`platform.ts` 注释同步改准确）；`build_tray` 失败降级不拦启动（托盘是可见性增强非核心出码能力，拒绝启动与失败比例不相称）；热键等价变体（`Ctrl+Alt+O` vs `ctrl+alt+o`）不再误报「被别的程序占用」——`is_registered`（查插件内部注册表）命中即等价于已注册，不碰系统只更新记账。评审后全部检查重跑全绿：tray-check 30 / smoke 38 / io-check 37 / `pnpm test` 333 / test:rust 62 / build / check:secrets。

### 验证（二维码识别批）
- `tools/io-check.ps1` 新增 [5] 段：fixture PNG → 识别 → 预览「可导入 1 条 · 拒收 0 条」→ 并入落库 → 无 QR 图显式报「没有识别到二维码」且预览行不出现 → fetch 记录只有同源 wasm。
- `tools/release-check.ps1` 新增 4b 段：正式 CSP（meta 实测含 `'wasm-unsafe-eval'`）下识别 → 预览 → 并入全链路落库；`dist/assets/` 里 `zxing_reader-*.wasm` 本地资源在位。4b 段注释同批评审还账修正：删掉与本批已修正口径矛盾的旧话（「dev 页面由 vite 服务、没有 CSP；只有这段能真验」——dev 页面 CSP 实际来自 index.html 的 meta），改为如实陈述该段独有价值：验证 release 组合形态（响应头下发的 CSP + custom-protocol + 压缩内嵌资源）。
- 口径勘误（独立评审指出）：bundle `dist/assets/index-*.js` 里**含有** zxing-wasm 默认 `locateFile` 的 jsDelivr CDN 字符串——那是包内置的兜底死代码，运行时不可达（readBarcodes 前恒有 wasmBinary 注入短路它，CSP connect-src 也只有 `'self' ipc: http://ipc.localhost`，io-check fetch 护栏实测全程仅 1 次同源 wasm 请求）。「永不联网」这条不变量成立，但此前一句「release exe 内零 jsdelivr 引用」是拿明文 grep exe 当验证手段得出的——tauri-codegen 是压缩嵌入前端资源（tauri-codegen 2.7.6 lib.rs:5「Embed, hash, and compress assets」），对 exe 明文 grep 恒为假阴性，该验证手段无效，此经验已进 HANDOFF 踩坑表。
- `pnpm tauri build`：exe 3.1 → 3.5 MiB，NSIS 1.14 → 1.54 MiB，MSI 1.73 → 2.13 MiB；`tools/smoke.ps1` 全段绿、`pnpm test:rust` 62 条全绿、`scripts/check-no-secret.mjs` 通过。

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

- `tools/smoke.ps1` 主冒烟仍未含导入导出路径（真窗口的导入导出覆盖走 `tools/io-check.ps1`）；`showSaveFilePicker` 在真机 WebView2 的可用性已由 `io-check.ps1` 验过，原生保存对话框的「指定目录 / 感知取消」仍未验（自动化以内存 shim 顶替；Blob + `a[download]` 兜底已就位）。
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
