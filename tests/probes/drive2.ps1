# drive v2 with diagnostics
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WDrive2 {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool SetWindowTextW(IntPtr h, string s);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp

$dlg = [IntPtr]1246350
$script:endEdit = [IntPtr]::Zero
$script:okBtn = [IntPtr]::Zero
$script:diag = New-Object System.Collections.ArrayList
$cb = {
  param($h, $lp)
  $t = New-Object System.Text.StringBuilder 128
  $c = New-Object System.Text.StringBuilder 128
  [void][WDrive2]::GetWindowTextW($h, $t, 128)
  [void][WDrive2]::GetClassNameW($h, $c, 128)
  $cls = $c.ToString(); $txt = $t.ToString()
  if ($cls -like 'TBitBtn*') { [void]$script:diag.Add("BitBtn hwnd=$h text=[$txt] len=$($txt.Length) codes=$(( [int[]][char[]]$txt | ForEach-Object { '{0:X4}' -f $_ }) -join ' ')") }
  if ($cls -eq 'TFloatEdit' -and $txt -eq '10m') { $script:endEdit = $h }
  if ($cls -like 'TBitBtn*' -and $txt -match '确') { $script:okBtn = $h }
  return $true
}
[WDrive2]::EnumChildWindows($dlg, $cb, [IntPtr]::Zero) | Out-Null
$script:diag | ForEach-Object { Write-Output $_ }
Write-Output ("endEdit={0} okBtn={1}" -f $script:endEdit, $script:okBtn)
