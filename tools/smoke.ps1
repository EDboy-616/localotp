<#
  P4+P5 端到端冒烟：驱动真实 WebView2 窗口，把「只有打开界面才能验」的路径变成断言。

  它会：dev server（tauri.conf.json 的 build.devUrl）不在听就自己拉起 pnpm dev，已在听
  就复用（别人的 dev server 不动不收）；没有调试端口时自己拉起
  src-tauri\target\debug\localotp.exe（带 LOCALOTP_VAULT_DIR=<临时目录>，只有 debug 构建
  认这个变量，正式构建没有这条通路），跑完自己收掉；已有 dev 实例在跑就复用它。开头会
  把临时目录清空并刷新页面，所以可以反复跑。**只会动临时目录，绝不碰 %APPDATA% 里的真库。**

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
  Remove-Item "$VaultDir\*" -Recurse -Force -ErrorAction SilentlyContinue
  $env:LOCALOTP_VAULT_DIR = $VaultDir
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
  if ($msg.result.exceptionDetails) { throw "页面求值抛错：$($msg.result.exceptionDetails.text) — $expr" }
  return $msg.result.result.value
}

function Text { [string](Eval 'document.body.innerText') }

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

# 直接改设置表单里的控件（保存按钮点下去才落盘），用来在自动化期间暂时关掉「失焦上锁」
function SetSettings([string]$autoLockValue, [bool]$blurLock, [bool]$sntpOn, [string]$servers) {
  [void](Eval "(()=>{const b=[...document.querySelectorAll('header button')].find(x=>(x.title||'').includes('设置')); b&&b.click()})()")
  Start-Sleep -Milliseconds 500
  $js = @"
(()=>{
  const o=document.querySelector('.scrim'); if(!o) return 'NOOVERLAY';
  const sels=[...o.querySelectorAll('select')];
  const cbs=[...o.querySelectorAll('input[type=checkbox]')];
  const txt=o.querySelector('input[type=text]');
  if('$autoLockValue' !== '' && sels[0]) sels[0].value='$autoLockValue';
  if(cbs[0]) cbs[0].checked=$($blurLock.ToString().ToLower());
  if(cbs[1]) cbs[1].checked=$($sntpOn.ToString().ToLower());
  if(txt){ txt.value=''; }
  return JSON.stringify({sel:sels.length, cb:cbs.length, hasTxt:!!txt, auto:sels[0]?.value});
})()
"@
  $state = [string](Eval $js)
  if ($servers) {
    # 服务器名要用真插入走一遍，免得又被 React 式的受控组件想当然（这里是原生 input，直接赋值即可）
    [void](Eval "(()=>{const n=document.querySelector('.scrim input[type=text]'); if(n){n.value=$($servers | ConvertTo-Json); n.dispatchEvent(new Event('input',{bubbles:true}))}; return !!n})()")
  }
  Write-Host "   设置表单：$state"
  [void](ClickText '^保存设置$')
  Start-Sleep -Milliseconds 400
  [void](ClickText '^关闭$')
  Start-Sleep -Milliseconds 300
  return $state -ne 'NOOVERLAY'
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
Connect
try {
  # 必须在 try 内：dev 服务器没跑时这里会 throw，finally 才能收掉自己拉起的实例
  Wait-DevPage
  Write-Output ("页面：" + (Eval 'location.href'))
  # ── 0. 复位：临时目录清空 + 刷新，让每一轮都从「首启」开始 ──
  [void](Eval "window.localStorage.clear(); 'ok'")
  Remove-Item "$VaultDir\*" -Recurse -Force -ErrorAction SilentlyContinue
  [void](Cdp 'Page.navigate' @{ url = 'http://localhost:5173/' })
  Start-Sleep -Seconds 2

  # ── 1. 首启：未设防会话（不强制设主口令） ──────────────
  $t = Wait-View '未设防'
  Check '1.1 首屏直接是主列表（未设防会话）' ($t -match '未设防') ($t.Substring(0, [Math]::Min(140, $t.Length)))
  Check '1.2 没有任何预置条目' ($t -match '验证码 0 条') ''
  Check '1.3 没有残留的「正在初始化」占位' ($t -notmatch '正在初始化') ''
  Check '1.4 明说条目只存在内存' ($t -match '条目只存在内存') ''
  Check '1.5 横幅给出设定主口令的入口' ($t -match '现在就设定主口令') ''
  Shot '01-unseated'

  # ── 2. 未设防录入演示条目（只存内存） ───────────────────
  Write-Output ("   点击：" + (ClickFab))
  $t = Wait-View '加入保管库' 12
  $flds = [string](Eval "document.querySelectorAll('.dialog input').length")
  Check '2.1 录入表单打开了' ($t -match '加入保管库' -and [int]$flds -ge 4) "dialog input 数=$flds"
  [void](TypeNth '.dialog input' 0 'RFC6238 演示')
  [void](TypeNth '.dialog input' 1 'vector@example.com')
  [void](TypeNth '.dialog textarea' 0 $DemoSecret)
  Start-Sleep -Milliseconds 900
  Check '2.2 表单实时预览出一枚 6 位码' ((Text) -match '\d{3}\s?\d{3}') ''
  Write-Output ("   点击：" + (ClickText '加入保管库'))
  $t = Wait-View 'RFC6238 演示'
  Check '2.3 列表出现这条' ($t -match 'RFC6238 演示') ''
  Check '2.4 计数变成 1' ($t -match '验证码 1 条') ''
  Shot '02-one-entry'

  # ── 3. 设置里启用加密保管（真正落盘） ───────────────────
  # 自动化期间先把「失焦/空闲」上锁关掉（随建库一起落盘），免得等窗期间被自己的
  # 安全策略锁屏打断；「失焦真的会上锁」在 5 段用默认设置单独验。
  [void](SetSettings '0' $false $true $defaultServers)
  Check '3.0 未设防会话的设置能存下来' ((Text) -notmatch '勾了 SNTP') ''
  [void](Eval "document.getElementById('btn-settings').click(); 1")
  $t = Wait-View '加密保管未启用' 10
  Check '3.1 设置里给出加密保管入口' ($t -match '加密保管未启用') ''
  Write-Output ("   点击：" + (ClickText '设定主口令'))
  $t = Wait-View '启用加密保管' 10
  Check '3.2 KDF 口径来自后端' ($t -match 'scrypt.*N=2\^') ''
  Check '3.3 明说没有忘记密码这条路' ($t -match '忘记') ''
  $a = TypeNth '.dialog input[type=password]' 0 $Master
  $b = TypeNth '.dialog input[type=password]' 1 $Master
  Check '3.4 两个口令框都收到了完整字符' ($a -and $b) ''
  Write-Output ("   点击：" + (ClickText '启用加密保管'))
  [void](Wait-Dom "document.getElementById('unseated-banner').hidden && document.body.innerText.includes('RFC6238 演示')" 90)
  $t = Text
  Check '3.5 启用后横幅消失且回到列表' (($t -match 'RFC6238 演示') -and ($t -notmatch '未设防')) ($t.Substring(0, [Math]::Min(200, $t.Length)))
  Check '3.6 库文件真的落在临时目录' (Test-Path (Join-Path $VaultDir 'vault.lotp')) ''
  Check '3.7 条目带进了加密库' ($t -match '验证码 1 条') ''
  Shot '03-vaulted'

  # ── 4. 界面码 == 独立实现的码 ───────────────────────────
  $shown = [string](Eval "(()=>{const n=document.querySelector('[data-code]'); return n?n.textContent.replace(/\s/g,''):''})()")
  $node = (& node (Join-Path $root 'scripts\selftest.mjs') $DemoSecret 2>$null) -join "`n"
  # 对码表长这样：「  T−1  029434」「  T    295139      <- 当前这一格」「  T+1  135910」
  $steps = @([regex]::Matches($node, '^\s+T\S*\s+(\d{6})', 'Multiline') | ForEach-Object { $_.Groups[1].Value })
  Check "4.1 界面码 $shown 命中独立实现的 T−1/T/T+1 之一" ($steps -contains $shown) ("selftest: $($steps -join ', ')")
  $left = [string](Eval "(()=>{const n=document.querySelector('[data-left]'); return n?n.textContent:''})()")
  Check '4.2 倒计时在 1–30 之间' ($left -match '^(?:[1-9]|[12]\d|30)$') "left=$left"
  # 4.3 要展开详情抽屉才看得到参数 chips：点开当前条目再读全文
  [void](Eval "(()=>{if(!document.querySelector('.entry.open')){const h=document.querySelector('.entry-hit'); if(h) h.click();} return 1})()")
  Start-Sleep -Milliseconds 500
  $t = Text
  Check '4.3 条目参数显示 SHA1 / 6 位 / 30 秒一格' (($t -match 'SHA1') -and ($t -match '6 位') -and ($t -match '30 秒一格')) ''

  # ── 5. 失焦自动上锁（回到默认严格设置再验，这是产品行为不是脚本行为） ──
  [void](SetSettings '60' $true $true $defaultServers)
  [void](Eval "window.dispatchEvent(new Event('blur')); 'ok'")
  $t = Wait-View '解锁' 20
  Check '5.1 失焦自动回到解锁屏' ($t -match '解锁') ''
  Check '5.2 锁屏看不到条目内容' ($t -notmatch 'RFC6238 演示') ''
  Shot '04-locked'
  [void](TypeNth '.gate input[type=password]' 0 $Master)
  Write-Output ("   点击：" + (ClickText '解锁'))
  [void](Wait-Dom "document.body.innerText.includes('RFC6238 演示')" 90)
  $t = Text
  Check '5.3 正确主口令解锁并回到列表' ($t -match 'RFC6238 演示') ($t.Substring(0, [Math]::Min(140, $t.Length)))
  Check '5.4 条目还在（说明真的落盘了）' ($t -match '验证码 1 条') ''
  [void](Eval "window.dispatchEvent(new Event('blur')); 'ok'")
  Start-Sleep -Seconds 2
  [void](TypeNth '.gate input[type=password]' 0 '显然不对的口令')
  Write-Output ("   点击：" + (ClickText '解锁'))
  Start-Sleep -Seconds 10
  $t = Text
  Check '5.5 错口令被拒绝并给出提示' ($t -match '不对|错误|失败') ''
  Check '5.6 错口令后仍然进不去' ($t -notmatch 'RFC6238 演示') ''
  Shot '05-badkey'
  [void](TypeNth '.gate input[type=password]' 0 $Master)
  Write-Output ("   点击：" + (ClickText '解锁'))
  [void](Wait-Dom "document.body.innerText.includes('RFC6238 演示')" 90)
  Check '5.7 错过一次之后，正确口令仍然进得去' ((Text) -match 'RFC6238 演示') ''
  [void](SetSettings '0' $false $true $defaultServers)  # 后面几段不再被自动锁打扰

  # ── 6. 对表失败的降级（等价于断网：域名保证解析不出来） ──
  [void](SetSettings '' $false $true 'localotp.invalid.test')
  $t = Text
  Check '6.1 能把 NTP 服务器改成必然失败的域名' ($t -match 'RFC6238 演示') ''
  Write-Output ("   点击：" + (ClickText '对表'))
  # 解析超时 + 网络超时，最坏要等一会儿；轮询到出现失败提示为止
  $failed = $false
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 1
    if ((Text) -match '对表失败') { $failed = $true; break }
  }
  $t = Text
  Check '6.2 明说对表失败（不假装成功）' $failed ($t.Substring(0, [Math]::Min(200, $t.Length)))
  $shown2 = [string](Eval "(()=>{const n=document.querySelector('[data-code]'); return n?n.textContent.replace(/\s/g,''):''})()")
  Check '6.3 对表失败后仍然在出码' ($shown2 -match '^\d{6}$') "code=$shown2"
  $node2 = (& node (Join-Path $root 'scripts\selftest.mjs') $DemoSecret 2>$null) -join "`n"
  $steps2 = @([regex]::Matches($node2, '^\s+T\S*\s+(\d{6})', 'Multiline') | ForEach-Object { $_.Groups[1].Value })
  Check "6.4 降级状态下的码 $shown2 仍与独立实现一致" ($steps2 -contains $shown2) ("selftest: $($steps2 -join ', ')")
  Check '6.5 状态条带上偏差/来源，不是空白' ($t -match '偏差|偏移|未校时') ''
  Shot '06-degraded'
  [void](SetSettings '' $false $true $defaultServers)  # 改回默认

  # ── 7. 落盘的东西 ───────────────────────────────────────
  $f = Join-Path $VaultDir 'vault.lotp'
  if (Test-Path $f) {
    $bytes = [IO.File]::ReadAllBytes($f)
    Check '7.1 文件头是 LOTP1 魔数' ([Text.Encoding]::ASCII.GetString($bytes[0..4]) -eq 'LOTP1') ''
    $raw = [Text.Encoding]::GetEncoding(28591).GetString($bytes)   # latin1 逐字节映射，搜明文才不漏
    Check '7.2 文件里搜不到演示种子明文' ($raw -notmatch 'GEZDGNBVGY3TQOJQ') ''
    Check '7.3 文件里搜不到明文 issuer' ($raw -notmatch 'RFC6238') ''
    Check '7.4 文件里搜不到主口令' ($raw -notmatch ([regex]::Escape($Master))) ''
    $cj = Join-Path $VaultDir 'clock.json'
    if (Test-Path $cj) {
      $txt = Get-Content $cj -Raw
      Check '7.5 clock.json 里没有密钥类字段' ($txt -notmatch '(?i)secret|base32') $txt
      Write-Output "   clock.json = $($txt -replace '\s+', ' ')"
    } else { Write-Output '   （没有 clock.json：本轮没校时成功？）' }
    Check '7.6 改过设置后留下 .bak 且没有 .tmp 残留' ((Test-Path "$f.bak") -and -not (Test-Path "$f.tmp")) "bak=$(Test-Path "$f.bak") tmp=$(Test-Path "$f.tmp")"
    Write-Output "   vault.lotp = $($bytes.Length) 字节 @ $f"
    if (-not $Keep) { Remove-Item $VaultDir -Recurse -Force -ErrorAction SilentlyContinue }
  } else {
    Check '7.0 临时目录里有 vault.lotp' $false "缺 $f（自动化碰到真库目录以外的路径了吗）"
  }

  # ── 8. 恢复码缺口提醒（v1.1 第 4 项）：非阻塞、可关闭、同一目标不重复轰炸 ──
  # 提示行用 <p>+<button class=linklike>，不新增任何 input —— 2 段按 .dialog input
  # 索引取字段的契约（0=issuer、1=account）不受影响。
  Write-Output ("   点击：" + (ClickFab))
  $t = Wait-View '加入保管库' 12
  [void](TypeNth '.dialog input' 0 'GitHub')
  [void](TypeNth '.dialog input' 1 'recovery@example.com')
  [void](TypeNth '.dialog textarea' 0 $DemoSecret)
  Start-Sleep -Milliseconds 900
  $dlg = [string](Eval "(()=>{const d=document.querySelector('.dialog'); return d? d.innerText : ''})()")
  Check '8.1 issuer=GitHub 的添加表单出现恢复码提示行' ($dlg -match '\u6062\u590d\u7801') ($dlg.Substring(0, [Math]::Min(120, $dlg.Length)))
  $submitState = [string](Eval "(()=>{const b=[...document.querySelectorAll('.dialog button')].find(x=>/\u52a0\u5165\u4fdd\u7ba1\u5e93/.test(x.textContent)); return b? String(b.disabled) : 'NOBUTTON'})()")
  Check '8.2 「加入保管库」未被禁用（提醒不挡主路径）' ($submitState -eq 'False') "disabled=$submitState"
  Write-Output ("   点击：" + (ClickText '知道了，不再提醒'))
  Start-Sleep -Milliseconds 300
  $dlg = [string](Eval "(()=>{const d=document.querySelector('.dialog'); return d? d.innerText : ''})()")
  Check '8.3 点「知道了，不再提醒」后提示行消失' (($dlg -match '\u52a0\u5165\u4fdd\u7ba1\u5e93') -and ($dlg -notmatch '\u6062\u590d\u7801')) ($dlg.Substring(0, [Math]::Min(120, $dlg.Length)))
  Write-Output ("   点击：" + (ClickText '加入保管库'))
  $t = Wait-View '验证码 2 条' 12
  Check '8.4 GitHub 条目入库（计数 2，新增卡展开）' (($t -match 'GitHub') -and ($t -match '验证码 2 条')) ($t.Substring(0, [Math]::Min(160, $t.Length)))
  # 新条目保存后即展开（openId 路径）：直接点它的「编辑」iconbtn 重开表单
  # （CSS 非引号属性值允许非 ASCII 标识符，[title=编辑] 可用；PS 双引号串里 \u 不是转义）
  $editBtn = [string](Eval "(()=>{const b=document.querySelector('.entry.open button.iconbtn[title=编辑]'); if(b){b.click(); return 'ok'} return 'NOBTN'})()")
  [void](Wait-View '编辑条目' 12)
  $dlg = [string](Eval "(()=>{const d=document.querySelector('.dialog'); return d? d.innerText : ''})()")
  Check '8.5 重开编辑表单存在' (($editBtn -eq 'ok') -and ($dlg -match '\u7f16\u8f91\u6761\u76ee')) "btn=$editBtn"
  Check '8.6 已 ack 的条目不再提示（同一目标不重复轰炸）' ($dlg -notmatch '\u6062\u590d\u7801') ($dlg.Substring(0, [Math]::Min(160, $dlg.Length)))
  Write-Output ("   点击：" + (ClickText '取消'))
  Start-Sleep -Milliseconds 400
  Check '8.7 对话框收起回到列表' ([string](Text) -match '验证码 2 条') ''
  Shot '07-recovery-hint'
  if (-not $Keep) { Remove-Item $VaultDir -Recurse -Force -ErrorAction SilentlyContinue }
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
}

Write-Output ''
if ($script:failures -eq 0) { Write-Output '═══ 冒烟全部通过 ═══' } else { Write-Output "═══ 冒烟失败 $($script:failures) 项 ═══" }
exit $script:failures
