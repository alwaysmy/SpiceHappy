# Enumerate windows of tina process v2 (collect results, print after)
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WinEnum3 {
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp

$pid2 = (Get-Process -Name tina -ErrorAction SilentlyContinue | Select-Object -First 1).Id
if (-not $pid2) { Write-Output 'tina not running'; exit 1 }

$results = New-Object System.Collections.ArrayList
$cb = {
  param($h, $lp)
  [uint32]$wpid = 0
  [WinEnum3]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2) {
    $t = New-Object System.Text.StringBuilder 128
    $c = New-Object System.Text.StringBuilder 128
    [WinEnum3]::GetWindowTextW($h, $t, 128) | Out-Null
    [WinEnum3]::GetClassNameW($h, $c, 128) | Out-Null
    $vis = if ([WinEnum3]::IsWindowVisible($h)) { 'V' } else { 'H' }
    [void]$results.Add(("{0} hwnd={1} class=[{2}] title=[{3}]" -f $vis, $h, $c.ToString(), $t.ToString()))
  }
  return $true
}
[WinEnum3]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
$results | ForEach-Object { Write-Output $_ }
