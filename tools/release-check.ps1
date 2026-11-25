<#
  正式构建（release）专项体检 —— 和 tools/smoke.ps1 的区别：

  · smoke.ps1 打的是 dev/debug 实例，库在临时目录（靠只有 debug 构建才认的
    LOCALOTP_VAULT_DIR 旁路），可以反复清空重建。
  · release 使用 Windows 的 RoamingAppData Known Folder。默认仅在产品目录完全缺席时
    创建临时 junction；已有目录直接退出。要使用 Windows Sandbox 或专用测试账户的
    独立 APPDATA，可传 -IsolatedProfile -SandboxRoot <该账户实际的 RoamingAppData>。

  它验的是只有 release 才有的三件事：
    1. 界面是从二进制里读出来的（不连 localhost:5173 也能起来）；
    2. KDF 用的是满档 scrypt N=2^17，不是 debug 的便宜档；
    3. 正式产物出码仍然与 scripts/selftest.mjs 这套独立实现一致。

  用法：先关掉所有 localotp 进程，然后
    pwsh -NoProfile -File tools/release-check.ps1
#>
param(
  [int]$Port = 9225,
  [string]$Master = 'release-check-1234',
  [string]$DemoSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
  [string]$SandboxRoot,
  [switch]$UseJunction,
  [switch]$IsolatedProfile
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot\..").Path
$exe = Join-Path $root 'src-tauri\target\release\localotp.exe'
$fail = 0
$ws = $null
$id = 0
$p = $null
$junctionCreated = $false
. (Join-Path $PSScriptRoot 'owned-window.ps1')

function Check([string]$name, $ok, [string]$detail = '') {
  if ($ok) { Write-Output "  ok    $name" }
  else { $script:fail++; Write-Output "  FAIL  $name   $detail" }
}

# ---------------------------------------------------------------- 前置安全检查
if (-not (Test-Path $exe)) { throw "先跑 pnpm tauri build 产出 $exe" }
if (Get-Process localotp -ErrorAction SilentlyContinue) {
  throw '还有 localotp 实例在跑。它会占着同一个 WebView2 用户数据目录，第二个实例传不同的调试端口起不来 —— 先全部关掉。'
}
if ($IsolatedProfile -and $UseJunction) { throw '请选择一种隔离方式。' }
$UseJunction = -not $IsolatedProfile
if ($IsolatedProfile -and [string]::IsNullOrWhiteSpace($SandboxRoot)) { throw '独立账户模式需要显式传入该账户的 RoamingAppData。' }
$known = [Environment]::GetFolderPath('ApplicationData')
if ([string]::IsNullOrWhiteSpace($known)) { throw '隔离账户的 RoamingAppData 不可用。' }
$known = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($known))
if (-not $UseJunction -and $SandboxRoot -and [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($SandboxRoot)) -ine $known) {
  throw '-SandboxRoot 必须与隔离账户的 RoamingAppData 一致。只修改 APPDATA 环境变量无效。'
}
for ($parent = Get-Item -LiteralPath $known -Force; $null -ne $parent; $parent = $parent.Parent) {
  if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '隔离 APPDATA 指向重解析点，无法确认存放位置。' }
}
$appDir = Join-Path $known 'dev.localotp.desktop'
$dir = $appDir
if ($UseJunction) {
  if (Test-Path -LiteralPath $appDir) { throw '应用目录已存在，不能挂载临时目录。' }
  $base = if ($SandboxRoot) { [IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($SandboxRoot)).FullName } else { $env:TEMP }
  $dir = Join-Path $base ('localotp-release-' + [guid]::NewGuid().ToString('N'))
}
$vault = Join-Path $dir 'vault.lotp'
# 不带 Force，已存在的应用目录（包括空目录或重解析点）均不接管。
New-Item -ItemType Directory -Path $dir -ErrorAction Stop | Out-Null
$marker = Join-Path $dir ('.release-check-' + [guid]::NewGuid().ToString('N'))
[IO.File]::WriteAllText($marker, '')
$priorProfile = $env:WEBVIEW2_USER_DATA_FOLDER
$priorArgs = $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
$viewDir = Join-Path $env:TEMP ('localotp-release-view-' + [guid]::NewGuid().ToString('N'))
$env:WEBVIEW2_USER_DATA_FOLDER = $viewDir

