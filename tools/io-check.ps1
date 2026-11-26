<#
  导入导出真窗口验收：把 v1.1 的备份通道在真实 WebView2 里端到端跑一遍。

  验的是「只有打开界面才能知道」的那几条 —— vitest 与 Rust 契约测试都覆盖不到：
    1. showSaveFilePicker 在 WebView2 里到底在不在、是不是安全上下文；
    2. aegis_encrypt / aegis_decrypt 两个 IPC 在真机上通不通，产物是不是官方 hex 口径；
    3. 加密 vault 走「选文件 → 输口令 → 预览 → 并入」整条 UI 链路，错口令是否被拒；
    4. 加密导出两步式（下一步 → 加密并保存）能真的写出文件，且写出的东西能用导出时的口令解回来。

  两个 shim 是必要的，都属于「自动化与系统对话框之争」，不是产品缺陷：
    - 原生文件选择器会阻塞自动化：拦下 input[type=file].click()，改为直接注入 File；
    - 原生保存对话框同理：替换 showSaveFilePicker 为一个把内容收进数组的假句柄。
  所以本脚本**不验**原生对话框长什么样，只验它背后的管线。

  前置：debug 产物要存在（先跑一次 pnpm tauri dev）。脚本自己拉起实例，
  带 LOCALOTP_VAULT_DIR=<临时目录>（只有 debug 构建认这个变量），跑完自己收掉。
  **只会动临时目录，绝不碰 %APPDATA% 里的真库。**

  用法： pwsh -NoProfile -File tools/io-check.ps1 [-Keep]
#>
param(
  [int]$Port = 9223,
  [string]$Match = '5173',
  [string]$VaultDir = (Join-Path $env:TEMP 'lotp-io-check'),
  [switch]$Keep
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'window-fixtures.ps1')
$fixtureVault = $null
$script:ws = $null
$script:id = 0
$script:failures = 0
$script:launched = $null
$root = (Resolve-Path "$PSScriptRoot\..").Path

# 全部用公开常量：RFC 6238 附录 B 的种子与自造口令，不含任何真实凭据
$DemoSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
$ImportPass = 'io-check-import-pass-9911'
$ExportPass = 'io-check-export-pass-7712'

# ---------------------------------------------------------------- 进程与 CDP

Add-Type -Namespace Native -Name IoFg -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
'@

function Bring-ToFront {
  $p = Get-Process localotp -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if ($p) { [void][Native.IoFg]::SetForegroundWindow($p.MainWindowHandle) }
}

function Try-Connect {
  try {
    $targets = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/list" -TimeoutSec 3
    $page = $targets | Where-Object { $_.type -eq 'page' -and $_.url -like "*$Match*" } | Select-Object -First 1
    if (-not $page) { return $false }
    $script:ws = New-Object System.Net.WebSockets.ClientWebSocket
    $script:ws.ConnectAsync([Uri]$page.webSocketDebuggerUrl, [Threading.CancellationToken]::None).Wait()
    Bring-ToFront
    return $true
  } catch { return $false }
}

function Launch-DevExe {
  $exe = Join-Path $root 'src-tauri\target\debug\localotp.exe'
  if (-not (Test-Path $exe)) { throw "找不到 $exe（先跑一次 pnpm tauri dev 让 debug 产物存在）" }
  $env:LOCALOTP_VAULT_DIR = $VaultDir
  $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $VaultDir 'webview-test'
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$Port"
  $script:launched = Start-Process -FilePath $exe -PassThru
  Write-Output "自己拉起 localotp.exe (pid $($script:launched.Id))，库目录 $VaultDir"
}

# debug 产物的前端来自 devUrl（tauri.conf.json build.devUrl = http://localhost:5173，
# vite strictPort 固定端口不漂移）。此前只拉 exe 不等 dev server：WebView2 先到一步，
# 就把「localhost 拒绝连接」错误页当成应用 —— 表现为 [0] btn-add 25s 超时、
# isSecureContext=False（错误页不是安全上下文）、步骤[2] __TAURI_INTERNALS__ 不存在
# 直接抛 Uncaught (in promise)。所以先探 devUrl 端口，没起来就自己拉 pnpm dev，
# 等 HTTP 就绪再继续；自己拉的（devOwned）跑完连进程树一起收掉。
$script:devProc = $null
$script:devOwned = $false

function Test-DevUrlUp {
  param([int]$DevPort)
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$DevPort/" -UseBasicParsing -TimeoutSec 2
    return ($r.StatusCode -ge 200 -and $r.StatusCode -lt 500)
  } catch { return $false }
}

function Ensure-DevServer {
  $conf = Get-Content (Join-Path $root 'src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json
  # devPort 只从 devUrl 解析 —— 别拿 -Match（CDP 页面 URL 匹配串）凑数：两者只是默认值
  # 恰好都是 5173，语义无关；devUrl 不带端口时当场报错，好过静默去探端口 0 等 60s。
  $devPort = if ($conf.build.devUrl -match ':(\d+)') { [int]$Matches[1] }
             else { throw "tauri.conf.json 的 build.devUrl（$($conf.build.devUrl)）不含端口号，无法探测 dev server" }
  if (Test-DevUrlUp $devPort) {
    Write-Output "dev server 已在 http://127.0.0.1:$devPort/ 就绪（复用，不另起）"
    return
  }
  $devLog = Join-Path $env:TEMP 'lotp-io-check-dev.log'
  $script:devProc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', 'pnpm dev' `
    -WorkingDirectory $root -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput $devLog -RedirectStandardError "$devLog.err"
  $script:devOwned = $true
  Write-Output "自己拉起 dev server (pid $($script:devProc.Id))，日志 $devLog"
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Seconds 1
    if (Test-DevUrlUp $devPort) { Write-Output "dev server 就绪（http://127.0.0.1:$devPort/）"; return }
    if ($script:devProc.HasExited) {
      throw "pnpm dev 启动即退出（日志 $devLog.err：$([string](Get-Content "$devLog.err" -Raw -ErrorAction SilentlyContinue))）"
    }
  }
  throw "devUrl 端口 $devPort 等 60s 仍未就绪（dev server 日志 $devLog）"
}

