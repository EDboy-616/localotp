# 开发实例启动器：把「临时库目录 + CDP 调试端口」这两件事固定下来，
# 这样 tools/smoke.ps1 每次都能在同样的条件下跑，而且绝不会碰到你真正在用的那个库。
#
#   pwsh -NoProfile -File tools/dev.ps1            # 启动（前台，Ctrl+C 停）
#   另一个终端里：pwsh -NoProfile -File tools/smoke.ps1
#
# 只有 debug 构建认 LOCALOTP_VAULT_DIR（见 src-tauri/src/lib.rs），正式构建没有这条通路。
param(
  [string]$VaultDir = (Join-Path $env:TEMP 'lotp-smoke'),
  [int]$Port = 9223,
  [switch]$Keep   # 保留上一次的临时库（想接着看上一轮状态时用）
)

$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')

$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$Port"
$env:LOCALOTP_VAULT_DIR = $VaultDir

if (-not $Keep) {
  Remove-Item $VaultDir -Recurse -Force -ErrorAction SilentlyContinue
}
New-Item -ItemType Directory -Force -Path $VaultDir | Out-Null

Write-Output "库目录 = $VaultDir"
Write-Output "CDP    = http://127.0.0.1:$Port"
Write-Output ''
pnpm tauri dev
