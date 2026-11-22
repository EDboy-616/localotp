<#
  开发期冒烟驱动：用 UI Automation 往 LocalOTP 的窗口里填表 + 点按钮，
  然后在屏幕上截一张 PrintWindow 图。这样「首启建库 → 加一条 → 上锁解锁」
  这种只有真窗口才能验的路径可以反复自动跑，不靠人肉点。

  属于 tools/ 下的开发脚手架，不进产品、不进 bundle。

  用法：
    pwsh -File tools/drive.ps1 -Fill @{'主口令'='demo1234abcd';'确认新口令'='demo1234abcd'} -Click '设置主口令' -Shot shot-setup.png
#>
param(
  [string]$Process = 'localotp',
  [int]$Id = 0,
  [hashtable]$Fill = @{},
  [string]$Click = '',
  [string]$Shot = '',
  [int]$WaitMs = 900
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

Add-Type -Language CSharp @'
using System;
using System.Runtime.InteropServices;
public struct RECT2 { public int Left, Top, Right, Bottom; }
public static class Win32Drive {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT2 r);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  public static void ForceForeground(IntPtr h) {
    // 非前台进程抢焦点会被 Windows 拦一下：先补一次 ALT 抬起，是通用解法。
    keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero);
    SetForegroundWindow(h);
  }
}
'@

$proc = Get-Process -Name $Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | Select-Object -First 1
if (-not $proc) { Write-Error "找不到 $Process 的窗口"; exit 2 }
$hwnd = $proc.MainWindowHandle
[Win32Drive]::ForceForeground($hwnd)
Start-Sleep -Milliseconds 300

$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker

# 先收集需要的 pattern，避免递归里重复取值
$edits = New-Object System.Collections.ArrayList
$buttons = New-Object System.Collections.ArrayList

function Collect($node, $depth) {
  if ($null -eq $node -or $depth -gt 40) { return }
  $ct = $node.Current.ControlType.ProgrammaticName
  $name = ($node.Current.Name -replace '\s+', ' ').Trim()
  if ($ct -eq 'ControlType.Edit') { [void]$edits.Add([pscustomobject]@{ Node = $node; Name = $name }) }
  if ($ct -eq 'ControlType.Button') { [void]$buttons.Add([pscustomobject]@{ Node = $node; Name = $name }) }
  $c = $walker.GetFirstChild($node)
  while ($c) { Collect $c ($depth + 1); $c = $walker.GetNextSibling($c) }
}
Collect $root 0

function Escape-SendKey([string]$s) {
  ($s.ToCharArray() | ForEach-Object { "{$_}" }) -join ''
}

foreach ($e in $edits) { Write-Output ("edit: «{0}»" -f $e.Name) }
foreach ($b in $buttons) { Write-Output ("button: «{0}»" -f $b.Name) }

foreach ($key in $Fill.Keys) {
  $hit = $edits | Where-Object { $_.Name -like "*$key*" } | Select-Object -First 1
  if (-not $hit) { Write-Output "!! 没找到名字含「$key」的输入框"; continue }
  try { $hit.Node.SetFocus() } catch { Write-Output "!! SetFocus 失败：$($_.Exception.Message)"; continue }
  Start-Sleep -Milliseconds 150
  [System.Windows.Forms.SendKeys]::SendWait((Escape-SendKey ([string]$Fill[$key])))
  Start-Sleep -Milliseconds 150
  Write-Output "-> 已往「$($hit.Name)」填入 $($Fill[$key].Length) 个字符"
}

if ($Click) {
  $btn = $buttons | Where-Object { $_.Name -like "*$Click*" } | Select-Object -First 1
  if (-not $btn) { Write-Output "!! 没找到名字含「$Click」的按钮" }
  else {
    $pat = $btn.Node.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    $pat.Invoke()
    Write-Output "-> 已点击「$($btn.Name)」"
  }
}

Start-Sleep -Milliseconds $WaitMs

if ($Shot) {
  $r = New-Object RECT2
  [void][Win32Drive]::GetWindowRect($hwnd, [ref]$r)
  $w = $r.Right - $r.Left; $hh = $r.Bottom - $r.Top
  $bmp = New-Object System.Drawing.Bitmap($w, $hh, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $hdc = $g.GetHdc(); [void][Win32Drive]::PrintWindow($hwnd, $hdc, 2); $g.ReleaseHdc($hdc)
  $g.Dispose()
  $out = [System.IO.Path]::GetFullPath((Join-Path (Get-Location) $Shot))
  $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  Write-Output "saved = $out"
}
