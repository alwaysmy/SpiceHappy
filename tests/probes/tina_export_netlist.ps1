# TINA: load a circuit, run AC analysis, try File>Export>Netlist(PSpice) 0x19, watch for writes
# Strategy: instead of fighting IFileDialog, hook CreateFileW to catch what TINA opens for writing
# and see if we can pre-answer the save dialog by intercepting the filename.
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class TW {
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp

$pid2 = (Get-Process -Name tina -ErrorAction SilentlyContinue | Select-Object -First 1).Id
if (-not $pid2) { Write-Output 'tina not running'; exit 1 }

function Find-Win([string]$cls) {
  $script:found = [IntPtr]::Zero
  $cb = {
    param($h, $lp)
    [uint32]$wpid = 0
    [TW]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
    if ($wpid -eq $pid2) {
      $c = New-Object System.Text.StringBuilder 64
      [void][TW]::GetClassNameW($h, $c, 64)
      if ($c.ToString() -eq $cls) { $script:found = $h; return $false }
    }
    return $true
  }
  [TW]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
  return $script:found
}

$editor = Find-Win 'TSchematicEditor'
Write-Output ("editor: " + $editor)

# 1) run transient first so a result window exists
[void][TW]::PostMessageW($editor, 0x111, [IntPtr]0xAB, [IntPtr]::Zero)
Start-Sleep 3
$dlg = Find-Win 'TTranAnalDlg'
if ($dlg -ne [IntPtr]::Zero) {
  $bt = New-Object System.Text.StringBuilder 64
  $bc = New-Object System.Text.StringBuilder 64
  $ok = [IntPtr]::Zero
  $ccb = {
    param($h, $lp)
    [void][TW]::GetClassNameW($h, $bc, 64)
    if ($bc.ToString() -eq 'TBitBtn') {
      [void][TW]::GetWindowTextW($h, $bt, 64)
      if ($bt.ToString() -match '确') { $script:okBtn = $h; return $false }
    }
    return $true
  }
  $script:okBtn = [IntPtr]::Zero
  [TW]::EnumChildWindows($dlg, $ccb, [IntPtr]::Zero) | Out-Null
  if ($script:okBtn -ne [IntPtr]::Zero) {
    [void][TW]::PostMessageW($script:okBtn, 0xF5, [IntPtr]::Zero, [IntPtr]::Zero)
    Write-Output 'transient OK clicked'
  }
}
Start-Sleep 8

# 2) export netlist (PSpice) 0x19 -> will open save dialog; dump what appears
[void][TW]::PostMessageW($editor, 0x111, [IntPtr]0x19, [IntPtr]::Zero)
Start-Sleep 4
Write-Output 'export netlist (0x19) sent; visible windows:'
$vis = New-Object System.Collections.ArrayList
$cb2 = {
  param($h, $lp)
  [uint32]$wpid = 0
  [TW]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2 -and [TW]::IsWindowVisible($h)) {
    $c = New-Object System.Text.StringBuilder 64
    $t = New-Object System.Text.StringBuilder 128
    [void][TW]::GetClassNameW($h, $c, 64)
    [void][TW]::GetWindowTextW($h, $t, 128)
    [void]$vis.Add($c.ToString() + ' [' + $t.ToString() + ']')
  }
  return $true
}
[TW]::EnumWindows($cb2, [IntPtr]::Zero) | Out-Null
$vis | ForEach-Object { Write-Output ("  " + $_) }
