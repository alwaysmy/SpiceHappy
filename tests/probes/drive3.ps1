# drive v3: set end time, OK, wait, find chart window
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WDrive3 {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool SetWindowTextW(IntPtr h, string s);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp

$okBtn = [IntPtr]13836768
$endEdit = [IntPtr]918500

[void][WDrive3]::SetWindowTextW($endEdit, '5m')
Start-Sleep -Milliseconds 300
# read back to confirm
$rb = New-Object System.Text.StringBuilder 64
[void][WDrive3]::GetWindowTextW($endEdit, $rb, 64)
Write-Output ("endTime now: [{0}]" -f $rb.ToString())

[void][WDrive3]::SendMessageW($okBtn, 0xF5, [IntPtr]::Zero, [IntPtr]::Zero)
Write-Output 'OK clicked; waiting for simulation...'
Start-Sleep -Seconds 15

$pid2 = (Get-Process -Name tina -ErrorAction SilentlyContinue | Select-Object -First 1).Id
$res = New-Object System.Collections.ArrayList
$cb = {
  param($h, $lp)
  [uint32]$wpid = 0
  [WDrive3]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2) {
    $t = New-Object System.Text.StringBuilder 128
    $c = New-Object System.Text.StringBuilder 128
    [void][WDrive3]::GetWindowTextW($h, $t, 128)
    [void][WDrive3]::GetClassNameW($h, $c, 128)
    $title = $t.ToString()
    if ($title -and $title -ne 'TINA') { [void]$res.Add(("{0} class=[{1}] title=[{2}]" -f $h, $c.ToString(), $title)) }
  }
  return $true
}
[WDrive3]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
$res | ForEach-Object { Write-Output $_ }
