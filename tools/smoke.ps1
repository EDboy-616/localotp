<#
  P4+P5 端到端冒烟：驱动真实 WebView2 窗口，把「只有打开界面才能验」的路径变成断言。

  它会：dev server（tauri.conf.json 的 build.devUrl）不在听就自己拉起 pnpm dev，已在听
  就复用（别人的 dev server 不动不收）；没有调试端口时自己拉起
  src-tauri\target\debug\localotp.exe（带 LOCALOTP_VAULT_DIR=<临时目录>，只有 debug 构建
  认这个变量，正式构建没有这条通路），跑完自己收掉；已有 localotp 实例或 CDP 端口被占时
  拒绝运行，避免把别人的实例误当自己的重启对象。开头会清空本脚本的临时目录并刷新页面，所以可以反复跑。**只会动临时目录，绝不碰 %APPDATA% 里的真库。**

  关于自动上锁：产品默认「失焦即锁」，而我每敲一条 pwsh 都会从窗口手里抢走焦点，
  于是表单会被自己的安全策略清掉。所以脚本在验完失焦上锁之后，暂时把这两条关掉，
  跑完后面的段落；这样测的是同一套代码路径，只是不被我的自动化手势打断。

  用法： pwsh -NoProfile -File tools/smoke.ps1 [-Keep]
#>
param(
  [int]$Port = 9223,
  [string]$Match = '5173',
  [string]$Master = 'smoke-主口令-1234',
  [string]$DemoSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', # RFC 6238 官方向量里的种子，不是任何真实站点的
  [string]$VaultDir = (Join-Path $env:TEMP 'lotp-smoke'),
  [switch]$Keep
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'owned-window.ps1')
. (Join-Path $PSScriptRoot 'window-fixtures.ps1')
$script:failures = 0
$script:ws = $null
$script:id = 0
$script:launched = $null # 自己拉起来的进程才由自己收掉
$root = (Resolve-Path "$PSScriptRoot\..").Path
$defaultServers = 'pool.ntp.org, ntp.aliyun.com, cn.pool.ntp.org'

# ---------------------------------------------------------------- CDP 通路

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
# vite strictPort 固定端口不漂移）。此前只拉 exe 不等 dev server：WebView2 先到一步，
# 就把「localhost 拒绝连接」错误页当成应用。所以先探 devUrl 端口，没起来就自己拉
# pnpm dev，等 HTTP 就绪再继续；自己拉的（devOwned）跑完连进程树一起收掉，
# 复用的（上一轮或别人起的）不动不收。与 tools/io-check.ps1 同款实现、同一条教训。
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
  $devLog = Join-Path $env:TEMP 'lotp-smoke-dev.log'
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
  # 本脚本没有 io-check 那样的 trap 兜底（Connect 在 try 块之外），超时自己收掉自己拉的
  # dev server 再 throw —— 绝不把没验证成功的孤儿进程留在机器上。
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

function Request-OwnedClose {
  $window = [Native.OwnedWindow]::FindMain($script:launched.Id)
  if ($window -eq [IntPtr]::Zero) { throw '找不到本轮进程的 LocalOTP 主窗' }
  if (-not [Native.OwnedWindow]::PostMessage($window, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)) { throw '未能向本轮主窗发出关闭请求' }
}

function Restart-DevExe([switch]$Graceful, [scriptblock]$BeforeOpen) {
  if (-not $script:launched) { throw '拒绝重启：当前不是本脚本启动的实例' }
  $oldPid = $script:launched.Id
  if (-not $script:launched.HasExited) {
    if ($Graceful) {
      Request-OwnedClose
      if (-not $script:launched.WaitForExit(30000)) {
        $state = Eval "JSON.stringify({visible:document.visibilityState,failed:document.getElementById('retry-account-draft')?.hidden===false,saved:document.getElementById('account-draft-status')?.textContent.includes('已保存在本机')})"
        throw "正常退出未完成；窗口与草稿状态 $state"
      }
    } else { Stop-Process -Id $oldPid -Force }
    Wait-Process -Id $oldPid -Timeout 10 -ErrorAction SilentlyContinue
  }
  if ($script:ws) { $script:ws.Dispose(); $script:ws = $null }
  $oldExited = $script:launched.HasExited
  $portClosed = $false
  for ($i = 0; $i -lt 20; $i++) {
    try { $null = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 1 }
    catch { $portClosed = $true; break }
    Start-Sleep -Milliseconds 250
  }
  Check '重启前旧 PID 已真实退出' $oldExited "pid=$oldPid"
  Check '重启前 CDP 端口已关闭' $portClosed "port=$Port"
  if (-not $oldExited -or -not $portClosed) { throw '真实重启前置条件失败，拒绝复用旧实例' }
  if ($BeforeOpen) { & $BeforeOpen }
  [void](Launch-DevExe)
  $newPid = $script:launched.Id
  Check '真实重启使用同一 exe/库目录但 PID 不同' ($newPid -ne $oldPid) "old=$oldPid new=$newPid"
  for ($i = 0; $i -lt 60; $i++) { Start-Sleep -Seconds 1; if (Try-Connect) { Bring-ToFront; return } }
  throw '真实重启 localotp 后连不上 CDP'
}

# dev 二进制按 devUrl(localhost:5173) 加载页面；vite 没跑时窗口停在 chrome-error 错误页，
# 后续一切 Eval（连 localStorage 都没有）都会抛莫名其妙的错。这里轮询重导航直到页面
# 真就绪。走到这里时 dev server 已由 Ensure-DevServer 确保在听（没起来早就 throw 了），
# 再失败就是页面级问题（WebView2 没连上 CDP / 导航没完成），报错文案指向真实根因。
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
  throw "页面 30s 内没在 http://localhost:5173/ 就绪（停在 '$url'）——dev server 端口已由 Ensure-DevServer 确保就绪，查 WebView2/CDP 通路或 vite 日志（$env:TEMP\lotp-smoke-dev.log）"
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
  if ($msg.result.exceptionDetails) { throw '页面求值抛错，未输出包含表单数据的表达式。' }
  return $msg.result.result.value
}

function Text { [string](Eval 'document.body.innerText') }

function Press-Enter {
  [void](Cdp 'Input.dispatchKeyEvent' @{type='keyDown'; key='Enter'; code='Enter'; windowsVirtualKeyCode=13; text=[string][char]13})
  [void](Cdp 'Input.dispatchKeyEvent' @{type='keyUp'; key='Enter'; code='Enter'; windowsVirtualKeyCode=13})
}

function Shot([string]$name) {
  $msg = Cdp 'Page.captureScreenshot' @{ format = 'png' }
  $p = Join-Path $root "smoke-$name.png"
  [IO.File]::WriteAllBytes($p, [Convert]::FromBase64String($msg.result.data))
  Write-Host "   截图 smoke-$name.png"
}

# ---------------------------------------------------------------- 交互小工具

function ClickText([string]$pattern) {
  $js = $pattern | ConvertTo-Json   # 必须 JSON 化，否则 new RegExp(建立保管库) 是语法错误
  [string](Eval "(()=>{const b=[...document.querySelectorAll('button')].find(x=>new RegExp($js).test(x.textContent.trim())); if(!b) return 'NOBUTTON'; b.click(); return b.textContent.trim()})()")
}

function ClickFab {
  [string](Eval "(()=>{const f=document.getElementById('btn-add'); if(f){f.click(); return 'btn-add'} const b=[...document.querySelectorAll('button')].find(x=>/^\s*[+＋]\s*$/.test(x.textContent.trim())); if(b){b.click(); return 'button'} return 'NOBUTTON'})()")
}