function Connect {
  Ensure-DevServer
  if (Try-Connect) { return }
  Launch-DevExe
  for ($i = 0; $i -lt 60; $i++) { Start-Sleep -Seconds 1; if (Try-Connect) { return } }
  throw "拉起来之后仍然连不上 CDP（端口 $Port）"
}

function Cdp([string]$method, [hashtable]$params = @{}) {
  $script:id++
  $mine = $script:id
  $obj = [ordered]@{ id = $mine; method = $method; params = $params }
  $bytes = [Text.Encoding]::UTF8.GetBytes(($obj | ConvertTo-Json -Compress -Depth 10))
  $seg = New-Object 'System.ArraySegment[byte]' -ArgumentList @(,$bytes)
  $script:ws.SendAsync($seg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, [Threading.CancellationToken]::None).Wait()
  $buf = New-Object byte[] 8MB
  for ($i = 0; $i -lt 800; $i++) {
    $sb = New-Object Text.StringBuilder
    do {
      $s2 = New-Object 'System.ArraySegment[byte]' -ArgumentList @(,$buf)
      $cts = [Threading.CancellationTokenSource]::new([TimeSpan]::FromSeconds(60))
      try {
        $res = $script:ws.ReceiveAsync($s2, $cts.Token).Result
      } catch {
        $cts.Cancel()
        throw "CDP $method 接收超时或连接中断（60s）"
      } finally {
        $cts.Dispose()
      }
      [void]$sb.Append([Text.Encoding]::UTF8.GetString($buf, 0, $res.Count))
    } while (-not $res.EndOfMessage)
    $msg = $sb.ToString() | ConvertFrom-Json
    if ($msg.id -eq $mine) { return $msg }
  }
  throw "等不到 $method 的响应"
}

function Eval([string]$expr) {
  $msg = Cdp 'Runtime.evaluate' @{ expression = $expr; returnByValue = $true; awaitPromise = $true }
  if ($msg.result.exceptionDetails) { throw 'CDP 页面求值失败。' }
  return $msg.result.result.value
}

function Check([string]$name, $ok, [string]$detail = '') {
  if ($ok) { Write-Output "  ok    $name" }
  else { $script:failures++; Write-Output "  FAIL  $name   $detail" }
}

# 后台窗口会冻结定时器与 IPC 回调，等条件时必须泵真实事件
function Pump { [void](Eval "(()=>{document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true})); return 1})()") }

# 注意：函数内只能用 Write-Host 报诊断。Write-Output 会混进返回值，
# 让调用方的 [bool] 判断恒真 —— 这正是「假绿」的来源。
function WaitFor([string]$cond, [int]$seconds = 15, [string]$label = '') {
  for ($i = 0; $i -lt ($seconds * 4); $i++) {
    Pump
    if ([bool](Eval $cond)) { return $true }
    Start-Sleep -Milliseconds 250
  }
  Write-Host "    （等超时 ${seconds}s：$label）"
  return $false
}

# 正则一律以 JS 字符串字面量传入。数字写 [0-9]，绝不写 \d ——
# JS 字符串里的 \d 会被吞成 d，匹配永远失败。
function ClickByText([string]$regexLiteral) {
  return [string](Eval "(()=>{const b=[...document.querySelectorAll('button')].find(x=>new RegExp($regexLiteral).test((x.textContent||'').trim())); if(!b) return 'NOBUTTON'; b.click(); return 'CLICKED:'+(b.textContent||'').trim()})()")
}

function SetVal([string]$selector, [int]$i, [string]$value) {
  $j = $selector | ConvertTo-Json
  $v = $value | ConvertTo-Json
  return [int](Eval "(()=>{const ns=[...document.querySelectorAll($j)]; const n=ns[$i]; if(!n) return 0; n.value=$v; n.dispatchEvent(new Event('input',{bubbles:true})); return 1})()")
}

function CardCount { return [int](Eval "document.querySelectorAll('article.entry').length") }
function Text { [string](Eval 'document.body.innerText') }

function Open-Backup {
  if (-not [bool](Eval "document.getElementById('view-backup')?.hidden === false")) {
    [void](Eval "document.getElementById('btn-settings').click(); 1")
    if (-not (WaitFor "!!document.getElementById('btn-settings-backup')" 10 '设置备份入口')) { throw '设置备份入口未出现' }
    [void](Eval "document.getElementById('btn-settings-backup').click(); 1")
  }
  if (-not (WaitFor "document.getElementById('view-backup')?.hidden === false && !!document.getElementById('backup-more-options')" 10 '备份中心')) { throw '备份中心未打开' }
}

# ---------------------------------------------------------------- 收尾与兜底

function Open-BackupMore {
  if (-not [bool](Eval "document.getElementById('backup-more-options')?.open")) {
    Invoke-WindowFixtureButton '#backup-more-options > summary'
  }
}

