# find TSchematicEditor for current tina, send transient command + OK via drives
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WDac {
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp

$pid2 = (Get-Process -Name tina | Select-Object -First 1).Id
$script:editor = [IntPtr]::Zero
$cb = {
  param($h, $lp)
  [uint32]$wpid = 0
  [WDac]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2) {
    $c = New-Object System.Text.StringBuilder 64
    [void][WDac]::GetClassNameW($h, $c, 64)
    if ($c.ToString() -eq 'TSchematicEditor') { $script:editor = $h; return $false }
  }
  return $true
}
[WDac]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
if ($script:editor -eq [IntPtr]::Zero) { Write-Output 'no editor'; exit 1 }
Write-Output ("editor: {0}" -f $script:editor)

# open transient dialog
[void][WDac]::PostMessageW($script:editor, 0x111, [IntPtr]0xAB, [IntPtr]::Zero)
Start-Sleep -Seconds 3

# find the new TTranAnalDlg, click OK
$script:dlg = [IntPtr]::Zero
$script:okBtn = [IntPtr]::Zero
$cb2 = {
  param($h, $lp)
  [uint32]$wpid = 0
  [WDac]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2) {
    $c = New-Object System.Text.StringBuilder 64
    [void][WDac]::GetClassNameW($h, $c, 64)
    if ($c.ToString() -eq 'TTranAnalDlg') { $script:dlg = $h; return $false }
  }
  return $true
}
[WDac]::EnumWindows($cb2, [IntPtr]::Zero) | Out-Null
if ($script:dlg -eq [IntPtr]::Zero) { Write-Output 'no tran dialog'; exit 1 }
Write-Output ("dialog: {0}" -f $script:dlg)

$ccb = {
  param($h, $lp)
  $c = New-Object System.Text.StringBuilder 64
  $t = New-Object System.Text.StringBuilder 64
  [void][WDac]::GetClassNameW($h, $c, 64)
  [void][WDac]::GetWindowTextW($h, $t, 64)
  if ($c.ToString() -eq 'TBitBtn' -and $t.ToString() -match '确') { $script:okBtn = $h; return $false }
  return $true
}
[WDac]::EnumChildWindows($script:dlg, $ccb, [IntPtr]::Zero) | Out-Null
if ($script:okBtn -eq [IntPtr]::Zero) { Write-Output 'no OK btn'; exit 1 }
Write-Output ("okBtn: {0}" -f $script:okBtn)
[void][WDac]::PostMessageW($script:okBtn, 0xF5, [IntPtr]::Zero, [IntPtr]::Zero)
Write-Output 'OK clicked; simulating...'
Start-Sleep -Seconds 20
Write-Output 'done waiting'
