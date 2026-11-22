---
title: LocalOTP —— 本地 2FA/TOTP 应用框架设计
版本: v0.1 草案（待拍板）
日期: 2026-11-22
参考: https://totp.app/ ｜ https://2fa.agentd.cn/
状态: 设计阶段，未写代码
---

# LocalOTP 框架设计（工作名待定）

> [!warning] 这篇是**开工前的设计稿**，不是现状说明
> 已落地的东西看 `README.md`（能力与边界）与 `HANDOFF.md`（状态、命令、铁律、下一步）。
> 与最终实现的两处实质差别：① §7 原来倾向「一期做 PWA、二期再桌面」⇒ 用户 2026-11-22 当场定为**桌面优先**，一期就是 Tauri 2；② §2 把 `steam.ts` / `migration.ts` 排进了一期 ⇒ 实际 **v1 有意不做**（QR 识码、Aegis/GA 导入导出、`otpauth-migration://`、HOTP/Steam 全推到 v1.1+）。
> 留着它是因为里面记了几条当时的取舍理由（为什么校时必须做成子系统、为什么不顺手把凭据本的权威归属改到这个 App 里），这些理由代码里看不出来。

## 0. 一句话定位

**一个零网络的本地 TOTP 保管＋出码器**：算法、存储、界面全部跑在自己设备上；
"生成码"和"保管种子"永远不需要联网，只有"网站验码"那一跳需要网（那一跳不归本软件管）。

对比两个参考站的取舍：

