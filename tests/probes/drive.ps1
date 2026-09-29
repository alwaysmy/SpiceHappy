# POC: set transient end time, click OK, watch for result chart window
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WDrive {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool SetWindowTextW(IntPtr h, string s);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp

$dlg = [IntPtr]1246350
$endTimeEdit = [IntPtr]::Zero
$okBtn = [IntPtr]::Zero
$cb = {
  param($h, $lp)
  $t = New-Object System.Text.StringBuilder 128
  $c = New-Object System.Text.StringBuilder 128
  [WDrive]::GetWindowTextW($h, $t, 128) | Out-Null
  [WDrive]::GetClassNameW($h, $c, 128) | Out-Null
  if ($c.ToString() -eq 'TFloatEdit' -and $t.ToString() -eq '10m') { $script:endTimeEdit = $h }
  if ($c.ToString() -eq 'TBitBtn' -and $t.ToString() -eq '确定') { $script:okBtn = $h }
  return $true
}
[WDrive]::EnumChildWindows($dlg, $cb, [IntPtr]::Zero) | Out-Null
Write-Output ("endEdit={0} okBtn={1}" -f $endTimeEdit, $okBtn)
if ($endTimeEdit -eq [IntPtr]::Zero -or $okBtn -eq [IntPtr]::Zero) { Write-Output 'controls not found'; exit 1 }

# set end time to 5m and click OK
[WDrive]::SetWindowTextW($endTimeEdit, '5m') | Out-Null
Start-Sleep -Milliseconds 300
# BM_CLICK = 0xF5
[WDrive]::SendMessageW($okBtn, 0xF5, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
Write-Output 'clicked OK, waiting for simulation...'
Start-Sleep -Seconds 12

# look for result windows
$pid2 = (Get-Process -Name tina -ErrorAction SilentlyContinue | Select-Object -First 1).Id
$res = New-Object System.Collections.ArrayList
$cb2 = {
  param($h, $lp)
  [uint32]$wpid = 0
  [WDrive]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2) {
    $t = New-Object System.Text.StringBuilder 128
    $c = New-Object System.Text.StringBuilder 128
    [WDrive]::GetWindowTextW($h, $t, 128) | Out-Null
    [WDrive]::GetClassNameW($h, $c, 128) | Out-Null
    $title = $t.ToString()
    if ($title -and $title -ne 'TINA') {
      [void]$res.Add(("{0} class=[{1}] title=[{2}]" -f $h, $c.ToString(), $title))
    }
  }
  return $true
}
[WDrive]::EnumWindows($cb2, [IntPtr]::Zero) | Out-Null
$res | ForEach-Object { Write-Output $_ }
