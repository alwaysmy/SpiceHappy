# drive the Open File dialog: set path, press Enter, watch for decrypt of TL431
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class ODrv {
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool SetWindowTextW(IntPtr h, string s);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp

$pid2 = (Get-Process -Name tina | Select-Object -First 1).Id
$script:dlg = [IntPtr]::Zero
$cb = {
  param($h, $lp)
  [uint32]$wpid = 0
  [ODrv]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2) {
    $c = New-Object System.Text.StringBuilder 64
    $t = New-Object System.Text.StringBuilder 128
    [void][ODrv]::GetClassNameW($h, $c, 64)
    [void][ODrv]::GetWindowTextW($h, $t, 128)
    if ($c.ToString() -eq '#32770' -and $t.ToString() -like 'Open File*') { $script:dlg = $h; return $false }
  }
  return $true
}
[ODrv]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
Write-Output ("open dialog: " + $script:dlg)

# find the edit control inside (ComboBox edit)
$script:edit = [IntPtr]::Zero
$ccb = {
  param($h, $lp)
  $c = New-Object System.Text.StringBuilder 64
  [void][ODrv]::GetClassNameW($h, $c, 64)
  if ($c.ToString() -eq 'Edit') { $script:edit = $h; return $false }
  return $true
}
[ODrv]::EnumChildWindows($script:dlg, $ccb, [IntPtr]::Zero) | Out-Null
Write-Output ("edit: " + $script:edit)

[void][ODrv]::SetWindowTextW($script:edit, 'C:\Users\dell\AppData\Local\Temp\tina_probe\trigger_tl431.cir')
Start-Sleep -Milliseconds 500
# IDOK = 1
[void][ODrv]::PostMessageW($script:dlg, 0x111, [IntPtr]1, [IntPtr]::Zero)
Write-Output 'IDOK sent'
Start-Sleep 5