function TypeNth([string]$selector, [int]$i, [string]$value) {
  $j = $selector | ConvertTo-Json
  $ok = Eval "(()=>{const ns=[...document.querySelectorAll($j)]; const n=ns[$i]; if(!n) return 'NOFIELD'; n.value=''; n.focus(); return document.activeElement===n?'ok':'NOFOCUS'})()"
  if ($ok -eq 'ok') {
    [void](Cdp 'Input.insertText' @{ text = $value })
  }
  $got = [int](Eval "(()=>{const ns=[...document.querySelectorAll($j)]; return ns[$i]? ns[$i].value.length : -1})()")
  if ($got -ne $value.Length) {
    if ($ok -ne 'ok') { Write-Host ("   (第 $i 个焦点不在字段上：" + $ok + "，activeElement=" + (Eval 'document.activeElement.id') + ")") }
    # 兜底：insertText 没落进字段、或 focus 被谁抢了（NOFOCUS）时，直接赋值 + input 事件。
    # 本应用全是原生 input，等价于真实输入；表达式不打印，口令不回显的规矩不破。
    $v = $value | ConvertTo-Json
    [void](Eval "(()=>{const ns=[...document.querySelectorAll($j)]; const n=ns[$i]; if(!n) return 'NOFIELD'; n.value=$v; n.dispatchEvent(new Event('input',{bubbles:true})); return 1})()")
    $got = [int](Eval "(()=>{const ns=[...document.querySelectorAll($j)]; return ns[$i]? ns[$i].value.length : -1})()")
  }
  # 只报长度，不报内容：口令不回显是规矩，冒烟脚本也一样
  Write-Host "   [$selector][$i] 写入 $($value.Length) 字符 → 字段现有 $got"
  return ($got -eq $value.Length)
}

# 简单偏好在控件 change 时落盘。
function Set-ImmediateSetting([string]$Selector, $Value) {
  $selectorJson = $Selector | ConvertTo-Json -Compress
  $valueJson = ConvertTo-Json -InputObject $Value -Compress
  [void](Eval "(()=>{const input=document.querySelector($selectorJson); if(!input)return; if(input.type==='checkbox') input.checked=$valueJson; else input.value=$valueJson; input.dispatchEvent(new Event('change',{bubbles:true}));})()")
  if (-not (Wait-Dom "!document.querySelector('.settings-panel')?.disabled" 15)) { throw "设置提交超时：$Selector" }
}

function SetSettings([string]$autoLockValue, [bool]$blurLock, [bool]$sntpOn, [string]$servers) {
  Invoke-WindowFixtureButton '#btn-settings'
  [void](Eval "document.querySelectorAll('.dialog details').forEach(d=>d.open=true);1")
  if ($autoLockValue -ne '') { Set-ImmediateSetting '#settings-auto-lock' $autoLockValue }
  Set-ImmediateSetting '#settings-lock-on-blur' $blurLock
  Set-ImmediateSetting '#settings-auto-calibration' $sntpOn
  if ($servers) {
    [void](Eval "document.getElementById('settings-time-servers').value=$($servers | ConvertTo-Json -Compress);1")
    Invoke-WindowFixtureButton '#btn-save-time-servers'
    if (-not (Wait-Dom "!document.querySelector('.settings-panel')?.disabled" 15)) { throw '时间服务器保存超时' }
  }
  Invoke-WindowFixtureButton '.dialog .dialog-head button'
  return (Wait-Dom "!document.querySelector('.dialog')" 15)
}

function Check([string]$name, $ok, [string]$detail = '') {
  if ($ok) { Write-Output "  ok    $name" }
  else { $script:failures++; Write-Output "  FAIL  $name   $detail" }
}

# 后台窗口会冻结 setTimeout 与 CSS 动画（对话框淡出卡住、toast 永不消失、IPC await 拖死），
# 所以自动化期间必须把实例窗口按回前台。这是自动化与产品行为之争，不是产品缺陷。
Add-Type -Namespace Native -Name Foreground -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
'@

function Bring-ToFront {
  $proc = Get-Process localotp -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if ($proc) { [Native.Foreground]::SetForegroundWindow($proc.MainWindowHandle) | Out-Null }
}

# 后台窗口里 IPC 的响应可能被冻结，直到下一次真实 DOM 事件才被泵醒。
# Wait-Dom：每 500ms 派一个真实 pointerdown（同产品监听的活动事件）并检查条件。
function Wait-Dom([string]$condExpr, [int]$seconds = 90) {
  for ($i = 0; $i -lt ($seconds * 2); $i++) {
    [void](Eval "(()=>{document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true})); return 1})()")
    Start-Sleep -Milliseconds 500
    if ([bool](Eval $condExpr)) { return $true }
  }
  return $false
}

function Wait-View([string]$pattern, [int]$seconds = 40) {
  for ($i = 0; $i -lt $seconds; $i++) {
    $t = Text
    if ($t -match $pattern) { return $t }
    Start-Sleep -Seconds 1
  }
  return (Text)
}

# ---------------------------------------------------------------- 跑

