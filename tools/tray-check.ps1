<#
  托盘/自启/全局热键的真窗口验收：v1.1 第 3 项里「只有真机才知道」的路径。

  它验（沿用 smoke.ps1 的 CDP 通路与临时库目录，只会动临时目录，绝不碰 %APPDATA% 真库）：
    A. 「更多设置」默认折叠，展开后可操作托盘、开机与热键；
    B. 开「托盘+关窗到托盘+全局热键」保存成功（壳层 apply 不报错）；
    C. WM_CLOSE（UIA WindowPattern.Close 的同物：都走 WM_CLOSE → Rust CloseRequested）
       → 进程存活且窗口 IsWindowVisible=false（关窗到托盘生效）；
    D. pwsh SendInput 发 Ctrl+Alt+O（全局热键是系统级注册，无需窗口在前台）
       → 窗口重新可见且前台进程是 localotp；
    E. 填非法热键串保存 → 面板出现明确报错、对话框不自动收起、注册表未被改动（诚实失败）；
    F. 改回合法串 → 保存成功；
    G. 勾「开机自启」保存 → HKCU\...\Run 出现**精确值名 LocalOTP** 的值 → 取消 → 值消失；
    H. 设备库开启应用锁 → 默认隐藏窗口仍保留会话 → 主动开启失焦上锁 →
       再隐藏时确认落在解锁屏 → 热键唤出仍在解锁屏 → 输口令回列表；
    I. 全部还原后关窗 → 进程退出（X=退出的既有语义还在；仅限脚本自己拉起的实例）。

  注册表安全（本轮收口）：G 段会通过产品写/删 HKCU Run 的自启值。开跑前先查**精确值名
  LocalOTP**（tauri-plugin-autostart → auto-launch 0.6 落笔的名字 = package_info().name =
  productName）：已存在就拒绝开跑并明说「会覆盖真实自启配置」—— 那是用户真实生效的开机
  自启项，验收脚本无权覆盖或删除。要用真机硬跑只能加 -SkipAutostart：G 段整体跳过、
  此模式完全跳过 HKCU Run 的读取、写入与断言，**不计完整通过**（failures +1）。只认精确值名，
  「名称含 localotp」的同名变体与用户其它启动项一概不碰；异常中断留下的、指向本仓库
  debug exe 的 LocalOTP 值会在 finally 里清掉（内容不匹配就不删，报出来留人处理）。

  前置：debug 产物要存在（先跑一次 pnpm tauri dev 或 cargo build）。dev server 不在听
  就自己拉起 pnpm dev，已在听就复用（别人的 dev server 不动不收）；脚本自己拉起实例时
  带 LOCALOTP_VAULT_DIR=<临时目录>（只有 debug 构建认这个变量），跑完自己收掉。

  用法： pwsh -NoProfile -File tools/tray-check.ps1 [-Keep] [-SkipAutostart]
#>
param(
  [int]$Port = 9223,
  [string]$Match = '5173',
  [string]$VaultDir = (Join-Path $env:TEMP 'lotp-tray-check'),
  [switch]$Keep,
  [switch]$SkipAutostart
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'window-fixtures.ps1')
$script:failures = 0
$script:ws = $null
$script:id = 0
$script:launched = $null
$script:hwnd = [IntPtr]::Zero
$root = (Resolve-Path "$PSScriptRoot\..").Path

# ---------------------------------------------------------------- CDP 通路（与 smoke.ps1 同款）

