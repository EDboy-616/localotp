<#
  开发期辅助：把 WebView2 里的可访问性树（DOM 的角色 + 文本 + 屏幕矩形）打出来。
  比人眼看截图可靠：能直接判断「哪个元素跑哪去了」「文字有没有被裁掉」。

  用法： pwsh -File tools/a11y.ps1 [-Process localotp]
#>
param([string]$Process = 'localotp')

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$proc = Get-Process -Name $Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | Select-Object -First 1
if (-not $proc) { Write-Error "找不到 $Process 的窗口"; exit 2 }

$root = [System.Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle)
if (-not $root) { Write-Error '拿不到 AutomationElement'; exit 3 }

$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker

function Dump($node, $depth) {
  if ($null -eq $node -or $depth -gt 40) { return }
  $name = $node.Current.Name
  $type = $node.Current.ControlType.ProgrammaticName -replace 'ControlType\.', ''
  $r = $node.Current.BoundingRectangle
  $rect = if ($r.Width -gt 0) { '{0}x{1}@{2},{3}' -f [math]::Round($r.Width), [math]::Round($r.Height), [math]::Round($r.X), [math]::Round($r.Y) } else { '-' }
  if ($name -or $r.Width -gt 0) {
    Write-Output ("{0}{1} [{2}] {3}  «{4}»" -f ('  ' * $depth), $type, $rect, '', ($name -replace '\s+', ' '))
  }
  $child = $walker.GetFirstChild($node)
  while ($child) {
    Dump $child ($depth + 1)
    $child = $walker.GetNextSibling($child)
  }
}

Dump $root 0
