# read error dialog text
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class RD2 {
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp
$rows = New-Object System.Collections.ArrayList
$cb = {
  param($h, $lp)
  $t = New-Object System.Text.StringBuilder 512
  [void][RD2]::GetWindowTextW($h, $t, 512)
  if ($t.ToString().Trim().Length -gt 0) { [void]$rows.Add($t.ToString()) }
  return $true
}
[RD2]::EnumChildWindows([IntPtr]22292340, $cb, [IntPtr]::Zero) | Out-Null
$rows | ForEach-Object { Write-Output ("text: " + $_) }