function Invoke-BackupMoreAction([string]$buttonId) {
  Open-BackupMore
  Invoke-WindowFixtureButton "#$buttonId"
}

function Close-TestDialog {
  [void](Eval "document.querySelector('.dialog-head button').click(); 1")
  if (-not (WaitFor "!document.querySelector('.dialog')" 5 '关闭对话框')) { throw '对话框未关闭' }
}

function Check-ExportSummary([string]$label, [int]$included, [int]$withRecovery) {
  $check = @"
(() => {
  const summary = document.querySelector('.dialog .export-summary');
  if (!summary || !summary.getClientRects().length || !summary.nextElementSibling?.matches('.actions')) return false;
  const warning = summary.querySelector('.export-recovery');
  const countOk = summary.firstElementChild?.textContent === '本次导出 $included 个账号。';
  const warningOk = $withRecovery === 0 ? !warning :
    warning?.textContent.includes('本机有 $withRecovery 个账号保存了恢复码') && warning.textContent.includes('完整 .lotp 快照');
  return countOk && warningOk && !summary.textContent.includes('AbC-0001') && !summary.textContent.includes('XyZ-0002');
})()
"@
  Check "${label}：最终操作前的实际导出数量、恢复码说明及不回显" (WaitFor $check 5 '导出摘要') ''
}

# 正常路径与异常路径共用一套现场清理：trap 兜住任何 throw（比如 [2] 页面求值抛错），
# 先收掉自己拉起的 exe 与 dev server 再终止 —— 别把停在错误页的破窗留在用户屏幕上。
# break 让异常继续传播、脚本以非零码退出；不写 continue，免得从抛错处的下一句继续跑。
function Cleanup-AfterRun {
  if ($script:ws) { $script:ws.Dispose(); $script:ws = $null }
  if ($script:launched -and -not $Keep) {
    try { Stop-Process -Id $script:launched.Id -Force -ErrorAction SilentlyContinue } catch { }
    Write-Output "已收掉自己拉起的实例"
  }
  if ($script:devOwned -and $script:devProc) {
    if (-not $script:devProc.HasExited) { & taskkill /T /F /PID $script:devProc.Id 2>&1 | Out-Null }
    Write-Output "已收掉自己拉起的 dev server"
  }
  if (-not $Keep) { Remove-WindowFixtureVault $fixtureVault }
}
trap { Write-Output ''; Write-Output '==== 异常中断：已清理现场 ===='; Cleanup-AfterRun; break }

# ---------------------------------------------------------------- 主流程

Write-Output "导入导出真窗口验收（端口 $Port）"
$existing = Get-Process localotp -ErrorAction SilentlyContinue
if ($existing) { Write-Output "✗ 已有 localotp 实例（pid $($existing.Id -join ',')），未跑；请隔离或关闭后重跑，本脚本不会杀它。"; exit 2 }
$cdpBusy = $false
try { $null = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 2; $cdpBusy = $true } catch { }
if ($cdpBusy) { Write-Output "✗ CDP 端口 $Port 已被占用，未跑；请换 -Port 或隔离现有实例。"; exit 2 }
$fixtureVault = New-WindowFixtureVault $VaultDir
$VaultDir = $fixtureVault.Path
Connect

Write-Output ''
Write-Output '[0] 干净会话 + 文件/保存对话框 shim'
[void](Cdp 'Page.enable')
[void](Cdp 'Page.reload' @{ ignoreCache = $true })
Start-Sleep -Seconds 3
Check '应用就绪' (WaitFor "!!document.getElementById('btn-add')" 25 'btn-add') ''
Assert-WindowFixtureVault $VaultDir
# 能力检查必须发生在安装 showSaveFilePicker shim 之前，否则只是自证 shim。
$nativePicker = [string](Eval "typeof window.showSaveFilePicker")
Check 'WebView2 原生 showSaveFilePicker 可用' ($nativePicker -eq 'function') "typeof=$nativePicker"

