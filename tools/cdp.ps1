<#
  开发期辅助：向 WebView2 的远程调试端口（CDP）发一条命令并打印结果。
  两种用法：
    pwsh -File tools/cdp.ps1 -Expr "document.body.innerText"
    pwsh -File tools/cdp.ps1 -Method Input.insertText -Params '{"text":"abc"}'
  前置：应用以 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9223 启动。
#>
param(
  [int]$Port = 9223,
  [string]$Match = 'localhost:5173',
  [string]$Expr = '',
  [string]$Method = '',
  [string]$Params = '{}'
)

$ErrorActionPreference = 'Stop'

$targets = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/list" -TimeoutSec 5
$page = $targets | Where-Object { $_.type -eq 'page' -and $_.url -like "*$Match*" } | Select-Object -First 1
if (-not $page) {
  Write-Output "没找到 url 含「$Match」的 page；现有目标："
  $targets | ForEach-Object { Write-Output ("  {0}  {1}" -f $_.type, $_.url) }
  exit 2
}

$ws = New-Object System.Net.WebSockets.ClientWebSocket
$ct = [Threading.CancellationToken]::None
$ws.ConnectAsync([Uri]$page.webSocketDebuggerUrl, $ct).Wait()

function SendJson([string]$json) {
  $seg = New-Object 'System.ArraySegment[byte]' -ArgumentList @(, [Text.Encoding]::UTF8.GetBytes($json))
  $ws.SendAsync($seg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, $ct).Wait()
}

function RecvUntil([int]$id) {
  $buf = New-Object byte[] 1MB
  for ($i = 0; $i -lt 200; $i++) {
    $sb = New-Object Text.StringBuilder
    do {
      $seg = New-Object 'System.ArraySegment[byte]' -ArgumentList @(,$buf)
      $res = $ws.ReceiveAsync($seg, $ct).Result
      [void]$sb.Append([Text.Encoding]::UTF8.GetString($buf, 0, $res.Count))
    } while (-not $res.EndOfMessage)
    $msg = $sb.ToString() | ConvertFrom-Json
    if ($msg.id -eq $id) { return $msg }
  }
  throw "等不到 id=$id 的响应"
}

if ($Method) {
  $json = "@{id=1;method='$Method';params=$Params}" -replace '\n', ''
  # 用 hashtable 组装，避免手写 JSON 的引号地狱
  $p = $Params | ConvertFrom-Json
  $obj = [ordered]@{ id = 1; method = $Method; params = $p }
  SendJson ($obj | ConvertTo-Json -Compress -Depth 10)
  $msg = RecvUntil 1
  if ($msg.error) { Write-Output "CDP 错误：$($msg.error.message)"; $ws.Dispose(); exit 3 }
  $msg.result | ConvertTo-Json -Compress -Depth 10
} else {
  $obj = [ordered]@{ id = 1; method = 'Runtime.evaluate'; params = @{ expression = $Expr; returnByValue = $true; awaitPromise = $true } }
  SendJson ($obj | ConvertTo-Json -Compress -Depth 10)
  $msg = RecvUntil 1
  if ($msg.result.exceptionDetails) {
    Write-Output "页面求值抛错：$($msg.result.exceptionDetails.text)"
    $ws.Dispose(); exit 3
  }
  $value = $msg.result.result.value
  if ($value -is [array]) { $value | ForEach-Object { Write-Output $_ } } else { Write-Output $value }
}
$ws.Dispose()