function Try-Connect {
  try {
    $targets = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/list" -TimeoutSec 3
    $page = $targets | Where-Object { $_.type -eq 'page' -and $_.url -like "*$Match*" } | Select-Object -First 1
    if (-not $page) { return $false }
    $script:ws = New-Object System.Net.WebSockets.ClientWebSocket
    $script:ws.ConnectAsync([Uri]$page.webSocketDebuggerUrl, [Threading.CancellationToken]::None).Wait()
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
# vite strictPort 固定端口不漂移）。vite 没跑时窗口停在 chrome-error 错误页，后续 Eval
# 全是莫名错误。所以先探 devUrl 端口，没起来就自己拉 pnpm dev，等 HTTP 就绪再继续；
# 自己拉的（devOwned）跑完连进程树一起收掉，复用的（上一轮或别人起的）不动不收。
# 与 tools/io-check.ps1 / tools/smoke.ps1 同款实现、同一条教训。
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
  $devLog = Join-Path $env:TEMP 'lotp-tray-check-dev.log'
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
  # 本脚本没有 trap 兜底（Connect 在 try 块之外），超时自己收掉自己拉的 dev server
  # 再 throw —— 绝不把没验证成功的孤儿进程留在机器上。
  if (-not $script:devProc.HasExited) { & taskkill /T /F /PID $script:devProc.Id 2>&1 | Out-Null }
  throw "devUrl 端口 $devPort 等 60s 仍未就绪（dev server 日志 $devLog，自己拉的已收掉）"
}

function Connect {
  Ensure-DevServer
  for ($i = 0; $i -lt 4; $i++) { if (Try-Connect) { Bring-ToFront; return }; Start-Sleep -Milliseconds 400 }
  Launch-DevExe
  for ($i = 0; $i -lt 60; $i++) { Start-Sleep -Seconds 1; if (Try-Connect) { Bring-ToFront; return } }
  throw "拉起来之后仍然连不上 CDP（端口 $Port）"
}

# 与 smoke.ps1 同一前提：dev 二进制按 devUrl(localhost:5173) 加载页面。vite 没跑时窗口
# 停在 chrome-error 错误页，后续 Eval 全是莫名错误——轮询重导航直到页面真就绪。走到这里
# 时 dev server 已由 Ensure-DevServer 确保在听（没起来早就 throw 了），再失败就是页面级
# 问题（WebView2 没连上 CDP / 导航没完成），报错文案指向真实根因。
function Wait-DevPage {
  $url = ''
  for ($i = 0; $i -lt 30; $i++) {
    try { $url = [string](Eval 'location.href') } catch { $url = '' }
    if ($url -like '*localhost:5173*' -or $url -like '*127.0.0.1:5173*') {
      try {
        if ((Eval "(()=>{try{window.localStorage.length; return 'ok'}catch(e){return 'no'}})()") -eq 'ok') { return }
      } catch { }
    }
    [void](Cdp 'Page.navigate' @{ url = 'http://localhost:5173/' })
    Start-Sleep -Seconds 1
  }
  throw "页面 30s 内没在 http://localhost:5173/ 就绪（停在 '$url'）——dev server 端口已由 Ensure-DevServer 确保就绪，查 WebView2/CDP 通路或 vite 日志（$env:TEMP\lotp-tray-check-dev.log）"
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
      $res = $script:ws.ReceiveAsync($s2, [Threading.CancellationToken]::None).Result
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

function Text { [string](Eval 'document.body.innerText') }

function ClickText([string]$pattern) {
  $js = $pattern | ConvertTo-Json
  [string](Eval "(()=>{const b=[...document.querySelectorAll('button')].find(x=>new RegExp($js).test(x.textContent.trim())); if(!b) return 'NOBUTTON'; b.click(); return b.textContent.trim()})()")
}

function TypeNth([string]$selector, [int]$i, [string]$value) {
  $j = $selector | ConvertTo-Json
  $ok = Eval "(()=>{const ns=[...document.querySelectorAll($j)]; const n=ns[$i]; if(!n) return 'NOFIELD'; n.value=''; n.focus(); return document.activeElement===n?'ok':'NOFOCUS'})()"
  if ($ok -eq 'ok') { [void](Cdp 'Input.insertText' @{ text = $value }) }
  $got = [int](Eval "(()=>{const ns=[...document.querySelectorAll($j)]; return ns[$i]? ns[$i].value.length : -1})()")
  if ($got -ne $value.Length) {
    # 兜底：焦点被抢时直接赋值 + input 事件（原生 input 等价于真实输入；表达式不打印，口令不回显）
    $v = $value | ConvertTo-Json
    [void](Eval "(()=>{const ns=[...document.querySelectorAll($j)]; const n=ns[$i]; if(!n) return 'NOFIELD'; n.value=$v; n.dispatchEvent(new Event('input',{bubbles:true})); return 1})()")
    $got = [int](Eval "(()=>{const ns=[...document.querySelectorAll($j)]; return ns[$i]? ns[$i].value.length : -1})()")
  }
  Write-Host "   [$selector][$i] 写入 $($value.Length) 字符 → 字段现有 $got"
  return ($got -eq $value.Length)
}

function OpenSettings {
  [void](Eval "(()=>{const b=document.getElementById('btn-settings'); if(b){b.click(); return 'ok'} return 'NOBUTTON'})()")
  $deadline = (Get-Date).AddSeconds(10)
  while ((Get-Date) -lt $deadline) {
    if ([bool](Eval "!!document.querySelector('.scrim')")) { return $true }
    Start-Sleep -Milliseconds 300
  }
  return $false
}

function Wait-Dom([string]$condExpr, [int]$seconds = 90) {
  for ($i = 0; $i -lt ($seconds * 2); $i++) {
    [void](Eval "(()=>{document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true})); return 1})()")
    Start-Sleep -Milliseconds 500
    if ([bool](Eval $condExpr)) { return $true }
  }
  return $false
}

# 合成 click / insertText 不会触发产品监听的 pointerdown（空闲锁的 lastActivity 口径），
# 长流程段之间必须派一个真实活动事件保活，否则空闲 60 秒锁会在保存的 await 中打断——
# 这与 smoke.ps1 的 Wait-Dom 是同一哲学：喂自动化活动，不改产品安全语义
function Poke {
  [void](Eval "(()=>{document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true})); return 1})()")
}

function Check([string]$name, $ok, [string]$detail = '') {
  if ($ok) { Write-Output "  ok    $name" }
  else { $script:failures++; Write-Output "  FAIL  $name   $detail" }
}

Add-Type -Namespace Native -Name Foreground -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
'@
. (Join-Path $PSScriptRoot 'owned-window.ps1')

function Bring-ToFront {
  $p = Get-Process localotp -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if ($p) { [void][Native.Foreground]::SetForegroundWindow($p.MainWindowHandle) }
}

Add-Type -Namespace Native -Name ShellKeys -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
[StructLayout(LayoutKind.Sequential)]
public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
[StructLayout(LayoutKind.Sequential)]
public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
[StructLayout(LayoutKind.Explicit)]
public struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
[StructLayout(LayoutKind.Sequential)]
public struct INPUT { public uint type; public InputUnion U; }
[DllImport("user32.dll", SetLastError = true)]
public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

// Ctrl+Alt+O 一整套按下/抬起（全局热键是系统级注册，pwsh 有焦点也照样触发）
public static void SendCtrlAltO() {
  const ushort VK_CONTROL = 0x11, VK_MENU = 0x12, VK_O = 0x4F;
  const uint KEYUP = 0x0002, KEYBOARD = 1;
  INPUT[] inp = new INPUT[6];
  ushort[] vks = { VK_CONTROL, VK_MENU, VK_O, VK_O, VK_MENU, VK_CONTROL };
  for (int i = 0; i < 6; i++) {
    inp[i].type = KEYBOARD;
    inp[i].U.ki.wVk = vks[i];
    if (i >= 3) inp[i].U.ki.dwFlags = KEYUP;
  }
  SendInput((uint)inp.Length, inp, Marshal.SizeOf(typeof(INPUT)));
}
'@

function Close-MainWindow {
  # WM_CLOSE → Rust CloseRequested：与 UIA WindowPattern.Close 同一条通路
  [void][Native.ShellKeys]::PostMessage($script:hwnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
}

function Test-Visible { [bool][Native.ShellKeys]::IsWindowVisible($script:hwnd) }

# ── HKCU Run 自启值（本轮收口：只认精确值名，绝不覆盖/删除用户既有值）──
# 值名口径：tauri-plugin-autostart 2.7 → auto-launch 0.6 写的是 package_info().name
# （= tauri.conf.json 的 productName = "LocalOTP"），落在 HKCU\...\Run。注册表值名
# 不区分大小写，用 -ieq 精确比对；旧实现按「名称含 localotp」匹配，会把用户自己的
# LocalOTP-backup / MyLocalOTP 之类变体卷进来，E.3/G.2/I.1 的断言也会跟着误判。
$RunKeyPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$AutostartValueName = 'LocalOTP'
$OwnedDebugExe = (Join-Path $root 'src-tauri\target\debug\localotp.exe').ToLowerInvariant()

function Get-RunKeyNames {
  $key = Get-Item -LiteralPath $RunKeyPath -ErrorAction SilentlyContinue
  # PowerShell 会把单元素数组在函数输出时展开成字符串；不显式保留数组时，
  # 调用方的 $names[0] 会取到首字符 "L"，随后按不存在的属性名读取注册表。
  if ($null -eq $key) { Write-Output -NoEnumerate @(); return }
  Write-Output -NoEnumerate @($key.GetValueNames() | Where-Object { $_ -ieq $AutostartValueName })
}

# 快照：值名 → 内容。内容只参与比较/哈希，任何路径都不打印（值里是 exe 命令行，不算凭据，
# 但「不回显」是本仓库脚本的一贯口径）。
function Get-RunKeySnapshot {
  $names = Get-RunKeyNames
  $out = @{}
  if ($names.Count -gt 0) {
    $key = Get-Item -LiteralPath $RunKeyPath
    foreach ($n in $names) { $out[$n] = [string]$key.GetValue($n, '') }
  }
  return $out
}

# 默认保护已存在的同名值；显式跳过时，连预检与收尾也不读取 HKCU Run。
$script:skipAutostart = [bool]$SkipAutostart
$script:preExistingRun = if ($script:skipAutostart) { @{} } else { Get-RunKeySnapshot }
if ($script:preExistingRun.Count -gt 0) {
  Write-Output '✗ HKCU Run 已存在 LocalOTP 启动项。请使用 -SkipAutostart 跳过注册表检查。'
  exit 2
}

# 更多设置中的壳层控件按标签定位。
function Set-ShellControls([bool]$tray, [bool]$closeTray, [bool]$autostart, [bool]$hotkey, [string]$hotkeyAcc, [bool]$save) {
  $state = [string](Eval @"
(()=>{
  const o=document.getElementById('settings-advanced'); if(!o) return 'NOOVERLAY';
  const byLabel=(t)=>{const l=[...o.querySelectorAll('label.check-row')].find(x=>x.textContent.includes(t)); return l?l.querySelector('input'):null};
  const trayI=byLabel('系统托盘图标'), closeI=byLabel('关闭按钮隐藏到托盘'), autoI=byLabel('开机自启'), hotI=byLabel('全局热键唤起主窗口');
  if(closeI) closeI.checked=$($closeTray.ToString().ToLower());
  if(trayI){ trayI.checked=$($tray.ToString().ToLower()); trayI.dispatchEvent(new Event('change',{bubbles:true})); }
  if(autoI) autoI.checked=$($autostart.ToString().ToLower());
  if(hotI) hotI.checked=$($hotkey.ToString().ToLower());
  const acc=[...o.querySelectorAll('.field-block')].find(x=>x.textContent.includes('热键组合'))?.querySelector('input');
  if(acc && '$hotkeyAcc' !== ''){ acc.value='$hotkeyAcc'; acc.dispatchEvent(new Event('input',{bubbles:true})); }
  return JSON.stringify({controls:[trayI, closeI, autoI, hotI].filter(Boolean).length, acc:acc?acc.value:null,
    closeAfter: closeI ? closeI.checked : null});
})()
"@)
  Write-Host "   控件状态：$state"
  if ($save) {
    $script:lockBefore = [bool](Eval "document.getElementById('view-locked')?.hidden === false")
    [void](Eval "(()=>{const details=document.getElementById('settings-advanced'),button=document.getElementById('btn-save-shell-settings'); if(!details||!button||button.matches(':disabled')) throw Error('壳层保存按钮不可用'); details.open=true; button.click(); return 1})()")
    if (-not (Wait-Dom "!!document.getElementById('shell-settings-feedback')?.textContent && !document.querySelector('.settings-panel')?.disabled" 20)) {
      $diag = [string](Eval "JSON.stringify({locked:document.getElementById('view-locked')?.hidden===false,stageHidden:document.getElementById('stage')?.hidden===true,scrim:!!document.querySelector('.scrim'),panel:!!document.querySelector('.settings-panel'),panelDisabled:document.querySelector('.settings-panel')?.disabled??null,feedback:(document.getElementById('shell-settings-feedback')?.textContent??null),feedbackConnected:!!document.getElementById('shell-settings-feedback'),saveBtn:!!document.getElementById('btn-save-shell-settings'),saveBtnDisabled:document.getElementById('btn-save-shell-settings')?.disabled??null,entries:document.querySelectorAll('article.entry').length,lockLog:(window.__lockLog??null)})")
      Write-Host "   保存未结束诊断：$diag"
      throw '壳层设置保存未结束或缺少反馈'
    }
    $script:lastSaveMsg = [string](Eval "document.getElementById('shell-settings-feedback').textContent")
    # 分组保存留在设置中，便于继续修改。验收动作明确关闭成功分支，失败继续留给下一次修正。
    if ([bool](Eval "document.getElementById('shell-settings-feedback').classList.contains('ok')")) {
      [void](Eval "document.querySelector('.dialog-head button').click(); 1")
      if (-not (Wait-Dom "!document.querySelector('.scrim')" 10)) { throw '关闭设置失败' }
    }
  }
  return $state
}

# ---------------------------------------------------------------- 跑

Write-Output ''
Write-Output '═══ LocalOTP 托盘/自启/热键 真窗口验收 ═══'
$existing = Get-Process localotp -ErrorAction SilentlyContinue
if ($existing) { throw '已有 localotp 实例。请先关闭它，或在隔离环境中运行本脚本。' }
$cdpBusy = $false
try { $null = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 2; $cdpBusy = $true } catch { }
if ($cdpBusy) { throw 'CDP 端口已占用，拒绝复用现有窗口。' }
$fixtureVault = New-WindowFixtureVault $VaultDir
$VaultDir = $fixtureVault.Path

try {
  # 必须在 try 内：dev 服务器没跑时这里会 throw，finally 才能收掉自己拉起的实例
  Connect
  # 隐藏后 MainWindowHandle 会变 0，只从本轮 PID 提前取句柄。
  $script:hwnd = [Native.OwnedWindow]::FindMain($script:launched.Id)
  Check '0.1 抓到主窗口句柄' ($script:hwnd -ne [IntPtr]::Zero) ''
  Wait-DevPage
  Assert-WindowFixtureVault $VaultDir
  # ── 0. 复位：localStorage 清空 + 刷新（空会话足够测壳层；不需要主口令）──
  [void](Eval "window.localStorage.clear(); 'ok'")
  [void](Cdp 'Page.navigate' @{ url = 'http://localhost:5173/' })
  Start-Sleep -Seconds 2
  $t = Text
  Check '0.2 空库首屏可添加首个账号' (($t -match '添加第一个账号') -and ($t -notmatch '未设防')) ($t.Substring(0, [Math]::Min(140, $t.Length)))
  Bring-ToFront

  # ── A. 设置面板默认折叠壳层控件 ──
  [void](OpenSettings)
  $state = Set-ShellControls $false $false $false $false '' $false
  Check 'A.1 设置面板打开了' ($state -ne 'NOOVERLAY' -and $state -ne '') $state
  $o = $state | ConvertFrom-Json
  Check 'A.2 更多设置包含四个壳层开关及热键输入框' (($o.controls -eq 4) -and ($o.acc -eq 'Ctrl+Alt+O')) $state
  Check 'A.3 更多设置默认收起' ([bool](Eval "document.getElementById('settings-advanced')?.open === false")) ''
  [void](Eval "document.querySelector('#settings-advanced summary').click(); 1")
  $t = Text
  Check 'A.5 展开后显示托盘、开机与热键' (($t -match '托盘、开机与热键') -and ($t -match '系统托盘图标') -and ($t -match '开机自启') -and ($t -match '全局热键唤起主窗口')) ''
  $shellVisible = [bool](Eval "(()=>{const names=['系统托盘图标','关闭按钮隐藏到托盘','开机自启','全局热键唤起主窗口']; const o=document.querySelector('.scrim'); if(!o) return false; const labels=[...o.querySelectorAll('label.check-row')]; const controls=names.map(t=>labels.find(x=>x.textContent.includes(t))?.querySelector('input[type=checkbox]')); const acc=[...o.querySelectorAll('input[type=text]')].find(x=>!!x.closest('.field-block')&&/热键组合/.test(x.closest('.field-block').textContent||'')); return controls.length===4 && controls.every(n=>n && n.getClientRects().length>0 && !n.closest('details:not([open])')) && !!acc && acc.getClientRects().length>0 && !acc.closest('details:not([open])')})()")
  Check 'A.5b 展开的四个壳层开关与热键串可见' $shellVisible ''
  # UI 侧联动：勾着「关窗到托盘」去关托盘图标，关窗到托盘必须被当场取消（normalizeSettings 的 UI 前置）
  $state = Set-ShellControls $false $true $false $false '' $false
  $o = $state | ConvertFrom-Json
  Check 'A.6 关掉托盘图标时 UI 当场强制取消「关窗到托盘」' ($o.closeAfter -eq $false) "closeAfter=$($o.closeAfter)"

  # ── B. 开托盘 + 关窗到托盘 + 热键（默认 Ctrl+Alt+O），保存成功 ──
  $state = Set-ShellControls $true $true $false $true 'Ctrl+Alt+O' $true
  if (-not (Wait-Dom "!document.querySelector('.scrim') && window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>s.exists && s.protection==='device')" 45)) { throw '设置没有直接提交到设备保护库。' }
  $t = Text
  Check 'B.1 保存后无壳层报错' ($t -notmatch '壳层未能生效|注册失败') ($t.Substring(0, [Math]::Min(160, $t.Length)))
  Check 'B.2 托盘开 + 关窗到托盘的组合能共存（保存成功路径）' ($t -notmatch '未能生效') ''

  # ── C. WM_CLOSE → 隐藏到托盘，进程存活 ──
  Close-MainWindow
  Start-Sleep -Seconds 2
  Check 'C.1 窗口已隐藏（IsWindowVisible=false）' (-not (Test-Visible)) ''
  # 复用分支（脚本没自己拉实例）launched 为 null，探测退化为按进程名查
  $alive = if ($script:launched) { Get-Process -Id $script:launched.Id -ErrorAction SilentlyContinue } else { Get-Process localotp -ErrorAction SilentlyContinue | Select-Object -First 1 }
  Check 'C.2 进程还活着（X 没有退出）' ($null -ne $alive) ''

  # ── D. 全局热键唤起（系统级，窗口隐藏时也能按出来）──
  [Native.ShellKeys]::SendCtrlAltO()
  $fgpid = 0
  $pidOk = $false
  for ($attempt = 0; $attempt -lt 40; $attempt++) {
    $fg = [Native.ShellKeys]::GetForegroundWindow()
    [void][Native.ShellKeys]::GetWindowThreadProcessId($fg, [ref]$fgpid)
    $pidOk = $alive -and $fgpid -eq $alive.Id
    if ($pidOk -and (Test-Visible)) { break }
    Start-Sleep -Milliseconds 50
  }
  Check 'D.1 窗口重新可见' (Test-Visible) ''
  Check 'D.2 前台窗口属于 localotp 进程' $pidOk "fgpid=$fgpid pid=$($alive.Id)"

  # ── E. 非法热键串：保存后必须显性报错，注册表/热键状态不变 ──
  Bring-ToFront
  Start-Sleep -Milliseconds 400
  [void](OpenSettings)
  $state = Set-ShellControls $true $true $false $true 'Fake+Key' $true
  $errShown = $false
  for ($i = 0; $i -lt 10; $i++) {
    $m = [string](Eval "(()=>{const n=document.querySelector('.scrim .msg.err'); return n?n.textContent:''})()")
    if ($m.Length -gt 0) { $errShown = $true; Write-Host "   报错文案：$m"; break }
    Start-Sleep -Milliseconds 500
  }
  Check 'E.1 非法热键串保存后面板出现明确报错（不静默吞）' $errShown ''
  Check 'E.2 对话框没有自动收起（错误必须被看见）' ([bool](Eval "!!document.querySelector('.scrim')")) ''
  if (-not $script:skipAutostart) { Check 'E.3 注册表仍无 LocalOTP 自启值（失败路径不碰注册表）' ((Get-RunKeyNames).Count -eq 0) '' }

  # ── F. 改回合法串，恢复成功 ──
  $state = Set-ShellControls $true $true $false $true 'Ctrl+Alt+O' $true
  $t = Text
  Check 'F.1 改回 Ctrl+Alt+O 保存成功' ($t -notmatch '壳层未能生效') ''

  # ── G. 开机自启：注册表写 → 删（-SkipAutostart 时整段跳过，不计完整通过）──
  if ($script:skipAutostart) {
    Write-Output '  （-SkipAutostart：G 段跳过，绝不写/删注册表里的 LocalOTP 自启值）'
    $script:failures++
    Write-Output '  SKIP  G.1-G.2（-SkipAutostart 模式按约定不计完整通过）'
  } else {
    [void](OpenSettings)
    [void](Set-ShellControls $true $true $true $true 'Ctrl+Alt+O' $true)
    $entryName = $null
    for ($i = 0; $i -lt 10; $i++) {
      $names = Get-RunKeyNames
      if ($names.Count -gt 0) { $entryName = $names[0]; break }
      Start-Sleep -Milliseconds 500
    }
    Check 'G.1 HKCU Run 出现精确值名 LocalOTP 的自启值' ($null -ne $entryName) ''
    if ($entryName) { Write-Output "   自启值名：$entryName（值内容是当前 exe 路径，不打印）" }
    # 写下来的值必须指向本仓库的 debug exe —— 不是的话说明动到了别的东西，立刻红
    if ($entryName) {
      $v = [string](Get-ItemPropertyValue -LiteralPath $RunKeyPath -Name $entryName)
      Check 'G.1b 自启值指向本仓库 debug exe（只比对路径，不打印值）' ($v.ToLowerInvariant().Contains($OwnedDebugExe)) ''
    }

    [void](OpenSettings)
    [void](Set-ShellControls $true $true $false $true 'Ctrl+Alt+O' $true)
    $gone = $false
    for ($i = 0; $i -lt 10; $i++) {
      if ((Get-RunKeyNames).Count -eq 0) { $gone = $true; break }
      Start-Sleep -Milliseconds 500
    }
    Check 'G.2 取消勾选后自启值消失' $gone ''
  } # end G 段 else（-SkipAutostart 跳过）

  # ── H. 加密会话：WM_CLOSE 藏托盘必须落在解锁屏（blur 路径的实锤断言）──
  # 评审探针实证：tao 的 hide 只 ShowWindow(SW_HIDE)，不动 WebView2 controller，
  # visibilityState 保持 'visible'、visibilitychange 永不触发；锁屏走 app.ts 的
  # window blur 路径。本段把「托盘隐藏再唤出落在解锁屏」变成脚本断言，不依赖
  # visibilitychange 机制——WebView2 若改掉 hide 时的 blur 行为，这里会红。
  $testPass = 'tray-check-主口令-6161'
  Bring-ToFront
  Poke
  Start-Sleep -Milliseconds 300
  [void](Eval "document.getElementById('btn-add').click(); 1")
  Poke
  [void](TypeNth '.dialog input[type=text]' 0 'Tray Demo')
  [void](Eval "document.querySelector('#account-optional summary').click(); 1")
  [void](TypeNth '.dialog input[type=text]' 1 'demo@example.com')
  [void](TypeNth '.dialog textarea' 0 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')
  [void](ClickText '^保存账号$')
  $created = Wait-Dom "!document.querySelector('.dialog') && document.querySelectorAll('article.entry').length===1" 60
  $device = $created -and (Test-Path (Join-Path $VaultDir 'vault.lotp')) -and [bool](Eval "window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>s.protection==='device')")
  Check 'H.1 设备保护库中新建账号成功' $device ''
  Check 'H.1a 账号变更已生成本机加密恢复副本' ((Test-Path (Join-Path $VaultDir 'vault.recovery.lotp') -PathType Leaf) -and [bool](Eval "window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>s.local_backup_state==='current')")) ''
  if (-not $device) { throw '首次保存未建立设备库，无法继续托盘锁定验收' }
  Close-MainWindow
  Start-Sleep -Seconds 2
  Check 'H.1b 设备保护模式也能隐藏到托盘' (-not (Test-Visible)) ''
  [Native.ShellKeys]::SendCtrlAltO()
  Start-Sleep -Seconds 2
  $deviceUsable = [bool](Eval "document.getElementById('view-locked')?.hidden===true && document.getElementById('stage')?.hidden===false && document.querySelectorAll('article.entry').length===1 && !document.querySelector('.dialog') && window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>s.protection==='device' && s.state==='unlocked')")
  Check 'H.1c 设备模式重新显示后可直接使用原账号' ((Test-Visible) -and $deviceUsable) ''
  [void](OpenSettings)
  [void](Eval "document.getElementById('btn-enable-app-lock').click(); 1")
  if (-not (Wait-Dom "document.querySelectorAll('#app-lock-form input[type=password]').length===2" 10)) { throw '应用锁设置表单未出现' }
  [void](TypeNth '#app-lock-form input[type=password]' 0 $testPass)
  [void](TypeNth '#app-lock-form input[type=password]' 1 $testPass)
  [void](Eval "document.getElementById('app-lock-form').requestSubmit(); 1")
  $lockedMode = Wait-Dom "!document.getElementById('app-lock-form') && window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>s.protection==='password')" 60
  Check 'H.2 明确开启应用锁后保留原条目' ($lockedMode -and [bool](Eval "document.querySelectorAll('article.entry').length===1")) ''
  if (-not $lockedMode) { throw '应用锁未开启，无法继续托盘锁定验收' }
  [void](Eval "document.querySelector('.dialog-head button')?.click(); 1")
  [void](Wait-Dom "!document.querySelector('.dialog')" 5)

  Close-MainWindow
  Start-Sleep -Seconds 2
  Check 'H.2b 新应用锁默认不会因隐藏窗口立即锁定' ((-not (Test-Visible)) -and [bool](Eval "document.getElementById('view-locked')?.hidden===true")) ''
  [Native.ShellKeys]::SendCtrlAltO()
  if (-not (Wait-Dom "document.getElementById('view-locked')?.hidden===true && document.querySelectorAll('article.entry').length===1" 10)) { throw '默认应用锁隐藏后未回到列表' }
  [void](OpenSettings)
  [void](Eval "document.querySelector('#settings-lock-options summary').click(); 1")
  [void](Eval "(()=>{const p=document.getElementById('settings-lock-options'); const idle=p?.querySelector('select'),blur=p?.querySelector('input[type=checkbox]'); if(idle?.value!=='0'||!blur||blur.checked) throw Error('新库自动上锁默认值不符'); blur.click(); return 1})()")
  if (-not (Wait-Dom "!document.querySelector('.settings-panel')?.disabled && window.__TAURI_INTERNALS__.invoke('vault_read').then(raw=>JSON.parse(raw).settings.lockOnBlur===true)" 10)) { throw '失焦上锁选项未即时保存' }
  [void](Eval "document.querySelector('.dialog-head button').click(); 1")
  if (-not (Wait-Dom "!document.querySelector('.dialog')" 10)) { throw '关闭设置失败' }

  Close-MainWindow
  Start-Sleep -Seconds 2
  Check 'H.3 加密会话窗口已隐藏' (-not (Test-Visible)) ''
  for ($i = 0; $i -lt 20; $i++) {
    if ([bool](Eval "document.getElementById('view-locked')?.hidden === false && document.getElementById('stage')?.hidden === true")) { break }
    Start-Sleep -Milliseconds 500
  }
  # 即使隐藏未导致浏览器 visibilitychange 或失焦，原生隐藏事件也应落实失焦上锁偏好。
  # 注意 view-main 是 stage 的子节点，锁定时靠父级 stage.hidden 隐藏，自身 hidden 恒 false。
  $hiddenState = [string](Eval "JSON.stringify({vis: document.visibilityState, locked: document.getElementById('view-locked')?.hidden === false, stageHidden: document.getElementById('stage')?.hidden === true})")
  Write-Host "   隐藏态探针：$hiddenState"
  $hs = $hiddenState | ConvertFrom-Json
  Check 'H.4 隐藏即落在解锁屏并隐藏账号列表' ($hs.locked -and $hs.stageHidden) $hiddenState

  [Native.ShellKeys]::SendCtrlAltO()
  Start-Sleep -Seconds 2
  Check 'H.5 热键唤出后窗口可见' (Test-Visible) ''
  $afterShow = [string](Eval "JSON.stringify({vis: document.visibilityState, locked: document.getElementById('view-locked')?.hidden === false})")
  Check 'H.6 托盘隐藏再唤出仍落在解锁屏' (($afterShow | ConvertFrom-Json).locked) $afterShow
  $wasLocked = $hs.locked -and ($afterShow | ConvertFrom-Json).locked -and
    [bool](Eval "document.getElementById('lk-pw')?.getClientRects().length>0 && document.getElementById('stage')?.hidden===true")
  if ($wasLocked) {
    Poke
    [void](TypeNth '.gate input[type=password]' 0 $testPass)
    [void](ClickText '^解锁$')
  }
  # 判据必须用 stage（view-main 是 stage 的子节点，自身 hidden 恒 false——H.4 探针实证，
  # 之前用 view-main.hidden 判「解锁成功」第一轮就假 break，导致后续在锁定屏上保存被
  # 保存 handler 的 if (!model.payload) 静默吞掉）
  $back = $false
  for ($i = 0; $wasLocked -and $i -lt 60; $i++) {
    if ([bool](Eval "document.getElementById('stage')?.hidden === false && document.getElementById('view-locked')?.hidden === true && document.querySelectorAll('article.entry').length===1")) { $back = $true; break }
    Poke
    Start-Sleep -Milliseconds 500
  }
  Check 'H.7 正确主口令解锁回到列表' $back ''

  # ── I. 全部还原：关窗到托盘/热键关闭（托盘保持出厂默认开），X=退出语义回归 ──
  Bring-ToFront
  Poke
  [void](OpenSettings)
  Poke
  # 锁屏触发源探针：hook blur/focus/visibilitychange 的时序，保存前后读日志
  [void](Eval "(()=>{window.__lockLog=[]; window.addEventListener('blur',()=>window.__lockLog.push('blur@'+Date.now())); window.addEventListener('focus',()=>window.__lockLog.push('focus@'+Date.now())); document.addEventListener('visibilitychange',()=>window.__lockLog.push('vis:'+document.visibilityState+'@'+Date.now())); return 1})()")
  [void](Set-ShellControls $true $false $false $false 'Ctrl+Alt+O' $true)
  $lockLog = [string](Eval "JSON.stringify(window.__lockLog)")
  Write-Host "   还原保存反馈：$($script:lastSaveMsg) | 保存点击前已锁屏：$($script:lockBefore) | 事件日志：$lockLog"
  if (-not $script:skipAutostart) { Check 'I.1 还原后注册表无 LocalOTP 残留' ((Get-RunKeyNames).Count -eq 0) '' }
  Check 'I.1b 还原保存报「已保存。」且壳层已按还原值执行' ($script:lastSaveMsg -eq '已保存。') $script:lastSaveMsg

  Bring-ToFront
  Start-Sleep -Milliseconds 400
  Close-MainWindow
  if ($script:launched) {
    for ($i = 0; $i -lt 10; $i++) {
      Start-Sleep -Seconds 1
      $still = Get-Process -Id $script:launched.Id -ErrorAction SilentlyContinue
      if ($null -eq $still) { break }
      Write-Host ("   退出等待：t+{0}s 进程在，窗口可见={1}" -f ($i + 1), (Test-Visible))
    }
    Check 'I.2 还原后 WM_CLOSE = 退出（既有语义逐字节回归）' ($null -eq $still) ''
  } else {
    Write-Output '   （复用的实例不是本脚本拉起的，跳过退出检查，不收别人的窗口）'
  }
} finally {
  if ($script:ws) { $script:ws.Dispose() }
  if ($script:launched -and -not $Keep) {
    Stop-Process -Id $script:launched.Id -Force -ErrorAction SilentlyContinue
    Write-Output '（已收掉自己拉起的实例）'
  }
  # 只收自己拉的 dev server（devOwned）；复用别人的不碰 —— 下一轮脚本还要用
  if ($script:devOwned -and $script:devProc -and -not $script:devProc.HasExited) {
    & taskkill /T /F /PID $script:devProc.Id 2>&1 | Out-Null
    Write-Output '（已收掉自己拉起的 dev server）'
  }

  # ── 注册表收尾（与开跑预检同一套读取函数）──
  $afterRun = if ($script:skipAutostart) { @{} } else { Get-RunKeySnapshot }
  if (-not $script:skipAutostart -and $script:preExistingRun.Count -eq 0 -and $afterRun.Count -gt 0) {
    # 开跑前没有、跑完留下了 = 异常中断（G 段 enable 后没走到 disable）。
    # 只删指向本仓库 debug exe 的那条；内容对不上就留着并报出来，绝不误删用户配置。
    $owned = $false
    foreach ($v in $afterRun.Values) { if ($v.ToLowerInvariant().Contains($OwnedDebugExe)) { $owned = $true } }
    if ($owned) {
      Remove-ItemProperty -LiteralPath $RunKeyPath -Name $AutostartValueName -ErrorAction SilentlyContinue
      Write-Output '（收尾：清掉本次运行写下的 LocalOTP 自启值 —— 只删指向本仓库 debug exe 的那条）'
    } else {
      Write-Output '！收尾发现 LocalOTP 自启值但不指向本仓库 debug exe，不删（可能是你自己的配置），请人工确认。'
      $script:failures++
    }
  }
  # 开跑前就有的值（-SkipAutostart 之外的路径到不了这里 —— 预检会 exit 2）：永远不碰
  if (-not $Keep) { Remove-WindowFixtureVault $fixtureVault }
}

Write-Output ''
if ($script:failures -eq 0) {
  Write-Output '═══ 托盘/自启/热键验收全部通过 ═══'
} elseif ($script:skipAutostart -and $script:failures -eq 1) {
  Write-Output '═══ 已执行的检查通过；开机自启已跳过，全量验收未完成 ═══'
} else {
  $failedChecks = $script:failures - [int][bool]$script:skipAutostart
  Write-Output "═══ 验收失败 $failedChecks 项 ═══"
}
exit $script:failures