$shim = @'
(() => {
  window.__ioCheck = { fileInput: null, saved: [], fetched: [], rejections: [] };
  window.addEventListener('unhandledrejection', (e) => { window.__ioCheck.rejections.push(String(e.reason && (e.reason.stack || e.reason.message || e.reason))); });
  const origClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function () {
    if (this.type === 'file') { window.__ioCheck.fileInput = this; return; }
    return origClick.call(this);
  };
  window.__ioCheck.inject = (name, text) => {
    const input = window.__ioCheck.fileInput;
    if (!input) return 'NOINPUT';
    const dt = new DataTransfer();
    dt.items.add(new File([text], name, { type: 'application/json' }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return 'INJECTED';
  };
  window.__ioCheck.injectImages = (...images) => {
    const input = window.__ioCheck.fileInput;
    if (!input) return 'NOINPUT';
    const dt = new DataTransfer();
    for (const [name, b64] of images) {
      const bin = atob(b64);
      const bytes = Uint8Array.from(bin, char => char.charCodeAt(0));
      dt.items.add(new File([bytes], name, { type: 'application/octet-stream' }));
    }
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return 'INJECTED';
  };
  // 「识别永不联网」的窗口级护栏：本应用前端只有二维码识别走 fetch，任何非同源请求
  // 一律拒绝并留痕 —— wasm 若被误配成 CDN 取资源，这里当场红。
  const origFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || String(input);
    window.__ioCheck.fetched.push(String(url));
    const sameOrigin = /^https?:\/\/(127\.0\.0\.1|localhost)(:[0-9]+)?(\/|$)/.test(String(url))
      || /^\.{0,2}\//.test(String(url)) || /^(data|blob):/.test(String(url));
    if (!sameOrigin) {
      return Promise.reject(new Error('io-check: 识别期间出现非同源请求: ' + String(url)));
    }
    return origFetch(input, init);
  };
  window.showSaveFilePicker = async () => ({
    createWritable: async () => ({
      write: async (blob) => { window.__ioCheck.saved.push(await blob.text()); },
      close: async () => {},
    }),
  });
  return 'shimmed';
})()
'@
Check 'shim 装好（文件选择与保存对话框改为内存通道 + fetch 外联护栏）' (([string](Eval $shim)) -eq 'shimmed') ''
$before = CardCount
Check '库是空的' ($before -eq 0) "cards=$before"
$emptyChrome = [bool](Eval "document.getElementById('empty-state')?.getClientRects().length > 0 && !document.getElementById('foot') && !document.getElementById('btn-open-backup') && !document.getElementById('btn-empty-import') && document.querySelector('#empty-state #btn-add-empty')?.getClientRects().length > 0 && document.querySelector('#empty-state #btn-restore-empty')?.getClientRects().length > 0")
Check '空库可添加或恢复，未显示跨应用导入按钮' $emptyChrome ''

Write-Output ''
Write-Output '[1] 平台能力：File System Access 与 IPC 通道'
Check '原生保存能力在安装 shim 前已确认' ($nativePicker -eq 'function') "typeof=$nativePicker"
$secure = [bool](Eval "window.isSecureContext")
Check '安全上下文（File System Access 的前置条件）' $secure "isSecureContext=$secure"
$invoke = [string](Eval "typeof (window.__TAURI_INTERNALS__ ? window.__TAURI_INTERNALS__.invoke : undefined)")
Check 'Tauri IPC 通道可用' ($invoke -eq 'function') "typeof=$invoke"
Open-Backup
Check '设置中的备份入口可达且空库未自动建库' (([bool](Eval "document.querySelector('#btn-restore-snapshot')?.getClientRects().length > 0")) -and -not (Test-Path (Join-Path $VaultDir 'vault.lotp'))) ''
Check '空库默认只显示恢复动作' ([bool](Eval "!document.getElementById('btn-export-snapshot') && document.getElementById('backup-more-options')?.open===false && document.getElementById('btn-import')?.getClientRects().length===0")) ''

Write-Output ''
Write-Output '[2] 导入：加密 Aegis vault 走完整 UI 链路'
# encrypt_db 收的是内层 db（{version, entries}），不是外层容器 —— 这里容易弄错
$buildJs = @"
(async () => {
  const inv = window.__TAURI_INTERNALS__.invoke;
  const db = JSON.stringify({
    version: 3,
    entries: [{
      type: 'totp', uuid: 'io-check-1',
      name: 'io-check-entry', issuer: 'IOCHECK',
      info: { secret: '$DemoSecret', algo: 'SHA1', digits: 6, period: 30 },
      icon: null
    }],
    groups: null, icons_optimized: null, icon: null
  });
  window.__ioCheck.vault = await inv('aegis_encrypt', { dbText: db, passphrase: '$ImportPass' });
  return 'ok:' + window.__ioCheck.vault.length;
})()
"@
Check '用真 IPC 造一份加密 vault' (([string](Eval $buildJs)) -match '^ok:[0-9]+') ''

Invoke-WindowFixtureButton '#btn-back-entries'
Invoke-WindowFixtureButton '#btn-add-empty'
Invoke-WindowFixtureButton '#btn-account-import'
[void](WaitFor "!!document.getElementById('btn-import-file')" 10 '导入选路')
Check '导入首页只显示选择文件和粘贴链接' ([bool](Eval "[...document.querySelectorAll('.dialog button.opt')].map(b=>b.textContent.trim()).join('|') === '选择图片或文件|粘贴迁移链接'")) ''
Invoke-WindowFixtureButton '#btn-import-file'
Check '系统文件选择器允许选择图片、JSON、TXT 和多张图片' ([bool](Eval "(()=>{const f=window.__ioCheck.fileInput;return f?.multiple && ['.png','.jpg','.jpeg','.json','.txt'].every(ext=>f.accept.split(',').includes(ext))})()")) ''
[void](Eval "window.__ioCheck.fileInput.dispatchEvent(new Event('cancel')); 1")
Check '取消选文件后留在导入首页并可重开' (WaitFor "!window.__ioCheck.fileInput?.isConnected && document.getElementById('btn-import-file')?.disabled===false" 10 '取消文件选择') ''
Invoke-WindowFixtureButton '#btn-import-file'
Check '文件送进管线' (([string](Eval "window.__ioCheck.inject('io-check-vault.json', window.__ioCheck.vault)")) -eq 'INJECTED') ''
Check '加密文件要求口令（进到口令页）' (WaitFor "!!document.querySelector('.dialog input[type=password]')" 20 '口令页') ''

# 错口令：必须被拒，且不得进到预览
[void](SetVal '.dialog input[type=password]' 0 'definitely-wrong-pass')
Write-Output ('    ' + (ClickByText '"^\u89e3\u5bc6\u5e76\u8bfb\u53d6$"'))
$idle = WaitFor "(()=>{const b=[...document.querySelectorAll('.dialog button')].find(x=>/\u89e3\u5bc6\u5e76\u8bfb\u53d6/.test((x.textContent||'').trim())); return !!b && !b.disabled})()" 90 '错口令后按钮回位'
Check '错口令那一次跑完了' $idle ''
Check '错口令进不到预览（没有条目勾选行）' (-not [bool](Eval "!!document.querySelector('.dialog input[type=checkbox]')")) ''
$errText = [string](Eval "(()=>{const m=document.querySelector('.dialog .msg.err'); return m? m.textContent : ''})()")
Check '错口令有明确报错文案' ($errText.Length -gt 0) "err=$errText"

# 正确口令
[void](SetVal '.dialog input[type=password]' 0 $ImportPass)
Write-Output ('    ' + (ClickByText '"^\u89e3\u5bc6\u5e76\u8bfb\u53d6$"'))
Check '正确口令进到预览' (WaitFor "!!document.querySelector('.dialog input[type=checkbox]')" 90 '预览') ''
$caps = [string](Eval "(()=>{const p=[...document.querySelectorAll('.dialog p.caps')][0]; return p? p.textContent : ''})()")
Write-Output "    预览：$caps"
Check '预览给出 1 条可导入、0 条拒收' (($caps -match '\u53ef\u5bfc\u5165 1 \u6761') -and ($caps -match '\u62d2\u6536 0 \u6761')) $caps
Check '进入预览后焦点先到结果摘要' ([bool](Eval "document.activeElement===document.querySelector('.dialog p.caps')")) ''
# 恢复码提醒（v1.1 第 4 项）的负向控制：issuer=IOCHECK 不在恢复码清单里 —— 注记与行内都不得出现提醒
$notesBox = [string](Eval "(()=>{const n=[...document.querySelectorAll('.dialog .d-card')].find(c=>/\u6ce8\u8bb0/.test(c.textContent)); return n? n.textContent : ''})()")
Check '注记不含恢复码提醒（issuer=IOCHECK 不命中 —— 负向控制）' ($notesBox -notmatch '\u6062\u590d\u7801') $notesBox

Check '选文件、解密与预览仍未创建 Windows 库' ((-not (Test-Path -LiteralPath (Join-Path $VaultDir 'vault.lotp'))) -and ([bool](Eval "window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>!s.exists && s.state==='absent')"))) ''
# 在同一段同步 JS 内点击按钮与退出路径，IPC 保存结果还未有机会回到页面。
$attemptMerge = @'
(() => {
  const scrim = document.querySelector('.scrim');
  const dialog = scrim?.querySelector('.dialog');
  const confirm = dialog?.querySelector('.actions .primary');
  const back = dialog?.querySelector('.actions button:not(.primary)');
  const close = dialog?.querySelector('.dialog-head button');
  const row = dialog?.querySelector('input[type=checkbox]');
  if (!confirm || !back || !close || !row || confirm.disabled) return false;
  confirm.click();
  confirm.click();
  back.click();
  close.click();
  scrim.click();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  return confirm.disabled && back.disabled && close.disabled && row.disabled
    && confirm.textContent === '正在保存…' && !scrim.classList.contains('closing');
})()
'@
Check '并入动作只接受一次，保存中不能退出预览' ([bool](Eval $attemptMerge)) ''
Check '首次并入直接完成保存和关闭预览' (WaitFor "!document.querySelector('.dialog')" 90 '关闭导入预览') ''
Check '首次导入已落盘且当前 Windows 用户可直接打开' ((Test-Path -LiteralPath (Join-Path $VaultDir 'vault.lotp')) -and ([bool](Eval "window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>s.exists && s.state==='unlocked' && s.protection==='device')"))) ''
Check '首次导入已生成本机加密恢复副本' ((Test-Path -LiteralPath (Join-Path $VaultDir 'vault.recovery.lotp') -PathType Leaf) -and ([bool](Eval "window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>s.local_backup_state==='current')"))) ''
$after = CardCount
Check '库里正好多出一条' ($after -eq ($before + 1)) "before=$before after=$after"

Open-Backup
Invoke-BackupMoreAction 'btn-export-plain'
Check-ExportSummary '无恢复码的明文导出' 1 0
Close-TestDialog
[void](Eval "document.getElementById('btn-back-entries').click(); 1")

# 给已入库条目补合成恢复码；后续导出必须排除它，主库仍保留。
[void](Eval "(()=>{const a=[...document.querySelectorAll('article.entry')][0]; const b=a&&a.querySelector('.more-btn'); if(!b) return 'NOBTN'; b.click(); const e=document.querySelector('[data-action=entry-edit]'); if(e){e.click(); return 'EDIT'} return 'NOEDIT'})()")
Check '打开编辑表单补恢复码夹具' (WaitFor "document.querySelector('.dialog')?.getAttribute('aria-label') === '编辑账号'" 10 '编辑账号') ''
[void](Eval "document.querySelector('#account-optional summary').click(); 1")
[void](ClickByText '"^填写恢复码$"')
[void](SetVal '[data-protected-field=recovery] textarea' 0 "AbC-0001`nXyZ-0002")
Write-Output ('    ' + (ClickByText '"^\u4fdd\u5b58\u4fee\u6539$"'))
Check '恢复码夹具随主库保存' (WaitFor "!document.querySelector('.dialog')" 15 '保存修改') ''

Write-Output ''
Write-Output '[3] 导出：加密 vault 两步式，真的写出文件'
Open-Backup
Check '备份首屏显示本机状态及两个备份动作' ([bool](Eval "document.querySelector('#local-backup-status')?.getClientRects().length>0 && document.querySelector('#btn-export-snapshot')?.textContent.trim()==='导出换机备份' && document.querySelector('#btn-restore-snapshot')?.textContent.trim()==='从备份恢复'")) ''
Check '所有跨应用导出默认折叠' ([bool](Eval "document.querySelector('#backup-more-options')?.open===false && ['aegis','plain','migration'].every(format=>document.getElementById('btn-export-'+format)?.getClientRects().length===0)")) ''
Open-BackupMore
Check '备份中心说明 1 个账号的恢复码仅随完整快照导出，不回显码值' (((Text) -match '1 个账号的恢复码仅随完整 \.lotp 快照导出') -and ((Text) -notmatch 'AbC-0001') -and ((Text) -notmatch 'XyZ-0002')) ''
Invoke-WindowFixtureButton '#btn-export-aegis'
Check '加密导出对话框打开' (WaitFor "!!document.querySelector('.dialog')" 15 '加密导出对话框') ''
$pwCount = [int](Eval "document.querySelectorAll('.dialog input[type=password]').length")
Check '要求设定并确认口令（两个口令框）' ($pwCount -eq 2) "count=$pwCount"
for ($i = 0; $i -lt $pwCount; $i++) { [void](SetVal '.dialog input[type=password]' $i $ExportPass) }
Start-Sleep -Milliseconds 400
Write-Output ('    ' + (ClickByText '"^\u4e0b\u4e00\u6b65$"'))
Check '第一步（校验口令）通过' (WaitFor "(()=>{const b=[...document.querySelectorAll('.dialog button')].find(x=>/\u52a0\u5bc6\u5e76\u4fdd\u5b58/.test((x.textContent||'').trim())); return !!b})()" 30 '第二步按钮') ''
# 有被排除的条目时必须先勾「已知悉」，否则按钮是禁用的
Check-ExportSummary '带恢复码的 Aegis 加密导出' 1 1
[void](Eval "(()=>{const cbs=[...document.querySelectorAll('.dialog input[type=checkbox]')]; cbs.forEach(c=>{c.checked=true; c.dispatchEvent(new Event('change',{bubbles:true}))}); return cbs.length})()")
Start-Sleep -Milliseconds 500
$savedBefore = [int](Eval "window.__ioCheck.saved.length")
$saveClick = ClickByText '"^\u52a0\u5bc6\u5e76\u4fdd\u5b58"'
Check '导出被触发' ($saveClick -like 'CLICKED:*') $saveClick
Check '文件真的写出来了' (WaitFor "window.__ioCheck.saved.length > $savedBefore" 90 '写入文件') ''
$size = [int](Eval "(()=>{const s=window.__ioCheck.saved[0]; return s? s.length : -1})()")
Check '写出的内容非空' ($size -gt 100) "size=$size"

$shape = [string](Eval "(()=>{const s=window.__ioCheck.saved[0]; if(!s) return 'NOSAVED'; try{const p=JSON.parse(s); const sl=(p.header&&p.header.slots&&p.header.slots[0])||{}; const pa=(p.header&&p.header.params)||{}; return JSON.stringify({version:p.version, hasSlot:!!sl.type, saltHex:/^[0-9a-f]{64}$/.test(String(sl.salt||'')), keyHex:/^[0-9a-f]{64}$/.test(String(sl.key||'')), nonceHex:/^[0-9a-f]{24}$/.test(String(pa.nonce||'')), tagHex:/^[0-9a-f]{32}$/.test(String(pa.tag||'')), dbB64:/^[A-Za-z0-9+/]+={0,2}$/.test(String(p.db||''))})}catch(e){return 'PARSE_FAIL'}})()")
Write-Output "    容器形状：$shape"
Check '是 Aegis v1 容器' ($shape -match '"version":1') $shape
Check '参数全 hex、db 体是 base64（官方口径）' (($shape -match '"saltHex":true') -and ($shape -match '"keyHex":true') -and ($shape -match '"nonceHex":true') -and ($shape -match '"tagHex":true') -and ($shape -match '"dbB64":true')) $shape

Write-Output ''
Write-Output '[4] 回读：用导出时的口令解开写出的文件'
$decJs = @"
(async () => {
  const s = window.__ioCheck.saved[0];
  if (!s) return 'NOSAVED';
  try {
    const db = await window.__TAURI_INTERNALS__.invoke('aegis_decrypt', { fileText: s, passphrase: '$ExportPass' });
    const p = JSON.parse(db);
    const e = (p.entries || [])[0] || {};
    const text = JSON.stringify(p);
    return JSON.stringify({
      n: (p.entries||[]).length,
      seedOk: !!(e.info && e.info.secret === '$DemoSecret'),
      algo: e.info && e.info.algo,
      digits: e.info && e.info.digits,
      period: e.info && e.info.period,
      recoveryExcluded: !text.includes('recoveryCodes') && !text.includes('AbC-0001') && !text.includes('XyZ-0002')
    });
  } catch (err) { return 'ERR:' + String(err && (err.message || err)); }
})()
"@
$dec = [string](Eval $decJs)
Write-Output "    $dec"
Check '导出的文件能用导出时的口令解开' ($dec -notmatch '^ERR:') $dec
Check '种子逐字节不变（只报布尔）' ($dec -match '"seedOk":true') $dec
Check '参数不变（SHA1 / 6 位 / 30 秒）' (($dec -match '"algo":"SHA1"') -and ($dec -match '"digits":6') -and ($dec -match '"period":30')) $dec
Check '解密后的 Aegis db 不含恢复码字段或值' ($dec -match '"recoveryExcluded":true') $dec

Open-BackupMore
Invoke-WindowFixtureButton '#btn-export-aegis'
[void](WaitFor "document.querySelectorAll('.dialog input[type=password]').length===2" 15 '重新打开加密导出')
for ($i = 0; $i -lt 2; $i++) { [void](SetVal '.dialog input[type=password]' $i $ExportPass) }
[void](ClickByText '"^\u4e0b\u4e00\u6b65$"')
$cancelEncryption = [bool](Eval @'
(async () => {
  const savePicker = window.showSaveFilePicker
  let pickerReached = false
  window.showSaveFilePicker = async () => {
    pickerReached = true
    throw new DOMException('Cancelled fixture', 'AbortError')
  }
  try {
    const buttons = [...document.querySelectorAll('.dialog button')]
    const save = buttons.find(b => b.textContent.startsWith('加密并保存'))
    const back = buttons.find(b => b.textContent === '上一步')
    if (!save || !back) return false
    save.click()
    if (save.textContent !== '正在加密…') return false
    // 与点击保存同一帧返回，早于真实 Rust 加密 IPC 的响应。
    back.click()
    await new Promise(resolve => setTimeout(resolve, 5000))
    return !pickerReached && document.querySelectorAll('.dialog input[type=password]').length === 2
  } finally {
    window.showSaveFilePicker = savePicker
  }
})()
'@)
Check '加密期间返回后，旧操作不会打开保存框' $cancelEncryption ''
[void](Eval "document.querySelector('.dialog-head button').click();true")
[void](WaitFor "!document.querySelector('.dialog')" 15 '关闭测试导出')

# 展开后可达；不在本轮触发明文/迁移落盘。
Open-BackupMore
Check '展开更多后明文与迁移按钮可达' ([bool](Eval "['plain','migration'].every(format=>document.getElementById('btn-export-'+format)?.getClientRects().length>0)")) ''

Write-Output ''
Write-Output '[5] 二维码识别：图片 → 本地 wasm 解码 → 同一张预览清单'
# fixture PNG = RFC 6238 附录 B 官方演示种子（GEZDGNBVGY3TQOJQ…）编成的 otpauth:// 链接，
# 不是任何真实凭据；生成口径见 tests/qrimport.test.ts 文件头。
$fixture = Join-Path $root 'tests\fixtures\otpauth-rfc-demo.public.png'
$fixtureB64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($fixture))
# 公开流传的 1×1 透明 PNG（无 QR 图案的有效图，非凭据）——「没有识别到二维码」路径的探针
$tinyB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

Open-Backup
Invoke-BackupMoreAction 'btn-import'
[void](WaitFor "!!document.getElementById('btn-import-file')" 10 '导入选路')
Invoke-WindowFixtureButton '#btn-import-file'
Check '同时选择两张公开二维码图片' (([string](Eval "(()=>{const png='$fixtureB64'; return window.__ioCheck.injectImages(['otpauth-rfc-demo.public.png', png], ['qr-copy.jpg', png])})()")) -eq 'INJECTED') ''
Check '识别进到预览（勾选行出现）' (WaitFor "!!document.querySelector('.dialog input[type=checkbox]')" 20 '预览') ''
$rej = [string](Eval "JSON.stringify(window.__ioCheck.rejections)")
if ($rej -ne '[]') { Write-Output "    未处理异常：$rej" }
$dlgErr = [string](Eval "(()=>{const m=document.querySelector('.dialog .msg.err'); return m? m.textContent : '(无错误提示)'})()")
Write-Output "    错误提示全文：$dlgErr"
$qcaps = [string](Eval "(()=>{const p=[...document.querySelectorAll('.dialog p.caps')][0]; return p? p.textContent : ''})()")
Write-Output "    预览：$qcaps"
Check '跨图片重复被识别且默认不勾，只有 1 条待并入' (($qcaps -match '可导入 1 条' -and $qcaps -match '疑似重复 1 条' -and $qcaps -match '拒收 0 条') -and ([bool](Eval "document.querySelectorAll('.dialog input[type=checkbox]:checked').length===1"))) $qcaps

$mergeQr = ClickByText '"^\u5e76\u5165( [0-9]+ \u6761)?$"'
Write-Output "    $mergeQr"
Check '识别结果并入被触发' ($mergeQr -like 'CLICKED:*') $mergeQr
Check '并入后对话框关闭' (WaitFor "!document.querySelector('.dialog')" 30 '对话框关闭') ''
$afterQr = CardCount
Check '库里正好又多出一条（识别 → 预览 → 并入全链路）' ($afterQr -eq ($after + 1)) "before=$after after=$afterQr"

# 失败路径要诚实：图里没有二维码就明说，且预览勾选行不出现
Invoke-BackupMoreAction 'btn-import'
[void](WaitFor "!!document.getElementById('btn-import-file')" 10 '导入选路')
Invoke-WindowFixtureButton '#btn-import-file'
[void](Eval "window.__ioCheck.injectImages(['tiny.png', '$tinyB64'])")
Check '没有 QR 的图给出显式报错' (WaitFor "(()=>{const m=document.querySelector('.dialog .msg.err'); return !!m && m.textContent.includes('\u6ca1\u6709\u8bc6\u522b\u5230\u4e8c\u7ef4\u7801')})()" 20 '错误提示') ''
Check '预览勾选行没有出现' (-not [bool](Eval "!!document.querySelector('.dialog input[type=checkbox]')")) ''
Check '二维码失败留在对应步骤，重试可直接按键' ([bool](Eval "document.querySelector('.dialog h3')?.textContent==='二维码图片' && document.activeElement?.textContent==='重试'")) ''
[void](Eval "(()=>{const b=[...document.querySelectorAll('.dialog button')].find(x=>/\u8fd4\u56de/.test(x.textContent)); if(b) b.click(); return 1})()")
Check '返回导入首页后焦点回到文件入口' ([bool](Eval "document.activeElement?.id==='btn-import-file'")) ''

Invoke-WindowFixtureButton '#btn-import-file'
[void](Eval "window.__ioCheck.inject('invalid.txt', 'synthetic-import-sentinel!')")
Check '无效迁移文件只报告错误，不回显输入' (WaitFor "(()=>{const m=document.querySelector('.dialog .msg.err');return m?.textContent.includes('第 1 行') && !document.querySelector('.dialog').textContent.includes('synthetic-import-sentinel')})()" 20 '无效迁移文本反馈') ''
[void](ClickByText '"^重试$"')
# 公开向量一（与 tests/migration.test.ts 的 VECTOR_PI 相同，非真实凭据）。
# 来源：https://raw.githubusercontent.com/scito/extract_otp_secrets/master/example_export.txt
$migration = 'otpauth-migration://offline?data=CjUKEPqlBekzoNEukL7qlsjBCDYSDnBpQHJhc3BiZXJyeXBpGgtyYXNwYmVycnlwaSABKAEwAhABGAEgACjr4JKK%2B%2F%2F%2F%2F%2F8B'
Check '同一文件入口可重试并选择迁移 TXT' (([string](Eval "window.__ioCheck.inject('migration.txt', '$migration')")) -eq 'INJECTED') ''
Check '选择 TXT 直接预览，等待显式确认' (WaitFor "document.querySelectorAll('.dialog input[type=checkbox]').length===1 && !document.querySelector('.dialog textarea')" 20 '迁移 TXT 预览') ''
[void](ClickByText '"^返回$"')
Invoke-WindowFixtureButton '#btn-import-paste'
[void](SetVal '.dialog textarea' 0 $migration)
[void](ClickByText '"^预览账号$"')
Check '粘贴同一迁移链接也进入预览' (WaitFor "document.querySelectorAll('.dialog input[type=checkbox]').length===1" 20 '迁移链接预览') ''
Check '预览迁移 TXT 或链接尚未写入库' ((CardCount) -eq $afterQr) ''

# 识别不联网的窗口级证据：wasm 是本机资源（同源 fetch），全程无外联
$fetchInfo = [string](Eval "JSON.stringify({n: window.__ioCheck.fetched.length, urls: window.__ioCheck.fetched})")
Write-Output "    fetch 记录：$fetchInfo"
Check '识别只发起同源请求（wasm 本地自托管，零外联）' ([bool](Eval "window.__ioCheck.fetched.length >= 1 && window.__ioCheck.fetched.every(u => /^(https?:\/\/(127\.0\.0\.1|localhost)(:[0-9]+)?(\/|$)|\/|\.\/|data:|blob:)/.test(u))")) $fetchInfo

# 三个公开测试账号：两个可导出、一个 epoch 不受支持；只有一个账号保存了合成恢复码。
Write-Output '[6] 三种导出出口都将恢复码说明与整条排除分开'
Close-TestDialog
[void](Eval "document.getElementById('btn-back-entries').click(); document.getElementById('btn-add').click(); 1")
[void](SetVal '.dialog textarea' 0 "otpauth://totp/IOCHECK:nonstandard?secret=$DemoSecret&issuer=IOCHECK&epoch=1")
[void](ClickByText '"^保存账号$"')
Check '加入公开的非零 epoch 条目' (WaitFor "!document.querySelector('.dialog') && document.querySelectorAll('article.entry').length===3" 15 '测试账号') ''
Open-Backup
foreach ($format in 'aegis', 'plain', 'migration') {
  Invoke-BackupMoreAction "btn-export-$format"
  if ($format -eq 'aegis') {
    [void](SetVal '.dialog input[type=password]' 0 $ExportPass)
    [void](SetVal '.dialog input[type=password]' 1 $ExportPass)
    [void](ClickByText '"^下一步$"')
  }
  Check-ExportSummary $format 2 1
  $checkGate = @'
(() => {
  const d = document.querySelector('.dialog');
  const button = d?.querySelector('.export-summary + .actions button.primary');
  const excluded = d?.querySelector('.d-card');
  if (!button?.disabled || !excluded?.textContent.includes('nonstandard')) return false;
  const checks = [...d.querySelectorAll('input[type=checkbox]')];
  const ack = checks.find(c => c.closest('label')?.textContent.includes('1 条未包含'));
  if (!ack || ack.checked) return false;
  checks.filter(c => c !== ack).forEach(c => c.click());
  if (!button.disabled) return false;
  ack.click();
  if (button.disabled) return false;
  ack.click();
  return button.disabled;
})()
'@
  Check "$format 整条排除单列，勾选及撤回知悉控制最终动作" ([bool](Eval $checkGate)) ''
  Close-TestDialog
}

# ---------------------------------------------------------------- 收尾

Cleanup-AfterRun

Write-Output ''
Write-Output "==== 失败 $($script:failures) 项 ===="
if ($script:failures -gt 0) { exit 1 }
