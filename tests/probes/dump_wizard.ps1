# Dump TfMacroWiz controls (running TINA still has it open? wizard was killed; reopen)
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class MW {
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp
$pid2 = (Get-Process -Name tina -ErrorAction SilentlyContinue | Select-Object -First 1).Id
if (-not $pid2) { Write-Output 'tina not running'; exit 1 }
$script:wiz = [IntPtr]::Zero
$cb = {
  param($h, $lp)
  [uint32]$wpid = 0
  [MW]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2) {
    $c = New-Object System.Text.StringBuilder 64
    [void][MW]::GetClassNameW($h, $c, 64)
    if ($c.ToString() -eq 'TfMacroWiz') { $script:wiz = $h; return $false }
  }
  return $true
}
[MW]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
if ($script:wiz -eq [IntPtr]::Zero) { Write-Output 'no wizard window'; exit 1 }
Write-Output ("wizard: {0}" -f $script:wiz)
$rows = New-Object System.Collections.ArrayList
$ccb = {
  param($h, $lp)
  $c = New-Object System.Text.StringBuilder 64
  $t = New-Object System.Text.StringBuilder 128
  [void][MW]::GetClassNameW($h, $c, 64)
  [void][MW]::GetWindowTextW($h, $t, 128)
  $vis = if ([MW]::IsWindowVisible($h)) { 'V' } else { 'H' }
  [void]$rows.Add(("{0} {1,-18} [{2}]" -f $vis, $c.ToString(), $t.ToString()))
  return $true
}
[MW]::EnumChildWindows($script:wiz, $ccb, [IntPtr]::Zero) | Out-Null
$rows | ForEach-Object { Write-Output $_ }
