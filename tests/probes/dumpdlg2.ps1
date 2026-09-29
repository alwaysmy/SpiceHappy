# Dump controls of the transient analysis dialog (TTranAnalDlg)
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WD {
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp

$dlg$dlg = [IntPtr]5642316
$rows = New-Object System.Collections.ArrayList
$cb = {
  param($h, $lp)
  $t = New-Object System.Text.StringBuilder 128
  $c = New-Object System.Text.StringBuilder 128
  [WD]::GetWindowTextW($h, $t, 128) | Out-Null
  [WD]::GetClassNameW($h, $c, 128) | Out-Null
  $r = New-Object WD+RECT
  [WD]::GetWindowRect($h, [ref]$r) | Out-Null
  [void]$rows.Add(("{0,-22} rect=({1},{2},{3},{4}) text=[{5}]" -f $c.ToString(), $r.L, $r.T, $r.R, $r.B, $t.ToString()))
  return $true
}
[WD]::EnumChildWindows($dlg, $cb, [IntPtr]::Zero) | Out-Null
$rows | ForEach-Object { Write-Output $_ }