# ---------------------------------------------------------------- CDP 通路
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$Port"
function Connect-EmbeddedPage {
  $page = $null
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 500
    try {
      $targets = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/list" -TimeoutSec 2
      # WebView2 可能先暴露 about:blank；必须等真正的内嵌资源页，不能把首个 page 当就绪。
      $page = $targets | Where-Object { $_.type -eq 'page' -and ([uri]$_.url).Host -eq 'tauri.localhost' } | Select-Object -First 1
      if ($page) { break }
    } catch { }
  }
  if (-not $page) { throw '连不上正式构建的内嵌资源调试页' }
  $socket = [Net.WebSockets.ClientWebSocket]::new()
  $socket.ConnectAsync([Uri]$page.webSocketDebuggerUrl, [Threading.CancellationToken]::None).Wait()
  return $socket
}
try {
  if ($UseJunction) {
    New-Item -ItemType Junction -Path $appDir -Target $dir -ErrorAction Stop | Out-Null
    $junctionCreated = $true
  }
  $p = Start-Process -FilePath $exe -PassThru
  $ws = Connect-EmbeddedPage
  Check '1.1 界面来自正式二进制内嵌资源' ($ws.State -eq [Net.WebSockets.WebSocketState]::Open) ''

  function Eval([string]$expr) {
    $script:id++
    $mine = $script:id
    $bytes = [Text.Encoding]::UTF8.GetBytes((([ordered]@{ id = $mine; method = 'Runtime.evaluate'; params = @{ expression = $expr; returnByValue = $true; awaitPromise = $true } }) | ConvertTo-Json -Compress -Depth 8))
    $seg = New-Object 'System.ArraySegment[byte]' -ArgumentList @(,$bytes)
    $ws.SendAsync($seg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, [Threading.CancellationToken]::None).Wait()
    $buf = New-Object byte[] 8MB
    for ($k = 0; $k -lt 400; $k++) {
      $sb = New-Object Text.StringBuilder
      do {
        $s2 = New-Object 'System.ArraySegment[byte]' -ArgumentList @(,$buf)
        $res = $ws.ReceiveAsync($s2, [Threading.CancellationToken]::None).Result
        [void]$sb.Append([Text.Encoding]::UTF8.GetString($buf, 0, $res.Count))
      } while (-not $res.EndOfMessage)
      $msg = $sb.ToString() | ConvertFrom-Json
      if ($msg.id -eq $mine) {
        if ($msg.result.exceptionDetails) { throw 'CDP 页面求值失败。' }
        return $msg.result.result.value
      }
    }
    throw '等不到响应'
  }
  function Click([string]$pattern) {
    $j = $pattern | ConvertTo-Json
    [string](Eval "(()=>{const b=[...document.querySelectorAll('button')].find(x=>new RegExp($j).test(x.textContent.trim())); if(!b) return 'NOBUTTON'; b.click(); return b.textContent.trim()})()")
  }
  function TypeNth([string]$sel, [int]$i, [string]$value) {
    $j = $sel | ConvertTo-Json
    $ok = Eval "(()=>{const ns=[...document.querySelectorAll($j)]; if(!ns[$i]) return 'NOFIELD'; ns[$i].value=''; ns[$i].focus(); return document.activeElement===ns[$i]?'ok':'NOFOCUS'})()"
    if ($ok -ne 'ok') { Write-Host "   字段不可用：$ok"; return $false }
    $script:id++
    $bytes = [Text.Encoding]::UTF8.GetBytes((([ordered]@{ id = $script:id; method = 'Input.insertText'; params = @{ text = $value } }) | ConvertTo-Json -Compress))
    $seg = New-Object 'System.ArraySegment[byte]' -ArgumentList @(,$bytes)
    $ws.SendAsync($seg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, [Threading.CancellationToken]::None).Wait()
    # 读掉回执，别让它堆到下一次的接收循环里
    $buf = New-Object byte[] 1MB
    try {
      $s2 = New-Object 'System.ArraySegment[byte]' -ArgumentList @(,$buf)
      $ws.ReceiveAsync($s2, [Threading.CancellationToken]::None).Wait()
    } catch { }
    $got = [bool][int](Eval "(()=>{const ns=[...document.querySelectorAll($j)]; return ns[$i] && ns[$i].value.length === $($value.Length) ? 1 : 0})()")
    if (-not $got) {
      # 兜底：insertText 没落进字段时直接赋值 + input 事件（原生 input 等价于真实输入）
      $v = $value | ConvertTo-Json
      [void](Eval "(()=>{const ns=[...document.querySelectorAll($j)]; const n=ns[$i]; if(!n) return 0; n.value=$v; n.dispatchEvent(new Event('input',{bubbles:true})); return 1})()")
      $got = [bool][int](Eval "(()=>{const ns=[...document.querySelectorAll($j)]; return ns[$i] && ns[$i].value.length === $($value.Length) ? 1 : 0})()")
    }
    return $got
  }
  function Text { [string](Eval 'document.body.innerText') }

  # ── 2. 首启：空会话、零预置、无小字 ──────────────────────────────
  $t = ''
  for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 500; $t = Text; if ($t -match '添加账号，获取登录验证码') { break } }
  Check '2.1 首屏直接是空列表' ($t -match '添加账号，获取登录验证码') ($t.Substring(0, [Math]::Min(120, $t.Length)))
  Check '2.2 不显示未设防/内存小字' ($t -notmatch '未设防|条目只存在内存') ''
  Check '2.3 没有残留占位' ($t -notmatch '正在初始化') ''
  Check '2.4 空态提供添加与恢复' ([bool](Eval "document.querySelector('#empty-state #btn-add-empty')?.getClientRects().length > 0 && document.querySelector('#empty-state #btn-restore-empty')?.getClientRects().length > 0")) ''
  $emptyChrome = [bool](Eval "document.getElementById('empty-state')?.getClientRects().length > 0 && document.getElementById('foot')?.getClientRects().length > 0 && !document.getElementById('btn-open-backup') && !document.getElementById('entry-count')")
  Check '2.5 空库首屏保留精简页脚' $emptyChrome ''
  [void](Eval "document.getElementById('btn-settings').click(); 1")
  for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 500; if ([bool](Eval "!!document.getElementById('btn-settings-backup')")) { break } }
  Check '2.6 空库时设置备份入口可达且仍未建库' (([bool](Eval "!!document.getElementById('btn-settings-backup')")) -and (-not (Test-Path $vault))) ''
  [void](Eval "document.querySelector('.dialog .dialog-head button').click(); 1")
  Start-Sleep -Milliseconds 400

  # 首次确认直接保存到设备库；显式开启应用锁后验证满档口令派生。
  $actualPath = [string](Eval "window.__TAURI_INTERNALS__.invoke('vault_path')")
  if ([IO.Path]::GetFullPath($actualPath) -ine (Join-Path $appDir 'vault.lotp')) { throw '产品实际库路径不在已验证的隔离目录。' }
  [void](Eval "document.getElementById('btn-add-empty').click(); 1")
  Start-Sleep -Milliseconds 800
  [void](TypeNth '.dialog input[type=text]' 0 'RFC6238 演示')
  [void](TypeNth '.dialog input[type=text]' 1 'vector@example.com')
  [void](TypeNth '.dialog textarea' 0 $DemoSecret)
  Start-Sleep -Milliseconds 800
  Write-Output ("   点击：" + (Click '加入保管库'))
  for ($i = 0; $i -lt 120; $i++) {
    Start-Sleep -Milliseconds 500
    if ([bool](Eval "document.querySelectorAll('article.entry').length===1 && !document.querySelector('.dialog')")) { break }
  }
  Check '3.1 首次确认直接返回列表，库由本机保护' ([bool](Eval "window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>s.exists && s.protection==='device' && s.state==='unlocked' && document.querySelectorAll('article.entry').length===1)")) ''
  Check '3.2 隔离 APPDATA 中有加密库和设备保护文件' ((Test-Path -LiteralPath $vault) -and (Test-Path -LiteralPath (Join-Path $dir 'vault.device'))) ''
  $window = [Native.OwnedWindow]::FindMain($p.Id)
  if ($window -eq [IntPtr]::Zero -or -not [Native.OwnedWindow]::PostMessage($window, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)) {
    throw '找不到本轮正式构建的主窗口，或未送出 WM_CLOSE。'
  }
  if (-not $p.WaitForExit(20000)) { throw '从设备库列表正常关闭窗口后进程未退出。' }
  $ws.Dispose()
  $ws = $null
  $p = Start-Process -FilePath $exe -PassThru
  $ws = Connect-EmbeddedPage
  for ($i = 0; $i -lt 60; $i++) {
    if ([bool](Eval "document.querySelectorAll('article.entry').length===1 && !!document.querySelector('article [data-code]')")) { break }
    Start-Sleep -Milliseconds 500
  }
  Check '3.2b 正常退出并重新启动正式二进制，设备库自动打开原条目' ([bool](Eval "document.querySelectorAll('article.entry').length===1 && document.querySelector('article .issuer')?.textContent.includes('RFC6238') && document.querySelector('#view-locked')?.hidden===true && !document.querySelector('#onboarding-intro')")) ''
  [void](Eval "document.getElementById('btn-settings').click(); 1")
  [void](Eval "document.getElementById('btn-enable-app-lock').click(); 1")
  $a = TypeNth '#app-lock-form input[type=password]' 0 $Master
  $b = TypeNth '#app-lock-form input[type=password]' 1 $Master
  Check '3.3 开启应用锁时输入并确认主口令' ($a -and $b) ''
  [void](Eval "document.getElementById('app-lock-form').requestSubmit(); 1")
  for ($i = 0; $i -lt 120; $i++) {
    Start-Sleep -Milliseconds 500
    if ([bool](Eval "!document.getElementById('app-lock-form') && window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>s.protection==='password')")) { break }
  }
  Check '3.4 开启应用锁后仍保留账号并已切到口令保护' ([bool](Eval "window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>s.protection==='password' && document.querySelectorAll('article.entry').length===1)")) ''
  [void](Eval "document.querySelector('.dialog .dialog-head button')?.click(); 1")
  $bytes = [IO.File]::ReadAllBytes($vault)
  $head = [Text.Encoding]::ASCII.GetString($bytes, 0, [Math]::Min($bytes.Length, 400))
  Check '3.5 口令模式保管库保留 LOTP1 格式' ($head.StartsWith('LOTP1')) ''
  Check '3.6 正式口令库使用满档 scrypt' ($head -match '"log_n":17' -and $head -match '"key_len":32') ''

  # ── 4. 出码仍然与独立实现一致 ───────────────────────────
  $shown = [string](Eval "(()=>{const n=document.querySelector('[data-code]'); return n?n.textContent.replace(/\s/g,''):''})()")
  $node = (& node (Join-Path $root 'scripts\selftest.mjs') $DemoSecret 2>$null) -join "`n"
  $steps = @([regex]::Matches($node, '^\s+T\S*\s+(\d{6})', 'Multiline') | ForEach-Object { $_.Groups[1].Value })
  Check '4.1 正式构建出的码命中独立实现的 T−1/T/T+1' ($steps -contains $shown) ''
  Check '4.2 磁盘上仍然搜不到种子明文' (([Text.Encoding]::GetEncoding(28591).GetString([IO.File]::ReadAllBytes($vault))) -notmatch 'GEZDGNBVGY') ''

  # ── 4b. 二维码识别：正式 CSP 下 wasm 解码可用 ────────────
  # dev 页面同样吃 CSP（来自 index.html 的 meta，io-check [5] 已实证 meta 下 wasm 可用）；
  # 这段的独有价值是验 release 的组合形态：CSP 由 tauri 以响应头下发 + custom-protocol +
  # 压缩内嵌资源（识别失败 = 头下发的那份 CSP 拦了 wasm，或 wasm 资源没打进产物）。
  Write-Output ('   shim：' + [string](Eval @'
(() => {
  window.__rc = { fileInput: null };
  const origClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function () {
    if (this.type === 'file') { window.__rc.fileInput = this; return; }
    return origClick.call(this);
  };
  window.__rc.injectBytes = (name, b64) => {
    const input = window.__rc.fileInput;
    if (!input) return 'NOINPUT';
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], name, { type: 'image/png' }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return 'INJECTED';
  };
  return 'shimmed';
})()
'@))
  $cspMeta = [string](Eval "(()=>{const m=document.querySelector('meta[http-equiv=""Content-Security-Policy""], meta[http-equiv=""content-security-policy""]'); return m? m.content : ''})()")
  Write-Output ("   CSP = " + $(if ($cspMeta) { $cspMeta } else { '（页面无 CSP meta —— 由响应头下发或未启用）' }))
  Check '4b.0 CSP（如以 meta 下发）带 wasm-unsafe-eval' (($cspMeta -eq '') -or ($cspMeta -match 'wasm-unsafe-eval')) $cspMeta
  # 后台窗口会冻结 IPC 回调，等条件时必须泵真实事件（与 smoke/io-check 同一手法）
  [void](Eval "document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true})); 1")
  [void](Eval "document.getElementById('btn-settings').click(); 1")
  for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 500; [void](Eval "document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true})); 1"); if ([bool](Eval "!!document.getElementById('btn-settings-backup')")) { break } }
  [void](Eval "document.getElementById('btn-settings-backup').click(); 1")
  for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 500; [void](Eval "document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true})); 1"); if ([bool](Eval "document.getElementById('view-backup')?.hidden === false && !!document.getElementById('btn-import')")) { break } }
  [void](Eval "document.getElementById('btn-import').click(); 1")
  for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 500; [void](Eval "document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true})); 1"); if ([bool](Eval "!!document.querySelector('.dialog .opt')")) { break } }
  [void](Eval "(()=>{const o=[...document.querySelectorAll('.dialog .opt')].find(x=>/\u4e8c\u7ef4\u7801\u56fe\u7247/.test(x.textContent)); if(o) o.click(); return 1})()")
  Start-Sleep -Milliseconds 700
  # fixture PNG = RFC 6238 附录 B 官方演示种子编成的 otpauth:// 链接（tests/qrimport.test.ts 文件头注明生成口径），非真实凭据
  $fixtureB64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes((Join-Path $root 'tests\fixtures\otpauth-rfc-demo.public.png')))
  Check '4b.1 fixture PNG 送进识别管线' (([string](Eval "window.__rc.injectBytes('otpauth-rfc-demo.public.png', '$fixtureB64')")) -eq 'INJECTED') ''
  for ($i = 0; $i -lt 60; $i++) { Start-Sleep -Milliseconds 500; [void](Eval "document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true})); 1"); if ([bool](Eval "!!document.querySelector('.dialog input[type=checkbox]')")) { break } }
  $qcaps = [string](Eval "(()=>{const p=[...document.querySelectorAll('.dialog p.caps')][0]; return p? p.textContent : ''})()")
  Write-Output "    预览：$qcaps"
  Check '4b.2 正式 CSP 下识别成功并给出 1 条可导入' (($qcaps -match '\u53ef\u5bfc\u5165 1 \u6761') -and ($qcaps -match '\u62d2\u6536 0 \u6761')) $qcaps
  Write-Output ("   点击：" + (Click '^\u5e76\u5165( [0-9]+ \u6761)?$'))
  for ($i = 0; $i -lt 40; $i++) { Start-Sleep -Milliseconds 500; [void](Eval "document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true})); 1"); if (-not [bool](Eval "!!document.querySelector('.dialog')")) { break } }
  $entriesNow = [int](Eval "document.querySelectorAll('article.entry').length")
  Check '4b.3 识别 → 预览 → 并入全链路落库（2 条）' ($entriesNow -eq 2) "entries=$entriesNow"
  # 回到条目页：后面 5.x 的解锁断言看的是条目卡文案，4b 把应用留在了备份中心会匹配不到
  [void](Eval "document.getElementById('btn-back-entries').click(); 1")

  # ── 5. 上锁 / 解锁（满档 scrypt 的真实等待时间） ────────
  [void](Eval "window.dispatchEvent(new Event('blur')); 1")
  Start-Sleep -Seconds 2
  Check '5.1 失焦回到解锁屏' ((Text) -match '解锁') ''
  [void](TypeNth '.gate input[type=password]' 0 $Master)
  $sw = [Diagnostics.Stopwatch]::StartNew()
  Write-Output ("   点击：" + (Click '解锁'))
  for ($i = 0; $i -lt 60; $i++) { Start-Sleep -Milliseconds 500; if ((Text) -match 'RFC6238 演示') { break } }
  $sw.Stop()
  Check '5.2 满档 scrypt 也能正常解锁' ((Text) -match 'RFC6238 演示') ''
  Write-Output ("   解锁耗时 {0:N1}s（N=2^17 ≈ 128 MiB，这是设计上的成本，不是卡）" -f $sw.Elapsed.TotalSeconds)
} finally {
  if ($ws) { $ws.Dispose() }
  if ($p -and -not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $priorArgs
  $env:WEBVIEW2_USER_DATA_FOLDER = $priorProfile
  $view = Get-Item -LiteralPath $viewDir -Force -ErrorAction SilentlyContinue
  if ($view -and $view.Parent.FullName -ieq [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($env:TEMP)) -and
      $view.Name -match '^localotp-release-view-[0-9a-f]{32}$' -and -not ($view.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    for ($i = 0; $i -lt 20; $i++) {
      try { Remove-Item -LiteralPath $view.FullName -Recurse -Force -ErrorAction Stop; break } catch { Start-Sleep -Milliseconds 250 }
    }
    if (Test-Path -LiteralPath $viewDir) { Write-Output '本轮临时 WebView2 软件缓存尚未释放。' }
  }
  if ($junctionCreated) {
    $link = Get-Item -LiteralPath $appDir -Force -ErrorAction SilentlyContinue
    if ($link -and $link.LinkType -eq 'Junction' -and [IO.Path]::GetFullPath($link.LinkTarget) -ieq $dir) {
      [IO.Directory]::Delete($appDir, $false)
    } else {
      throw '本轮临时链接的目标无法确认，目录保留。'
    }
  }
  $owned = Get-Item -LiteralPath $dir -Force -ErrorAction SilentlyContinue
  if ($owned -and -not ($owned.Attributes -band [IO.FileAttributes]::ReparsePoint) -and
      $owned.FullName -ieq [IO.Path]::GetFullPath($dir) -and (Test-Path -LiteralPath $marker -PathType Leaf)) {
    foreach ($name in 'vault.lotp', 'vault.lotp.bak', 'vault.device', 'clock.json') {
      $file = Join-Path $owned.FullName $name
      if (Test-Path -LiteralPath $file -PathType Leaf) { Remove-Item -LiteralPath $file -Force }
    }
    Remove-Item -LiteralPath $marker
    [IO.Directory]::Delete($owned.FullName, $false)
  } else {
    Write-Output '测试目录所有权无法核对，已保留。'
    $fail++
  }
}

Write-Output ''
if ($fail -eq 0) { Write-Output '═══ 正式构建体检通过 ═══' } else { Write-Output "═══ 正式构建体检失败 $fail 项 ═══" }
exit $fail