Write-Output ''
Write-Output '═══ LocalOTP 端到端冒烟（真实窗口 + 真实落盘）═══'
# 重启段必须操作本脚本启动的 PID；已有实例或端口被占时拒绝复用，绝不杀别人的进程。
$existing = Get-Process localotp -ErrorAction SilentlyContinue
if ($existing) {
  Write-Output "✗ 已有 localotp 实例（pid $($existing.Id -join ',')），未跑；请关闭它或换独立用户会话/VM 后重跑。本脚本不会杀现有实例。"
  exit 2
}
$cdpBusy = $false
try { $null = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 2; $cdpBusy = $true } catch { }
if ($cdpBusy) {
  Write-Output "✗ CDP 端口 $Port 已被占用，未跑；请换 -Port 或隔离现有调试实例。"
  exit 2
}
$fixtureVault = New-WindowFixtureVault $VaultDir
$VaultDir = $fixtureVault.Path
$vaultFile = Join-Path $VaultDir 'vault.lotp'
$orphanFile = Join-Path $VaultDir 'vault.device'
$orphanBytes = [Text.Encoding]::ASCII.GetBytes('smoke: deliberately invalid DPAPI fixture')
[IO.File]::WriteAllBytes($orphanFile, $orphanBytes)
try {
  Connect
  # 必须在 try 内：dev 服务器没跑时这里会 throw，finally 才能收掉自己拉起的实例
  Wait-DevPage
  Assert-WindowFixtureVault $VaultDir
  Write-Output ("页面：" + (Eval 'location.href'))
  # ── 0. 复位：临时目录清空 + 刷新，让每一轮都从「首启」开始 ──
  [void](Eval "window.localStorage.clear(); 'ok'")
  [void](Cdp 'Page.navigate' @{ url = 'http://localhost:5173/' })
  Start-Sleep -Seconds 2

  # ── 1. 首启空库：零预置、添加与恢复入口 ──────────────
  Check '1.1 首屏以验证码列表为主' (Wait-Dom "document.getElementById('btn-add-empty')?.getClientRects().length > 0 && !document.getElementById('onboarding-intro')" 15) ''
  Check '1.2 没有任何预置条目' ([bool](Eval "document.querySelectorAll('article.entry').length === 0")) ''
  Check '1.2b 空库首屏只引导添加和恢复，校时在设置中可用' ([bool](Eval "document.getElementById('clock-alert').hidden && !!document.getElementById('btn-settings')")) ''
  Check '1.3 不显示 count/live/未设防/落盘小字' ([bool](Eval "!document.getElementById('entry-count') && !document.querySelector('.live') && !document.getElementById('unseated-banner') && !document.getElementById('foot-path') && !document.body.innerText.includes('未设防')")) ''
  Check '1.4 空态可添加首条或从备份恢复' ([bool](Eval "document.querySelector('#empty-state #btn-add-empty')?.getClientRects().length > 0 && document.querySelector('#empty-state #btn-restore-empty')?.getClientRects().length > 0")) ''
  Check '1.5 空态不显示完整备份中心或跨应用导入按钮' ([bool](Eval "!document.getElementById('btn-open-backup') && !document.getElementById('btn-empty-import')")) ''
  [void](Eval "document.getElementById('btn-settings').click(); 1")
  [void](Wait-Dom "!!document.getElementById('btn-settings-backup')" 10)
  [void](Eval "document.getElementById('btn-settings-backup').click(); 1")
  [void](Wait-Dom "document.getElementById('view-backup')?.hidden === false && document.activeElement?.id === 'backup-title'" 10)
  Check '1.6 备份中心可直接恢复且未建库' (([bool](Eval "document.querySelector('#btn-restore-snapshot')?.getClientRects().length > 0")) -and -not (Test-Path (Join-Path $VaultDir 'vault.lotp'))) ''
  [void](Eval "document.getElementById('btn-back-entries').click(); 1")
  [void](Wait-Dom "document.getElementById('view-main')?.hidden === false && document.activeElement?.id === 'main-title'" 10)
  Shot '01-empty'

  # 空库先确认再建；遇到不可解的旧设备凭据时给出提示，并在建库时保留隔离副本。
  $recovery = "AbC-0001`nXyZ-0002"
  Check '1.7 空态说明检测到不可用的旧设备密钥' ([bool](Eval "Boolean(document.querySelector('#orphan-device-note')?.getClientRects().length)")) ''
  [void](Eval "document.querySelector('#btn-add-empty').focus(); 1")
  Press-Enter
  [void](Wait-Dom "!!document.querySelector('.dialog textarea')" 10)
  Check '2.1 录入表单只留四个业务字段' ([bool](Eval "document.querySelectorAll('.dialog input[type=text]').length===2 && document.querySelectorAll('.dialog textarea').length===2")) ''
  [void](TypeNth '.dialog input[type=text]' 0 'RFC6238 演示')
  Start-Sleep -Milliseconds 800
  Check '2.2 空库录入不会自动落盘或加入列表' ((-not (Test-Path -LiteralPath $vaultFile)) -and [bool](Eval "!document.querySelector('article.entry') && document.querySelector('.dialog input[type=text]')?.value==='RFC6238 演示'")) ''
  [void](Eval "document.getElementById('account-optional').open=true;1")
  [void](TypeNth '.dialog input[type=text]' 1 'vector@example.com')
  [void](TypeNth '.dialog textarea' 0 $DemoSecret)
  [void](TypeNth '.dialog textarea' 1 $recovery)
  [void][IO.Directory]::CreateDirectory($vaultFile)
  try {
    [void](ClickText '保存账号')
    Check '2.3 写入失败保留录入，允许重试' (Wait-Dom "document.querySelector('.toast')?.textContent.includes('没能写入') && document.querySelector('.dialog input[type=text]')?.value==='RFC6238 演示' && !document.querySelector('article.entry')" 20) ''
  } finally { [IO.Directory]::Delete($vaultFile) }
  [void](ClickText '保存账号')
  $localCopy = Join-Path $VaultDir 'vault.recovery.lotp'
  Check '2.4 首次保存直接完成取码并创建本机备份' ((Wait-Dom "!document.querySelector('.dialog') && /^[0-9 ]{6,9}$/.test(document.querySelector('[data-code]')?.textContent ?? '')" 40) -and (Test-Path -LiteralPath $localCopy -PathType Leaf) -and (Get-FileHash -LiteralPath $localCopy).Hash -eq (Get-FileHash -LiteralPath $vaultFile).Hash) ''
  $isolatedKeys = @(Get-ChildItem -LiteralPath $VaultDir -Filter 'vault.device.orphan-*.lotp' -File)
  $orphanHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($orphanBytes))
  Check '2.4b 旧密钥原样隔离且创建当前设备密钥' (($isolatedKeys.Count -eq 1) -and (Test-Path -LiteralPath $orphanFile) -and (Get-FileHash -LiteralPath $isolatedKeys[0].FullName).Hash -eq $orphanHash) ''
  Restart-DevExe -Graceful
  Check '2.5 重启后直接取码' (Wait-Dom "document.getElementById('view-locked')?.hidden===true && /^[0-9 ]{6,9}$/.test(document.querySelector('[data-code]')?.textContent ?? '')" 40) ''
  $corruptBytes = [Text.Encoding]::ASCII.GetBytes('smoke: damaged primary fixture')
  Restart-DevExe -Graceful -BeforeOpen { [IO.File]::WriteAllBytes($vaultFile, $corruptBytes) }
  Check '2.5b 主库损坏进入本机备份恢复' (Wait-Dom "document.getElementById('btn-recover-local')?.getClientRects().length > 0" 25) ''
  Invoke-WindowFixtureButton '#btn-recover-local'
  Check '2.5c 检查后才可确认恢复' (Wait-Dom "document.getElementById('btn-recover-local')?.textContent==='确认恢复'" 25) ''
  Invoke-WindowFixtureButton '#btn-recover-local'
  Check '2.5c1 恢复后原账号可取码' (Wait-Dom "document.querySelector('article .issuer')?.textContent==='RFC6238 演示' && document.getElementById('view-locked').hidden" 25) ''
  $corruptHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($corruptBytes))
  $original = @(Get-ChildItem -LiteralPath $VaultDir -Filter '*.lotp' -File | Where-Object { (Get-FileHash -LiteralPath $_.FullName).Hash -eq $corruptHash })
  Check '2.5c2 恢复保留原主库字节' ($original.Count -eq 1) ''
  [void](ClickFab)
  [void](TypeNth '.dialog input[type=text]' 0 '待确认草稿')
  [void](TypeNth '.dialog input[type=text]' 1 'draft@example.com')
  [void](TypeNth '.dialog textarea' 0 $DemoSecret)
  Check '2.5d 已建库后仅保存草稿，账号列表保持一条' (Wait-Dom "document.getElementById('account-draft-status')?.textContent.includes('已保存在本机') && document.querySelectorAll('article.entry').length===1" 15) ''
  # 暂时独占测试库模拟文件不可写。关窗遇到写入失败应保留原表单和最新输入。
  $lockedFile = [IO.File]::Open($vaultFile, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
  try {
    [void](TypeNth '.dialog textarea' 1 $recovery)
    Request-OwnedClose
    Check '2.5e 磁盘不可写时退出请求保留完整草稿窗口' (Wait-Dom "document.querySelector('.toast')?.textContent.includes('窗口已保留') && !document.getElementById('retry-account-draft')?.hidden && document.querySelectorAll('.dialog textarea')[1]?.value.includes('XyZ-0002')" 15) ''
  } finally { $lockedFile.Dispose() }
  Restart-DevExe -Graceful
  Check '2.6 正常退出重开，已有账号可用且未确认草稿回到录入表单' (Wait-Dom "document.querySelector('.dialog input[type=text]')?.value==='待确认草稿' && document.querySelectorAll('.dialog textarea')[1]?.value.includes('XyZ-0002') && document.querySelectorAll('article.entry').length===1" 45) ''
  [void](ClickText '放弃草稿')
  [void](Wait-Dom "!document.querySelector('.dialog')" 15)
  [void](Eval "window.dispatchEvent(new Event('blur'));1")
  Check '2.7 未启用应用锁时失焦不会拦住下次取码' ([bool](Eval "document.getElementById('view-locked').hidden && !document.getElementById('view-main').hidden")) ''
  [void](ClickFab)
  [void](Wait-Dom "!!document.querySelector('.dialog input[type=text]')" 10)
  [void](TypeNth '.dialog input[type=text]' 0 '待放弃')
  [void](ClickText '放弃草稿')
  Check '2.7b 放弃未确认草稿后列表保持一条' (Wait-Dom "!document.querySelector('.dialog') && document.querySelectorAll('article.entry').length===1" 10) ''
  Restart-DevExe -Graceful
  Check '2.7c 再次启动没有恢复已放弃草稿' (Wait-Dom "!document.querySelector('.dialog') && document.querySelectorAll('article.entry').length===1" 45) ''
  # 后续旧库兼容、轮换与自动锁回归均走用户明确开启的应用锁。
  [void](Eval "document.getElementById('btn-settings').click();1")
  [void](Wait-Dom "!!document.getElementById('btn-enable-app-lock')" 10)
  [void](Eval "document.getElementById('btn-enable-app-lock').click();1")
  [void](Wait-Dom "!!document.getElementById('app-lock-form')" 10)
  [void](TypeNth '#app-lock-form input[type=password]' 0 'short')
  [void](TypeNth '#app-lock-form input[type=password]' 1 'short')
  [void](Eval "document.getElementById('app-lock-form').requestSubmit();1")
  Check '2.8 开启应用锁要求至少八位主口令' (Wait-Dom "document.querySelector('#app-lock-form .msg')?.textContent.includes('8')" 5) ''
  [void](TypeNth '#app-lock-form input[type=password]' 0 $Master)
  [void](TypeNth '#app-lock-form input[type=password]' 1 $Master)
  [void](Eval "document.getElementById('app-lock-form').requestSubmit();1")
  Check '2.9 启用锁后账号仍可用' (Wait-Dom "!document.querySelector('.dialog') && !document.getElementById('view-main').hidden && !!document.querySelector('article.entry')" 45) ''
  [void](SetSettings '0' $false $true $defaultServers)
  foreach ($tryAgain in $true, $false) {
    [void](ClickFab)
    [void](Wait-Dom "!!document.querySelector('.dialog input[type=text]')" 10)
    $lockedFile = [IO.File]::Open($vaultFile, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
    try {
      [void](TypeNth '.dialog input[type=text]' 0 '锁屏存稿流程')
      [void](Eval "window.dispatchEvent(new KeyboardEvent('keydown',{key:'l',ctrlKey:true,bubbles:true})); true")
      if (-not (Wait-Dom "!!document.querySelector('#draft-lock-pending button.primary:not([hidden])')" 15)) { throw '未打开写盘故障的存稿上锁窗口。' }
      Check '存稿失败时重试和立即丢弃两个出口都可用' ([bool](Eval "document.querySelectorAll('#draft-lock-pending button:not([hidden]):not([disabled])').length===2")) ''
      if (-not $tryAgain) { Invoke-WindowFixtureButton '#draft-lock-pending button:not(.primary)' }
    } finally { $lockedFile.Dispose() }
    if ($tryAgain) { Invoke-WindowFixtureButton '#draft-lock-pending button.primary' }
    Check '锁屏完成并同步擦除隐藏列表的验证码' (Wait-Dom "!document.querySelector('#draft-lock-pending') && document.getElementById('view-locked')?.hidden===false && [...document.querySelectorAll('#entries [data-code]')].every(n=>!/[0-9]/.test(n.textContent))" 30) ''
    [void](TypeNth '.gate input[type=password]' 0 $Master)
    [void](ClickText '^解锁$')
    [void](Wait-Dom "document.getElementById('view-locked')?.hidden===true && document.querySelectorAll('article.entry').length===1" 45)
    if ($tryAgain) {
      Check '重试上锁成功，解锁后恢复刚保存的未确认草稿' (Wait-Dom "document.querySelector('.dialog input[type=text]')?.value==='锁屏存稿流程'" 15) ''
      [void](ClickText '放弃草稿')
      [void](Wait-Dom "!document.querySelector('.dialog')" 15)
    } else {
      Check '立即丢弃后解锁不恢复未落盘草稿，已经确认的账号仍保留' ([bool](Eval "!document.querySelector('.dialog') && document.querySelectorAll('article.entry').length===1")) ''
    }
  }
  Check '2.10 库文件真的落在临时目录' (Test-Path (Join-Path $VaultDir 'vault.lotp')) ''
  Check '2.11 建库无唯一临时文件残留' (-not [bool](Get-ChildItem $VaultDir -Filter '*.init-*' -ErrorAction SilentlyContinue)) ''
  $bytes = [IO.File]::ReadAllBytes((Join-Path $VaultDir 'vault.lotp'))
  $raw = [Text.Encoding]::GetEncoding(28591).GetString($bytes)
  Check '2.12 密文不含合成种子/issuer/恢复码/主口令' (($raw -notmatch 'GEZDGNBVGY3TQOJQ') -and ($raw -notmatch 'RFC6238') -and ($raw -notmatch 'AbC-0001') -and ($raw -notmatch 'XyZ-0002') -and ($raw -notmatch [regex]::Escape($Master))) ''
  Shot '03-vaulted'

  # ── 4. 界面码 == 独立实现的码 ───────────────────────────
  $shown = [string](Eval "(()=>{const n=document.querySelector('[data-code]'); return n?n.textContent.replace(/\s/g,''):''})()")
  $node = (& node (Join-Path $root 'scripts\selftest.mjs') $DemoSecret 2>$null) -join "`n"
  # 对码表长这样：「  T−1  029434」「  T    295139      <- 当前这一格」「  T+1  135910」
  $steps = @([regex]::Matches($node, '^\s+T\S*\s+(\d{6})', 'Multiline') | ForEach-Object { $_.Groups[1].Value })
  Check '4.1 界面码命中独立实现的 T−1/T/T+1 之一' ($steps -contains $shown) ''
  $left = [string](Eval "(()=>{const n=document.querySelector('[data-left]'); return n?n.textContent:''})()")
  Check '4.2 倒计时在 1–30 之间' ($left -match '^(?:[1-9]|[12]\d|30)$') "left=$left"
  [void](Eval "(()=>{const s=document.getElementById('search'); s.value='no-such-entry'; s.dispatchEvent(new Event('input',{bubbles:true})); return 1})()")
  Check '4.2b 搜索无结果时列表同步为空且无计数小字' ([bool](Eval "document.querySelectorAll('article.entry').length === 0 && !document.getElementById('entry-count')")) ''
  [void](Eval "(()=>{const s=document.getElementById('search'); s.value=''; s.dispatchEvent(new Event('input',{bubbles:true})); return 1})()")
  Check '4.2c 清除搜索后条目恢复为 1，空库引导已收起' ([bool](Eval "document.querySelectorAll('article.entry').length === 1 && !document.getElementById('empty-state')")) ''
  $beforeCopy = (Get-FileHash -LiteralPath $vaultFile -Algorithm SHA256).Hash
  $localBackup = Join-Path $VaultDir 'vault.recovery.lotp'
  $beforeCopyBackup = (Get-FileHash -LiteralPath $localBackup -Algorithm SHA256).Hash
  # 合成剪贴板只比较一次写入与当前显示的码，不读取系统剪贴板，也不输出码值。
  [void](Eval @'
(() => {
  const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  const probe = window.__codeCopy = { count: 0, matches: false }
  probe.restore = () => { if (original) Object.defineProperty(navigator, 'clipboard', original); else delete navigator.clipboard }
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    async writeText(value) {
      probe.count++
      probe.matches = /^\d{6}$/.test(value) && value === document.querySelector('article [data-code]')?.textContent.replace(/\s/g, '')
    },
    async readText() { return '' }
  } })
  document.querySelector('article button.cell-code').focus()
  return true
})()
'@)
  try {
    [void](Wait-Dom "Number(document.querySelector('[data-left]').textContent)>8" 15)
    Press-Enter
    Check '4.3b2 在首页按 Enter 只复制一次且内容为当前验证码' (Wait-Dom 'window.__codeCopy.count === 1 && window.__codeCopy.matches' 5) ''
    Check '4.3b3 条目内显示已复制并向读屏报告' ([bool](Eval "document.querySelector('.copy-status')?.textContent==='已复制' && document.getElementById('copy-announcement').textContent.includes('RFC6238 演示')")) ''
    Check '4.3b4 复制反馈会自动消失' (Wait-Dom "!document.querySelector('.copy-status')?.textContent" 5) ''
    Check '4.3b5 读取验证码不重写主库或自动备份' ($beforeCopy -eq (Get-FileHash -LiteralPath $vaultFile -Algorithm SHA256).Hash -and $beforeCopyBackup -eq (Get-FileHash -LiteralPath $localBackup -Algorithm SHA256).Hash) ''
  } finally {
    [void](Eval "window.__codeCopy.restore(); delete window.__codeCopy; 1")
  }
  [void](Eval "document.querySelector('.more-btn').focus();1")
  Press-Enter
  Check '4.3c 菜单键盘首项为编辑，且仅有编辑和删除' ([bool](Eval "document.activeElement?.dataset.action==='entry-edit' && document.querySelectorAll('[role=menu]:not([hidden]) [role=menuitem]').length===2")) ''
  Press-Enter
  if (-not (Wait-Dom "document.querySelector('.dialog')?.getAttribute('aria-label')==='编辑账号' && document.querySelector('.pv')?.hidden" 15)) { throw '无法打开简洁的编辑框' }
  Check '4.3d1 复制含密钥链接的按钮默认折叠' ([bool](Eval "!document.querySelector('[data-action=entry-copy-link]')?.getClientRects().length")) ''
  [void](Eval "document.getElementById('account-optional').open=true;document.getElementById('account-config-link').open=true;1")
  [void](Eval "(()=>{const period=document.querySelectorAll('#account-code-parameters .adv-row input[type=number]')[1];period.stepUp();period.dispatchEvent(new Event('input',{bubbles:true}));return true})()")
  Check '4.3d 修改出码参数时显示预览' (Wait-Dom "!document.querySelector('.pv')?.hidden && !!document.querySelector('.pv-cap')?.textContent" 10) ''
  $before = [string](Eval "document.querySelector('.pv-cap').textContent")
  Check '4.3d0 编辑器验证码倒计时持续更新' (Wait-Dom "document.querySelector('.pv-cap')?.textContent !== '$before'" 5) ''
  [void](Eval "(()=>{const period=document.querySelectorAll('#account-code-parameters .adv-row input[type=number]')[1];period.stepDown();period.dispatchEvent(new Event('input',{bubbles:true}));return true})()")
  Check '4.3d2 显式确认复制时说明链接包含密钥和恢复码范围' ([bool](Eval "(()=>{const b=document.querySelector('[data-action=entry-copy-link]');return b?.getClientRects().length>0 && b.textContent==='确认复制' && document.getElementById(b.getAttribute('aria-describedby'))?.textContent.includes('恢复码')})()")) ''
  [void](Eval "[...document.querySelectorAll('#account-optional label.check-row')].find(n=>n.textContent==='置顶').querySelector('input').click();1")
  [void](ClickText '保存修改')
  Check '4.3d3 编辑时保存置顶' (Wait-Dom "!document.querySelector('.dialog') && !!document.querySelector('article .issuer .ic')" 15) ''
  [void](Eval "document.querySelector('[data-action=entry-edit]').click();1")
  [void](Wait-Dom "!!document.querySelector('#account-optional')" 10)
  # 编辑仍打开时锁定，且后端 lock Promise 保持 pending：前端必须同步完成清理。
  # 同一次 JS task 内点击锁定并立即读状态：此时后端 Promise 尚不可能落定。
  $detailLockClean = [bool](Eval @'
(()=>{const s=document.getElementById('search'); s.value='RFC6238'; s.dispatchEvent(new Event('input',{bubbles:true})); window.dispatchEvent(new KeyboardEvent('keydown',{key:'l',ctrlKey:true})); return document.getElementById('view-locked')?.hidden === false && !document.querySelector('.scrim') && document.getElementById('dialog-host')?.childElementCount === 0 && document.getElementById('stage').inert === false && document.getElementById('view-locked').inert === false})()
'@)
  Check '4.3e lock Promise 未落定时编辑框和焦点限制已同步清理' $detailLockClean ''
  [void](Wait-Dom "document.getElementById('view-locked')?.hidden === false" 10)
  [void](TypeNth '.gate input[type=password]' 0 $Master)
  Write-Output ("   点击：" + (ClickText '解锁'))
  [void](Wait-Dom "document.getElementById('stage')?.hidden === false" 90)
  Check '4.3f 解锁后搜索框与查询状态同步清空' ([bool](Eval "document.getElementById('search').value === '' && document.querySelectorAll('article.entry').length === 1")) ''
  # 锁定已同步清掉详情，后续顶栏设置不再被 inert 阻挡。

  # ── 5. 失焦自动上锁（回到默认严格设置再验，这是产品行为不是脚本行为） ──
  [void](SetSettings '60' $true $true $defaultServers)
  [void](Eval "window.dispatchEvent(new Event('blur')); 'ok'")
  $t = Wait-View '解锁' 20
  Check '5.1 失焦自动回到解锁屏' ($t -match '解锁') ''
  Check '5.2 锁屏看不到条目内容' ($t -notmatch 'RFC6238 演示') ''
  $lockedClean = [bool](Eval "!document.querySelector('.scrim') && document.getElementById('dialog-host')?.childElementCount === 0 && document.getElementById('stage').inert === false && document.getElementById('view-locked').inert === false")
  Check '5.2b 锁定同步清模态且锁定屏解除 inert' $lockedClean ''
  Start-Sleep -Milliseconds 100
  $lockFocus = [string](Eval "(()=>{const p=document.getElementById('lk-pw'); p.focus(); return document.activeElement===p?'ok':'NOFOCUS'})()")
  Check '5.2c 锁定屏口令框可聚焦' ($lockFocus -eq 'ok') $lockFocus
  Shot '04-locked'
  [void](TypeNth '.gate input[type=password]' 0 $Master)
  Write-Output ("   点击：" + (ClickText '解锁'))
  [void](Wait-Dom "document.body.innerText.includes('RFC6238 演示')" 90)
  $t = Text
  Check '5.3 正确主口令解锁并回到列表' ($t -match 'RFC6238 演示') ($t.Substring(0, [Math]::Min(140, $t.Length)))
  Check '5.4 条目还在（说明真的落盘了）' ([bool](Eval "document.querySelectorAll('article.entry').length === 1")) ''
  [void](Eval "window.dispatchEvent(new Event('blur')); 'ok'")
  Start-Sleep -Seconds 2
  [void](TypeNth '.gate input[type=password]' 0 '显然不对的口令')
  Write-Output ("   点击：" + (ClickText '解锁'))
  $wrongRejected = Wait-Dom "document.getElementById('view-locked')?.hidden===false && document.getElementById('lk-btn')?.disabled===false && /不对|错误|失败/.test(document.getElementById('lk-err')?.textContent ?? '')" 90
  $t = Text
  Check '5.5 错口令被拒绝并给出提示' $wrongRejected ''
  Check '5.6 错口令后仍然进不去' ($t -notmatch 'RFC6238 演示') ''
  Shot '05-badkey'
  [void](TypeNth '.gate input[type=password]' 0 $Master)
  Write-Output ("   点击：" + (ClickText '解锁'))
  [void](Wait-Dom "document.body.innerText.includes('RFC6238 演示')" 90)
  Check '5.7 错过一次之后，正确口令仍然进得去' ((Text) -match 'RFC6238 演示') ''
  [void](SetSettings '0' $false $true $defaultServers)  # 后面几段不再被自动锁打扰

  # ── 5b. 编辑中的恢复码数量与高级参数；真实停止/重启进程后仍在 ──
  Invoke-WindowFixtureButton '#btn-settings'
  [void](Wait-Dom "document.querySelector('#settings-advanced > summary')?.getClientRects().length > 0" 10)
  Invoke-WindowFixtureButton '#settings-advanced > summary'
  Check '5b.0 遮码可从设置的更多选项手动操作' ([bool](Eval "document.querySelector('#btn-mask svg')?.getClientRects().length > 0 && document.getElementById('btn-mask-label')?.textContent")) ''
  if (-not [bool](Eval "document.getElementById('btn-mask')?.getAttribute('aria-pressed')==='true'")) {
    Invoke-WindowFixtureButton '#btn-mask'
  }
  Invoke-WindowFixtureButton '.dialog .dialog-head button[aria-label="关闭"]'
  [void](Wait-Dom "!document.querySelector('.dialog')" 10)
  Invoke-WindowFixtureButton 'article.entry .more-btn'
  Invoke-WindowFixtureButton '.entry-menu:not([hidden]) [data-action=entry-edit]'
  [void](Wait-Dom "document.querySelector('.dialog')?.getAttribute('aria-label') === '编辑账号'" 10)
  Check '5b.0b 编辑默认不显示验证码预览' ([bool](Eval "document.querySelector('.dialog .pv')?.hidden===true")) ''
  $paramsFolded = [bool](Eval "document.getElementById('account-optional')?.open===false && document.getElementById('account-code-parameters')?.getClientRects().length===0")
  Invoke-WindowFixtureButton '#account-optional > summary'
  Check '5b.1 展开后显示恢复码数量并收起内容' (((Text) -match '已保存 2 行') -and ((Text) -notmatch 'AbC-0001')) ''
  Check '5b.2 高级参数默认折叠在更多选项' ($paramsFolded -and [bool](Eval "document.getElementById('account-code-parameters')?.getClientRects().length>0")) ''
  [void](ClickText '^查看恢复码$')
  Check '5b.2b 主动查看只展开只读恢复码，焦点在框内' ([bool](Eval "document.querySelectorAll('.dialog textarea').length===1 && document.activeElement.matches('[data-protected-field=recovery] textarea[readonly]') && document.activeElement.value.includes('AbC-0001')")) ''
  [void](Eval "(()=>{const period=document.querySelectorAll('#account-code-parameters .adv-row input[type=number]')[1];period.stepUp();period.dispatchEvent(new Event('input',{bubbles:true}));return true})()")
  Check '5b.2c 遮住验证码后，编辑页的实时预览也只显示遮码' ([bool](Wait-Dom "document.querySelector('#pv-code')?.textContent==='••• •••' && !document.querySelector('.pv').hidden" 10)) ''
  Check '5b.2d 上锁同步移除主动展开的恢复码和预览' ([bool](Eval "(()=>{window.dispatchEvent(new KeyboardEvent('keydown',{key:'l',ctrlKey:true})); return !document.querySelector('.dialog') && !document.querySelector('#pv-code') && !document.getElementById('view-locked').hidden})()")) ''
  [void](TypeNth '.gate input[type=password]' 0 $Master)
  [void](ClickText '^解锁$')
  [void](Wait-Dom "document.body.innerText.includes('RFC6238 演示')" 90)
  $vaultFile = Join-Path $VaultDir 'vault.lotp'
  $hashBeforeRestart = (Get-FileHash -LiteralPath $vaultFile -Algorithm SHA256).Hash
  Restart-DevExe
  Wait-DevPage
  [void](Wait-Dom "document.getElementById('view-locked')?.hidden === false" 20)
  Check '5b.3 真实进程重启后回到锁定屏而非内存演示' ([bool](Eval "document.getElementById('view-locked')?.hidden === false")) ''
  [void](TypeNth '.gate input[type=password]' 0 'synthetic-wrong-master')
  [void](ClickText '^解锁$')
  [void](Wait-Dom "!!document.getElementById('lk-err')?.textContent.length" 30)
  Check '5b.3b 重启后错误口令被拒绝且仍看不到条目' (((Text) -match '不对|错误|失败') -and ((Text) -notmatch 'RFC6238 演示')) ''
  [void](TypeNth '.gate input[type=password]' 0 $Master)
  [void](ClickText '^解锁$')
  [void](Wait-Dom "document.body.innerText.includes('RFC6238 演示')" 90)
  Invoke-WindowFixtureButton 'article.entry .more-btn'
  Invoke-WindowFixtureButton '.entry-menu:not([hidden]) [data-action=entry-edit]'
  [void](Wait-Dom "document.querySelector('.dialog')?.getAttribute('aria-label') === '编辑账号'" 10)
  Check '5b.3c 普通编辑默认不挂载密钥和恢复码输入框' ([bool](Eval "!document.querySelector('.dialog textarea') && !document.querySelector('.dialog').textContent.includes('AbC-0001')")) ''
  Invoke-WindowFixtureButton '#account-optional > summary'
  [void](ClickText '^查看密钥$')
  Check '5b.3d 主动查看密钥只展开只读密钥' ([bool](Eval "document.querySelector('[data-protected-field=secret] textarea[readonly]')?.value.length===32 && !document.querySelector('[data-protected-field=recovery] textarea')")) ''
  [void](ClickText '^替换密钥$')
  Check '5b.3e 替换密钥从空框开始，原值退出页面' ([bool](Eval "document.querySelector('[data-protected-field=secret] textarea:not([readonly])')?.value==='' && !document.querySelector('.dialog textarea[readonly]')")) ''
  [void](ClickText '^取消替换$')
  [void](ClickText '^查看恢复码$')
  $recovery2Probe = [string](Eval "(()=>{const a=document.querySelector('[data-protected-field=recovery] textarea[readonly]').value.split(/\r?\n/); return JSON.stringify({n:a.length,e0:a[0]==='AbC-0001',e1:a[1]==='XyZ-0002'})})()")
  Check '5b.4 重启解锁后恢复码数组逐项相等' ($recovery2Probe -match '"n":2.*"e0":true.*"e1":true') $recovery2Probe
  [void](Eval "document.querySelector('.dialog .dialog-head button').click(); 1")
  [void](Wait-Dom "!document.querySelector('.dialog')" 10)
  Check '5b.4b 重启与解锁未改写库文件（SHA-256 不变）' ((Get-FileHash -LiteralPath $vaultFile -Algorithm SHA256).Hash -eq $hashBeforeRestart) ''
  Shot '05b-restarted'

  Invoke-WindowFixtureButton 'article.entry .more-btn'
  Invoke-WindowFixtureButton '.entry-menu:not([hidden]) [data-action=entry-edit]'
  [void](Wait-Dom "document.querySelector('.dialog')?.getAttribute('aria-label') === '编辑账号'" 10)
  [void](TypeNth '#account-identifier' 0 'vector+persist@example.com')
  Invoke-WindowFixtureButton '#account-optional > summary'
  [void](ClickText '^替换恢复码$')
  Check '5b.4b2 替换恢复码从空框开始' ([bool](Eval "document.querySelector('[data-protected-field=recovery] textarea:not([readonly])')?.value===''")) ''
  [void](TypeNth '[data-protected-field=recovery] textarea' 0 "AbC-0001`nXyZ-0002`nNew-0003")
  [void](ClickText '保存修改')
  [void](Wait-Dom "!document.querySelector('.dialog')" 15)
  $hashAfterEdit = (Get-FileHash -LiteralPath $vaultFile -Algorithm SHA256).Hash
  Check '5b.4c 第二次重启前编辑已改变密文且条目数仍为 1' (($hashAfterEdit -ne $hashBeforeRestart) -and ([bool](Eval "document.querySelectorAll('article.entry').length === 1"))) ''
  Restart-DevExe
  Wait-DevPage
  [void](Wait-Dom "document.getElementById('view-locked')?.hidden === false" 20)
  [void](TypeNth '.gate input[type=password]' 0 $Master)
  [void](ClickText '^解锁$')
  [void](Wait-Dom "document.body.innerText.includes('RFC6238 演示')" 90)
  Invoke-WindowFixtureButton 'article.entry .more-btn'
  Invoke-WindowFixtureButton '.entry-menu:not([hidden]) [data-action=entry-edit]'
  [void](Wait-Dom "document.querySelector('.dialog')?.getAttribute('aria-label') === '编辑账号'" 10)
  Invoke-WindowFixtureButton '#account-optional > summary'
  [void](ClickText '^查看恢复码$')
  $persistProbe = [string](Eval "(()=>{const account=document.getElementById('account-identifier'); const a=document.querySelector('[data-protected-field=recovery] textarea[readonly]').value.split(/\r?\n/); return JSON.stringify({account:account?.value==='vector+persist@example.com',n:a.length,e0:a[0]==='AbC-0001',e1:a[1]==='XyZ-0002',e2:a[2]==='New-0003'})})()")
  Check '5b.5 第二次真实重启后非敏感字段与恢复码数组仍在' ($persistProbe -match '"account":true.*"n":3.*"e0":true.*"e1":true.*"e2":true') $persistProbe
  [void](ClickText '^收起恢复码$')
  $recoveryFolded = ((Text) -match '已保存 3 行') -and ((Text) -notmatch 'New-0003') -and [bool](Eval "!document.querySelector('[data-protected-field=recovery] textarea')")
  Invoke-WindowFixtureButton '.dialog .dialog-head button[aria-label="关闭"]'
  [void](Wait-Dom "!document.querySelector('.dialog')" 10)
  Check '5b.6 第二次重启未改写库文件（SHA-256 不变）' ((Get-FileHash -LiteralPath $vaultFile -Algorithm SHA256).Hash -eq $hashAfterEdit) ''
  Check '5b.7 重启后收起恢复码，编辑仍显示三行的数量' $recoveryFolded ''
  Shot '05b-restarted-edited'

  # ── 6. 设置内对表与陈旧时基微调；主界面只留可点击异常提示 ──
  [void](SetSettings '' $false $true 'localotp.invalid.test')
  Check '6.1 可保存自动对表和自定义时间服务器' ([bool](Eval "window.__TAURI_INTERNALS__.invoke('vault_read').then(raw=>{const s=JSON.parse(raw).settings;return s.sntpEnabled && s.sntpServers[0]==='localotp.invalid.test'})")) ''
  [void](Eval "document.getElementById('btn-settings').click(); 1")
  [void](Wait-Dom "document.getElementById('settings-clock-status')?.textContent.length>0" 10)
  Invoke-WindowFixtureButton '#settings-clock > summary'
  if (-not (Wait-Dom "document.querySelector('#btn-calibrate:not(:disabled)')?.getClientRects().length>0" 15)) { throw '立即对表按钮没有就绪' }
  Invoke-WindowFixtureButton '#btn-calibrate'
  $settled = $false
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 1
    if ([bool](Eval "document.getElementById('settings-clock-notice')?.textContent.includes('对表失败') && !document.getElementById('btn-calibrate')?.disabled")) { $settled = $true; break }
  }
  Check '6.2 设置内实际操作重新对表并明说失败' $settled ''
  [void](Eval "document.querySelector('.dialog .dialog-head button').click(); 1")
  [void](Wait-Dom "!document.querySelector('.dialog')" 10)
  Check '6.3 对表失败后仍可取码' (Wait-Dom "(/^[0-9 ]{6,9}$/).test(document.querySelector('[data-code]')?.textContent ?? '') || document.querySelector('[data-code]')?.classList.contains('masked')" 10) ''

  # 写合成陈旧时基，再真实重启，让 ±1s 按钮按生产条件出现。
  $stale = @{ version = 1; offsetMs = 5000; driftPpm = 0; measuredAt = [DateTimeOffset]::UtcNow.AddHours(-48).ToUnixTimeMilliseconds(); source = 'sntp'; confidenceMs = 500; calibratedTrueMs = [DateTimeOffset]::UtcNow.AddHours(-48).ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress
  Restart-DevExe
  Wait-DevPage
  [void](Wait-Dom "document.getElementById('view-locked')?.hidden === false" 20)
  [void](Eval "(async()=>{await window.__TAURI_INTERNALS__.invoke('clock_save', {raw: $($stale | ConvertTo-Json)}); return 1})()")
  Restart-DevExe
  Wait-DevPage
  [void](Wait-Dom "document.getElementById('view-locked')?.hidden === false" 20)
  [void](TypeNth '.gate input[type=password]' 0 $Master)
  [void](ClickText '^解锁$')
  [void](Wait-Dom "document.body.innerText.includes('RFC6238 演示')" 90)
  $staleAlert = [string](Eval "(()=>{const a=document.getElementById('clock-alert'); return JSON.stringify({hidden:a?.hidden,text:a?.textContent})})()")
  Check '6.5 陈旧时基在主界面显示短异常提示' ([bool](Eval "!document.getElementById('clock-alert').hidden && /校准|校时失败|对表失败/.test(document.getElementById('clock-alert-text').textContent)")) $staleAlert
  [void](Eval "document.getElementById('clock-alert').click(); 1")
  Check '6.5b 主界面提示可直接打开时间设置，显示正在沿用上次校准' (Wait-Dom "document.querySelector('#settings-clock[open] #settings-clock-status')?.textContent==='沿用上次校准' && document.getElementById('btn-calibrate')?.getClientRects().length>0" 10) ''
  Invoke-WindowFixtureButton '#settings-clock-advanced > summary'
  [void](Wait-Dom "document.querySelector('#settings-clock-nudge:not([hidden]) button')?.getClientRects().length>0" 15)
  $nudgeButtons = [string](Eval "JSON.stringify([...document.querySelectorAll('#settings-clock-nudge button')].map(b=>b.textContent.trim()))")
  Write-Output "   校时操作按钮：$nudgeButtons"
  [void](ClickText '\+1s')
  Start-Sleep -Milliseconds 500
  $clockRaw = [IO.File]::ReadAllText((Join-Path $VaultDir 'clock.json')) | ConvertFrom-Json
  Check '6.6 设置内 +1s 实际更新时基状态' ($clockRaw.offsetMs -eq 6000 -and $clockRaw.source -eq 'manual') "offset=$($clockRaw.offsetMs)"
  Check '6.6b 微调后显示手动偏移' (Wait-Dom "document.getElementById('settings-clock-status')?.textContent==='手动偏移'" 5) ''
  [void](ClickText '−1s')
  Start-Sleep -Milliseconds 500
  $clockRaw = [IO.File]::ReadAllText((Join-Path $VaultDir 'clock.json')) | ConvertFrom-Json
  Check '6.7 设置内 −1s 实际更新时基状态' ($clockRaw.offsetMs -eq 5000) "offset=$($clockRaw.offsetMs)"
  [void](Eval "document.querySelector('.dialog .dialog-head button').click(); 1")
  [void](Wait-Dom "!document.querySelector('.dialog')" 10)
  Shot '06-degraded'

  # ── 7. 落盘的东西 ───────────────────────────────────────
  $f = Join-Path $VaultDir 'vault.lotp'
  if (Test-Path $f) {
    $bytes = [IO.File]::ReadAllBytes($f)
    Check '7.1 文件头是 LOTP1 魔数' ([Text.Encoding]::ASCII.GetString($bytes[0..4]) -eq 'LOTP1') ''
    $raw = [Text.Encoding]::GetEncoding(28591).GetString($bytes)   # latin1 逐字节映射，搜明文才不漏
    Check '7.2 文件里搜不到演示种子明文' ($raw -notmatch 'GEZDGNBVGY3TQOJQ') ''
    Check '7.3 文件里搜不到明文 issuer' ($raw -notmatch 'RFC6238') ''
    Check '7.4 文件里搜不到主口令' ($raw -notmatch ([regex]::Escape($Master))) ''
    Check '7.4b 文件里搜不到恢复码' (($raw -notmatch 'AbC-0001') -and ($raw -notmatch 'New-0003')) ''
    $cj = Join-Path $VaultDir 'clock.json'
    if (Test-Path $cj) {
      $txt = Get-Content $cj -Raw
      Check '7.5 clock.json 里没有密钥/恢复码类字段' (($txt -notmatch '(?i)secret|base32|recovery|AbC-0001|New-0003')) ''
      Write-Output "   clock.json = $($txt -replace '\s+', ' ')"
    } else { Write-Output '   （没有 clock.json：本轮没校时成功？）' }
    Check '7.6 改过设置后留下 .bak 且没有 .tmp 残留' ((Test-Path "$f.bak") -and -not (Test-Path "$f.tmp")) "bak=$(Test-Path "$f.bak") tmp=$(Test-Path "$f.tmp")"
    Write-Output "   vault.lotp = $($bytes.Length) 字节 @ $f"
  } else {
    Check '7.0 临时目录里有 vault.lotp' $false "缺 $f（自动化碰到真库目录以外的路径了吗）"
  }

  # ── 8. 恢复码缺口提醒（v1.1 第 4 项）：非阻塞、可关闭、同一目标不重复轰炸 ──
  # 提示行用 <p>+<button class=linklike>，不新增任何 input —— 2 段按 .dialog input
  # 索引取字段的契约（0=issuer、1=account）不受影响。
  Write-Output ("   点击：" + (ClickFab))
  $t = Wait-View '保存账号' 12
  [void](Eval "document.getElementById('account-optional').open=true;1")
  [void](TypeNth '.dialog input' 0 'GitHub')
  [void](TypeNth '.dialog input' 1 'recovery@example.com')
  [void](TypeNth '.dialog textarea' 0 $DemoSecret)
  Start-Sleep -Milliseconds 900
  $dlg = [string](Eval "(()=>{const d=document.querySelector('.dialog'); return d? d.innerText : ''})()")
  Check '8.1 issuer=GitHub 的添加表单出现恢复码提示行' ($dlg -match '\u6062\u590d\u7801') ($dlg.Substring(0, [Math]::Min(120, $dlg.Length)))
  $submitState = [string](Eval "(()=>{const b=[...document.querySelectorAll('.dialog button')].find(x=>/保存账号/.test(x.textContent)); return b? String(b.disabled) : 'NOBUTTON'})()")
  Check '8.2 「保存账号」未被禁用（提醒不挡主路径）' ($submitState -eq 'False') "disabled=$submitState"
  Write-Output ("   点击：" + (ClickText '知道了，不再提醒'))
  Start-Sleep -Milliseconds 300
  $dlg = [string](Eval "(()=>{const d=document.querySelector('.dialog'); return d? d.innerText : ''})()")
  Check '8.3 点「知道了，不再提醒」后提示行消失' (($dlg -match '保存账号') -and ($dlg -notmatch '通常随 2FA 发放恢复码')) ''
  Write-Output ("   点击：" + (ClickText '保存账号'))
  [void](Wait-Dom "document.querySelectorAll('article.entry').length === 2 && [...document.querySelectorAll('article.entry')].some(x=>x.textContent.includes('GitHub'))" 12)
  $t = Text
  Check '8.4 GitHub 条目入库（共 2 条）' (($t -match 'GitHub') -and ([bool](Eval "document.querySelectorAll('article.entry').length === 2"))) ''
  # 更多菜单 → 编辑：触发器的 aria 状态与菜单项键盘路径均可达。
  [void](Eval "(()=>{const a=[...document.querySelectorAll('article.entry')].find(x=>x.textContent.includes('GitHub')); const b=a&&a.querySelector('.more-btn'); if(!b) return 'NOBTN'; b.focus(); b.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true})); return b.getAttribute('aria-expanded')})()")
  Check '8.4b 更多菜单键盘打开并标记 expanded' ([bool](Eval "document.querySelector('[aria-haspopup=menu][aria-expanded=true]') !== null")) ''
  $editBtn = [string](Eval "(()=>{const b=document.querySelector('[role=menu]:not([hidden]) [data-action=entry-edit]'); if(b){b.click(); return 'ok'} return 'NOBTN'})()")
  [void](Wait-View '编辑账号' 12)
  [void](Eval "document.getElementById('account-optional').open=true;1")
  $dlg = [string](Eval "(()=>{const d=document.querySelector('.dialog'); return d? d.innerText : ''})()")
  Check '8.5 重开编辑表单存在' (($editBtn -eq 'ok') -and ($dlg -match '编辑账号')) "btn=$editBtn"
  Check '8.5b 无恢复码时确认复制没有排除提示' ([bool](Eval "!document.querySelector('#account-config-link [data-action=entry-copy-link]').hasAttribute('aria-describedby')")) ''
  Check '8.6 已 ack 的条目不再显示缺口提醒（仍可填写恢复码）' (($dlg -match '填写恢复码') -and ($dlg -notmatch '通常随 2FA 发放恢复码')) ''
  Write-Output ("   点击：" + (ClickText '取消'))
  Start-Sleep -Milliseconds 400
  Check '8.7 对话框收起回到列表' ([bool](Eval "document.querySelectorAll('article.entry').length === 2")) ''
  $menuKeys = [string](Eval @'
(()=>{const t=document.querySelector('.more-btn'); t.focus(); const send=k=>t.dispatchEvent(new KeyboardEvent('keydown',{key:k,bubbles:true})); send('ArrowDown'); const menu=t.parentElement.querySelector('[role=menu]'); const items=[...menu.querySelectorAll('[role=menuitem]')]; const first=items[0]===document.activeElement; menu.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true})); const down=items[1]===document.activeElement; menu.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true})); const up=items[0]===document.activeElement; menu.dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true})); const end=items[items.length-1]===document.activeElement; menu.dispatchEvent(new KeyboardEvent('keydown',{key:'Home',bubbles:true})); const home=items[0]===document.activeElement; menu.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); return JSON.stringify({first,down,up,end,home,closed:menu.hidden,restored:document.activeElement===t})})()
'@)
  $mk = $menuKeys | ConvertFrom-Json
  Check '8.8 更多菜单方向键、Home、End、Esc 与焦点归还完整' ($mk.first -and $mk.down -and $mk.up -and $mk.end -and $mk.home -and $mk.closed -and $mk.restored) $menuKeys
  $tabMenu = [bool](Eval "(()=>{const t=document.querySelector('.more-btn'); t.focus(); t.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true})); const m=t.parentElement.querySelector('[role=menu]'); m.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true})); return m.hidden && !m.contains(document.activeElement)})()")
  Check '8.8b 更多菜单 Tab 后关闭且焦点离开隐藏菜单' $tabMenu ''
  $shiftTabMenu = [bool](Eval "(()=>{const t=document.querySelector('.more-btn'); t.focus(); t.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true})); const m=t.parentElement.querySelector('[role=menu]'); m.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',shiftKey:true,bubbles:true,cancelable:true})); const closed=m.hidden && document.activeElement===t; t.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); return closed && m.hidden})()")
  Check '8.8b2 Shift+Tab 收起菜单，触发器 Esc 保持关闭' $shiftTabMenu ''
  $menuDismiss = [bool](Eval "(()=>{const ts=[...document.querySelectorAll('.more-btn')]; if(ts.length<2) return false; ts[0].click(); const first=ts[0].parentElement.querySelector('[role=menu]'); ts[1].click(); const second=ts[1].parentElement.querySelector('[role=menu]'); const onlyOne=first.hidden && !second.hidden && document.querySelectorAll('.entry-menu:not([hidden])').length===1; document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true})); return onlyOne && second.hidden})()")
  Check '8.8c 更多菜单单一展开，外部 pointerdown 关闭' $menuDismiss ''
  Shot '07-recovery-hint'
  [void](Eval "document.getElementById('btn-settings').click();1")
  [void](Wait-Dom "!!document.getElementById('btn-disable-app-lock')" 10)
  [void](Eval "document.getElementById('btn-disable-app-lock').click();1")
  [void](Wait-Dom "!!document.getElementById('app-lock-form')" 10)
  [void](TypeNth '#app-lock-form input[type=password]' 0 'incorrect-for-test')
  [void](Eval "document.getElementById('app-lock-form').requestSubmit();1")
  Check '9.1 关闭应用锁必须提供原口令' (Wait-Dom "!!document.querySelector('#app-lock-form .msg.err')?.textContent" 15) ''
  [void](TypeNth '#app-lock-form input[type=password]' 0 $Master)
  [void](Eval "document.getElementById('app-lock-form').requestSubmit();1")
  Check '9.2 关闭应用锁后保留全部账号' (Wait-Dom "!document.querySelector('.dialog') && document.querySelectorAll('article.entry').length===2" 35) ''
  Restart-DevExe -Graceful
  Check '9.3 重开能直接取码，两个账号均已保留' (Wait-Dom "!document.getElementById('view-main').hidden && document.querySelectorAll('article.entry').length===2" 45) ''

  [void](ClickFab)
  [void](TypeNth '.dialog textarea' 0 $DemoSecret)
  [void](ClickText '保存账号')
  Check '10.1 裸密钥名称留空可直接保存' (Wait-Dom "[...document.querySelectorAll('.issuer')].some(n=>n.textContent==='未命名账号') && !document.querySelector('.dialog')" 20) ''
  [void](Eval "(()=>{const a=[...document.querySelectorAll('article.entry')].find(n=>n.querySelector('.issuer').textContent==='未命名账号');a.querySelector('.more-btn').click();a.querySelector('[data-action=entry-edit]').click();return 1})()")
  [void](TypeNth '.dialog input[type=text]' 0 '稍后补名')
  [void](ClickText '保存修改')
  Check '10.2 可从三点菜单补名称' (Wait-Dom "[...document.querySelectorAll('.issuer')].some(n=>n.textContent==='稍后补名') && !document.querySelector('.dialog')" 20) ''
  [void](ClickFab)
  [void](TypeNth '.dialog textarea' 0 "otpauth://totp/LinkDemo:public?secret=$DemoSecret&issuer=LinkDemo&algorithm=SHA256&digits=8&period=45")
  Check '10.3 链接自动带出名称' (Wait-Dom "document.querySelector('.dialog input[type=text]')?.value==='LinkDemo'" 10) ''
  [void](ClickText '保存账号')
  [void](Wait-Dom "!document.querySelector('.dialog') && document.querySelectorAll('article.entry').length===4" 20)
  Check '10.4 保存时采用链接参数' ([bool](Eval "window.__TAURI_INTERNALS__.invoke('vault_read').then(raw=>{const e=JSON.parse(raw).entries.find(x=>x.issuer==='LinkDemo');return e?.accountName==='public' && e.algo==='SHA256' && e.digits===8 && e.period===45})")) ''
} finally {
  if ($script:ws) { $script:ws.Dispose() }
  if ($script:launched -and -not $Keep) {
    if (-not $script:launched.HasExited) {
      Stop-Process -Id $script:launched.Id -Force -ErrorAction SilentlyContinue
      Wait-Process -Id $script:launched.Id -Timeout 10 -ErrorAction SilentlyContinue
    }
    Write-Output '（已收掉自己拉起的实例）'
  }
  # 只收自己拉的 dev server（devOwned）；复用别人的不碰 —— 下一轮脚本还要用
  if ($script:devOwned -and $script:devProc -and -not $script:devProc.HasExited) {
    & taskkill /T /F /PID $script:devProc.Id 2>&1 | Out-Null
    Write-Output '（已收掉自己拉起的 dev server）'
  }
  if (-not $Keep) { Remove-WindowFixtureVault $fixtureVault }
}

Write-Output ''
if ($script:failures -eq 0) { Write-Output '═══ 冒烟全部通过 ═══' } else { Write-Output "═══ 冒烟失败 $($script:failures) 项 ═══" }
exit $script:failures
