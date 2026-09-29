# Enumerate all windows of the tina process (classes + titles)
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WinEnum2 {
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr lp);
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

$dump = {
  param($h)
  $t = New-Object System.Text.StringBuilder 128
  $c = New-Object System.Text.StringBuilder 128
  [WinEnum2]::GetWindowTextW($h, $t, 128) | Out-Null
  [WinEnum2]::GetClassNameW($h, $c, 128) | Out-Null
  $vis = if ([WinEnum2]::IsWindowVisible($h)) { 'V' } else { 'H' }
  Write-Output ("{0} hwnd={1} class=[{2}] title=[{3}]" -f $vis, $h, $c.ToString(), $t.ToString())
}

$cb = {
  param($h, $lp)
  [uint32]$wpid = 0
  [WinEnum2]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2) { & $script:dump $h }
  return $true
}
[WinEnum2]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