| 能力 | totp.app | 2fa.agentd.cn | 本项目目标 |
|---|---|---|---|
| 无服务端代码 | ✅ 纯静态 | ✅ 纯前端（仅一次校时请求） | ✅ 且**默认零请求**，校时可选多源 |
| 种子持久化 | ✅ 浏览器本地（明文） | ✅ 勾选"在这台设备记住"（本地） | ✅ **主口令加密**后持久化 |
| 多账号批量 | ✅ 列表 | ✅ 独立批量页 | ✅ 一个列表 + 搜索/置顶 |
| 参数可改 | 少 | ✅ SHA1/256/512、6/7/8 位、30/60s、**逐条覆盖** | ✅ 同规格 + 逐条偏差 |
| 时钟校准 | 仅提示"你时间要准" | ✅ 按服务器时间自动校正本机时钟 | ✅ **独立时钟模块**（见 §4，含离线降级） |
| 导入 | 自有备份格式 | 文本/`otpauth://`/`steam://`/Google 迁移 QR/**图片识码** | ✅ 全兼容 + Aegis/andOTP JSON |
| 遥测 | ⚠️ 有匿名访问统计 | 未见 | ❌ **零遥测、零第三方脚本** |
| 装成 App | PWA | PWA + 加主屏幕 | ✅ 桌面原生 exe + 手机 App（§7） |
| 与密码本打通 | ✗ | ✗ | ✅ 唯一新增项，也是最大差异点（§6） |

**结论：技术上不比他们难，赢在"加密持久化 + 离线时钟策略 + 接你自己的凭据库"。**

---

## 1. 范围：v1 做什么 / 不做什么

**做**
- TOTP（RFC 6238）：SHA1/SHA256/SHA512，6/7/8 位，30/60 秒，逐条覆盖参数
- HOTP（RFC 4226，计数器型）：少数老系统用，实现只差 counter 来源，成本低 → 做
- Steam Guard 码：5 位、字母表 `23456789BCDFGHJKMNPQRTVWXY`、30 秒，**不是标准 TOTP**，独立算法。密码本里有 Steam 账号 → 做，但排 M3
- `otpauth://` URI 解析与生成、二维码图片识别、Google Authenticator 迁移码展开
- 加密本地保管库 + 口令解锁 + 空闲自动锁 + 复制后自动清剪贴板
- 多时钟源校准与离线降级（§4）
- 备份/恢复：自定义加密格式 + Aegis JSON 兼容导出

**不做（明确非目标，写进 README 免得日后自我膨胀）**
- ❌ 云同步、账号体系、多设备实时同步（用"导出加密文件"替代）
- ❌ 任何遥测、统计、CDN 第三方脚本
- ❌ Passkey / WebAuthn / U2F（那是另一套协议栈，v2+ 再议）
- ❌ 替网站"验证"验证码（做不到，也不该做）
- ❌ 通用密码管理器（已有 passwordbook，别造第二个）

---

## 2. 算法层（必须写成可单测的纯函数）

### 2.1 HOTP 与 TOTP 的关系
TOTP 只是把 HOTP 的计数器换成 `floor((now − T0) / X)`：

```
C   = floor((unixNow_ms + offset_ms − T0*1000) / (X*1000))   # 8 字节大端
HS  = HMAC(secret, C)                                        # SHA1/256/512
off = HS[len-1] & 0x0F
code = (int(HS[off..off+3]) & 0x7FFFFFFF) % 10^digits       # 左侧补零
```

要点，别踩：
- **种子是 Base32（RFC 4648，字母表 A–Z 2–7）**，不是十六进制。所以 **`0 1 8 9` 四个数字在合法密钥里根本不存在**——用户手抄时看到的"0"必然是字母 O。清洗函数要把这个歧义**显式提示**，不要静默"纠正"。
- `T0 = 0`、`digits = 6`、`X = 30` 是 RFC 默认；**Google Authenticator 无视 `algorithm`/`digits` 参数，永远 SHA1/6 位**。所以参数只在 `otpauth://` 显式给出且目标站也支持时才改。
- 补零很关键：`code.toString().padStart(digits,'0')`，否则 6 位码会偶发变 5 位，用户以为坏了。
- 允许 ±1 个周期的宽容窗（±30s）：算出"上一个码"用于提示与本地校验参考。

官方测试向量（**单测直接抄，不许自己造期望值**）：
- RFC 6238 附录 B：ASCII 密钥 `"12345678901234567890"` → Base32 `GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ`；`T = 59 s`、SHA1、8 位 → `94287082`（取 6 位即 `287082`）。
- RFC 4226 附录 D 的 HOTP 向量（counter 0..9）。
- 加一条**跨实现回归**：拿同一枚种子与 Aegis／agentd 页面在同一时刻对码。

### 2.2 模块划分（核心原则：core 零平台依赖）

```
src/core/base32.ts      RFC4648 编解码 + 输入清洗（去空格/连字符/大小写归一 + O/0 I/1 冲突检测）
src/core/hotp.ts        RFC4226   counter -> code            纯函数，注入 crypto
src/core/totp.ts        RFC6238   time    -> code            纯函数，注入 clock
src/core/steam.ts       Steam Guard 变体（独立字母表 + base64 密钥）
src/core/otpauth.ts     otpauth:// 解析/序列化（含 issuer/algorithm/digits/period/secret 校验）
src/core/migration.ts   otpauth-migration://offline?data=…   Google 导出（base64 + protobuf + 硬编码 AES-256-CBC 密钥）
src/core/clock.ts       ★ 可信时间：localTime + offset + drift（见 §4）
src/core/vault.ts       scrypt 派生 + AES-256-GCM 信封（接口化，WebCrypto / Node crypto 两实现）
src/core/clipboard.ts   复制 + N 秒自动清除
src/core/schema.ts      条目/文件的数据模型与版本迁移
src/ui/**               与平台无关的界面层
src/adapters/web.ts     IndexedDB / localStorage + WebCrypto + Service Worker
src/adapters/desktop.ts 文件系统 + OS 安全存储（DPAPI/凭据管理器）+ 托盘 + 全局热键
src/adapters/mobile.ts  Keystore / Secure Enclave + 生物识别 + 后台锁
```

`core` 里**禁止 import 任何 `window` / `node:` / 插件 API**：crypto 与时间全部从外面注入。
这样一份算法代码同时喂三端，并且能在 CI 里用固定时间戳做无网络单测。

---

## 3. 数据模型

```ts
Entry {
  id: uuid
  kind: 'totp' | 'hotp' | 'steam'
  issuer: string          // "GitHub" —— 显示分组 & 与 otpauth issuer 对齐
  account: string         // "EDboy-616"
  secret: string          // Base32（Steam 为 base64）——只在密文块里存在
  algo: 'SHA1'|'SHA256'|'SHA512'   // 默认 SHA1
  digits: 6|7|8                    // 默认 6
  period: 30|60                    // 默认 30
  counter?: number                 // HOTP
  skewMs?: number                  // 逐条时钟微调（个别站服务器时间就是歪的）
  favorite: boolean
  tags: string[]                   // 例："工作" "金融" "家里"
  color?: string
  note?: string                    // 只写"不含口令值"的说明，例："恢复码在 passwordbook §网站与账号"
  createdAt / updatedAt: ISO
}
```

文件（`.lotp`）：

```
magic "LOTP" | formatVersion(1) | header:
  kdf = {name:'scrypt', N:131072, r:8, p:1, dkLen:32, salt:b64}   # 与 passwordbook 同参数
  cipher = {name:'AES-256-GCM', ivLen:12}
  createdAt, kdfMs(校准过的 scrypt 时间), entryCount(混淆用)
ciphertext = AES-256-GCM( JSON.stringify(Entry[]), key, iv )
  AAD = header 字节  → 头部被篡改即解密失败，不是静默降级
tag 16B
```

- **头部明文、条目全密文**。头部不能出现任何账号名（ issuer 也算元数据泄漏）。
- 版本字段 + 迁移函数（`migrate(v1→v2)`）从第一天就写，别等格式改了再补。

---

## 4. 时钟模块（你点名的那块，也是两个参考站最含糊的地方）

### 4.1 问题定量化
TOTP 每 30 秒换码。若本机时钟偏 **±15 s** 以上，就有相当概率算出"下一个/上一个"码 → 网站直接拒绝。偏移 **> 30 s** 时几乎每次都错，而用户会以为是密钥抄错了 —— 这是最难自查的一类故障。所以时钟不是提示一句"请把时间设准"就完了，它是一个**必须持久化、可显示、可降级**的子系统。

### 4.2 模型

```
trustedNow() = Date.now() + offsetMs + driftPerMs * (Date.now() - measuredAt)

Offset {
  offsetMs: number
  rttMs: number
  source: 'sntp' | 'https-date' | 'manual' | 'none'
  confidenceMs: number        // 该源能给出的误差上界
  measuredAt: number          // 本机时间戳
  driftPerMs: number          // 本机晶振漂移，由两次采样回归
}
```

### 4.3 时间源（按优先级降级）

| 源 | 精度 | 代价/风险 | 用不用 |
|---|---|---|---|
| **NTP/SNTP**（UDP 123，多服务器取中位数） | 毫秒级 | 需放行 UDP；家用网络常被挡或高延迟 | ✅ 首选，可关 |
| **HTTPS `Date` 响应头** | **秒级**（还有 ±RTT/2 与服务器自身误差） | 只需 HTTPS；用**自己信任的固定域名**（可就是 edboy-616.github.io / GitHub / Cloudflare 任一） | ✅ 默认（这就是 agentd 的做法） |
| 系统时间本身（`offset=0`，标"未校准"） | 取决于用户 | 无 | ✅ 离线兜底 |
| 手动微调（±1 s 步进 + 直接输入偏移） | 人为 | 无 | ✅ 提供，纯离线用户的唯一校准手段 |

只有 `Date` 头时只能给区间估计：设 T1 发出、T4 收到、T_srv 为头部值，则
`offset ∈ [T_srv − T4, T_srv − T1]`，取中点、置信度 = RTT/2 + 500 ms。**不要**把秒级源显示成"精确同步"。

### 4.4 触发校准的时机
启动时 → 窗口获得焦点时 → 每 30–60 分钟 → **从睡眠恢复**（这是偏移暴增的头号来源）→ 用户连续 2 次反馈"网站说码不对"时 → 锁屏解锁后。

### 4.5 离线降级与 UI（关键设计，别省）
- 偏移值**不含任何密钥**，可以安全地存明文（localStorage / 配置 JSON），所以断网冷启动也能立刻用上次偏移。
- 状态条三档：
  - 🟢 已校准（`|offset| ≤ 2s` 且 72 h 内）
  - 🟡 偏移 Xs，已自动补偿（`≤ 300s` 或数据源>72h）
  - 🔴 本机时钟偏 Xs / 数据已过时 Nh ——「现在很可能验不过，点这里校准或手动微调」
- 显示"上次校准"绝对时间，而不是只写"已同步"。
- **绝不在界面上显示"当前时间"而不带偏移说明**——用户会拿它去对表。
- 提示（但不自动执行）系统层修法：Windows `w32tm /query /status`、设置→时间→立即同步。App 层补偿是无管理员权限时的兜底，不是替代。
- 顺带：若 `driftPerMs` 大到每小时 >1 s，提示"这台机器 CMOS 电池/时钟有问题"，手机省电模式常导致时钟跳变，值得单独提醒。

---

## 5. 密钥与存储（本项目真正的难点，比算法难十倍）

### 5.1 与 passwordbook 的关系 —— 必须先拍板的架构问题
现状：两枚 GitHub 2FA 种子 + 两枚 Google 2FA 值存在 `90-附件\凭据\passwordbook.bin` 里，明文正本在 `$DSH_HOME\secure\passwordbook\current.md`（HOME 机）。

种子**同时存在于两个文件 = 两份真相 + 两倍泄漏面**。三选一：

- **A｜迁出为权威**（推荐）：2FA 库成为种子的唯一权威；passwordbook 里那几行改成指针（"TOTP 种子见 2FA 库"），不再留值。手机/桌面各自持有 2FA 库副本。**代价**：要动 passwordbook（需你下令，且要走 `encrypt → verify → check-no-leak` 那套流程）。
- B｜2FA 库只当缓存：运行时从 passwordbook 解密注入。桌面可行（HOME 机有 current.md），**手机端做不到**（没有那个文件），且把两把主密钥串起来。
- C｜两处都留全量：省事，但迟早对不上。❌ 不建议。

### 5.2 主口令策略（两档 profile，同代码）
| profile | 密钥来源 | 便利性 | 安全性 |
|---|---|---|---|
| **max**（默认） | 每次启动输主口令 → scrypt → 内存中派生 | 每次要输 | 文件被拷走也没用 |
| **convenience** | 主密钥用 **Windows DPAPI/凭据管理器**（手机：Keystore / Secure Enclave）wrap 后落本机 | 生物识别/直接开 | **同 Windows 账户／同设备即解** —— 等于把安全性降级到"系统登录" |

明确写在 UI 里：convenience 模式省的是打字，不增加任何防护；公用电脑必须用 max。

### 5.3 实现纪律
- 解密**按条**做：出码时只 AES 解开这一条 secret，不批量驻留明文数组；用完 `buf.fill(0)`。scrypt 只跑一次（缓存派生密钥，注意它同样要能在锁定时清零）。
- 桌面：可选 `VirtualLock` 防密钥进 pagefile（需 `SeLockMemoryPrivilege`，拿不到就放弃这条，别为此提权）；锁屏/失焦触发清零。
- 剪贴板：复制后 15 s 自动清；**并告知用户 Win+V 剪贴板历史可能仍留着**（这条控制不了，只能提示 + 建议关掉历史）。
- 日志：secret / 主口令 / 派生密钥**永不写日志**，UI 上 secret 默认打码 `GEZD…QJQ`，点开才显。
- 自动锁：空闲 60 s / 窗口失焦 / 切后台（移动端）三个条件都可配。
- 备份提醒：首次导入 ≥3 条就弹"去导出加密备份"，且**导出文件也要求口令**（否则导出即明文落盘）。

---

## 6. 差异化能力（两个参考站都没有的，也是"自己用"的价值）

1. **与凭据本同源的账号索引**：列表里每条能显示"这是 GitHub EDboy-616"，并且反向知道"这个号还没有 2FA"——直接接上库里那条老缺口（**GitHub 两号只有种子、没有恢复码**）。
2. **恢复码保管**：TOTP 之外多一个 `recovery` 字段（加密存），把"下一个文件"这种口头引用变成真条目。这一项比整个软件都重要——种子丢失时它是唯一补救通道。
3. **验码失败诊断**：一键给出「本机偏移 ±Xs / 该站是否用 8 位或 60s / 种子 Base32 里混进了 O 还是 0」三件事，就是 agentd FAQ 里那些问题的程序化版本。
4. **零网络默认**：连校时都可选关（纯离线机、内网机）。
5. **桌面体验**：托盘 + 全局热键呼出搜索面板（输"gh"→列 GitHub 两号→回车复制），比"打开浏览器→找书签→等 30 秒"快一个量级。这是 exe 相对网页的真实优势。

---

## 7. 技术选型（对齐本机已有工具链）

本机实测：`node v24.19.0`、`npm 11.17`、`pnpm 11.22`、`dotnet 8.0.428`、`openjdk 21.0.6`；**无 rust/cargo、无 bun/deno**。

**推荐：两期走，代码一次不重写。**

- **一期 = 纯前端本地应用（PWA）**：Vite + TS + Svelte 或 React（选一个，别混）+ WebCrypto + IndexedDB + Service Worker。
  立刻得到：桌面 Chrome/Edge 安装、手机"添加到主屏幕"、断网可用 —— **和两个参考站同形态，但带加密与更好的时钟**。零新工具链，今天就能开工。
  注意：Service Worker 必须**完全本地化**（无 CDN、无第三方脚本），首次加载后彻底离线。
- **二期 = 桌面原生壳 + 手机壳**，二选一：
  - **Tauri 2**：体积 3–10 MB，**一份代码出 win/macos/linux + iOS/Android**（Tauri 2 的移动支持是正式的）。**前置：要装 Rust 工具链**。要正经上手机应用商店，这是最优路径。
  - **Capacitor**：不装 Rust，纯 Node 侧就能把一期产物包成 iOS/Android 工程 + Electron/Tauri 之外再补桌面 exe。代价是体积与原生能力薄一些。
- 若要的是"Windows 上单文件 exe、不依赖 WebView"：已装 dotnet 8，`dotnet publish -p:PublishSingleFile=true -p:SelfContained=true -r win-x64` 一条命令出 exe（体积几十 MB），界面 WPF/WinForms。缺点：算法层要从 TS 用 C# 重写一遍，且不能复用给手机。
- Node 单文件（SEA / `@yao-pkg/pkg`）：适合把 `passwordbook.mjs` 这类 **CLI** 变 exe；做成图形界面不合适（仍带 ~80 MB 运行时 + WebView 问题）。

> 一句话：**一期做 PWA 壳无关的 core，二期再决定 Tauri 还是 Capacitor。** 算法/存储/界面全复用，选型风险被推到最外层，随时可换。

---

## 8. 里程碑（每个都能独立用起来）

| | 交付 | 验收（可机器跑） |
|---|---|---|
| **M0** | 仓库骨架 + `core/{base32,hotp,totp,clock}` + 单测 | RFC 向量全绿；`vitest` 覆盖率 core ≥ 95% |
| **M1** | `vault.ts` 加密库 + 口令解锁 + 手动加一条 + 出码 UI | 关进程重开仍能解锁；错口令无泄漏信息、有速率限制 |
| **M2** | `otpauth://` 解析、二维码图片识码、列表/搜索/复制+自动清 | 与 Aegis 对同一种子同时刻**同码** |
| **M3** | 时钟模块完整版（多源 + 离线降级 + 状态条 + 手动微调）+ HOTP + Steam | 手动改系统时钟 ±3 min，App 仍能给出"上一个/当前/下一个"并明确告警 |
| **M4** | 备份/恢复（自有加密格式 + Aegis 导入导出）、自动锁、托盘/热键 | 从备份文件在**另一台干净机器**恢复成功 |
| **M5** | 二期壳：桌面 exe + 手机端 | 断网冷启动可用；手机锁屏 60 s 后回前台需重新解锁 |
| **M6** | 与 passwordbook 的权威归属改造（§5.1 方案 A） | `passwordbook.mjs verify` 通过 + `check-no-leak.mjs` 输出 `RESULT: CLEAN` |

---

## 9. 风险清单

| 风险 | 后果 | 对策 |
|---|---|---|
| 主口令遗忘 | 种子全废 = 两号锁死（现状已经没恢复码） | 强制首次备份时生成**离线口令提示** + 把恢复码入库同一步做掉 |
| 一期用 localStorage 明文过渡 | 浏览器被 XSS/他人使用时泄漏 | **M1 就加密**，明文只允许存在内存；跳过"先明文能用再说" |
| 秒级 `Date` 源被当成精确时间 | 偏移估计错 → 用户怪算法 | 显示置信区间；SNTP 与 HTTPS 双源取一致才标绿 |
| WebView 差异（Edge/Android WebView 的 WebCrypto/后台行为） | 手机后台被杀、生物识别 API 缺失 | 二期壳用原生 Keystore/Enclave，不把 WebCrypto 当手机安全边界 |
| 自己写密码安全件的过度自信 | 看着能用，实际漏 | 定位就是**单用户本地工具**；威胁模型只覆盖"文件被拷走"，不承诺"本机已被入侵" |
| 范围膨胀（顺手做密码管理器/同步/passkey） | 一期永远出不来 | §1 非目标写进 README，改动要过这份清单 |

---

## 10. 待你拍板（5 个决定，答完就能开写 M0）

1. **§5.1 权威归属**：迁出成 2FA 专属库（A）／运行时读 passwordbook（B）／两处都放（C）？
2. **首要平台**：桌面 exe 优先，还是手机优先？两端同时要的话，二期壳我按 Tauri 2 规划（需要装 Rust，约 1–2 GB 磁盘）——装不装？
3. **主密钥策略**：默认 max（每次输口令）对不对？要不要给家里那台机器单独开 convenience（DPAPI）？
4. **v1 功能面**：HOTP、Steam Guard、恢复码保管，三项是都要还是砍到只剩 TOTP + 恢复码？
5. **界面语言/形态**：只有中文？只做深色？要不要"极简一屏出码"模式（对标 agentd 单页）+ "保管库"模式并存？

> 补一句：这套设计定稿并拍板后，我会在库 `60-环境与工具链\` 下沉淀一篇（选型 + 与 passwordbook 的边界 + 那条恢复码缺口的处置），并按规矩在 [[维护记录]] 留痕。**口令值、TOTP 种子一律不进库**——只写"哪几个号有/没有 2FA"这类元数据。
