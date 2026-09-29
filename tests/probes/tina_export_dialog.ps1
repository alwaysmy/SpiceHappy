# 导出文件对话框驱动测试：dump 控件 + 尝试 SetWindowText + 提交
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class ED {
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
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

# find 导出文件 dialog
$script:dlg = [IntPtr]::Zero
$cb = {
  param($h, $lp)
  [uint32]$wpid = 0
  [ED]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2) {
    $c = New-Object System.Text.StringBuilder 64
    $t = New-Object System.Text.StringBuilder 128
    [void][ED]::GetClassNameW($h, $c, 64)
    [void][ED]::GetWindowTextW($h, $t, 128)
    if ($c.ToString() -eq '#32770' -and $t.ToString() -like '*导出*') { $script:dlg = $h; return $false }
  }
  return $true
}
[ED]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
Write-Output ("export dialog: " + $script:dlg)
if ($script:dlg -eq [IntPtr]::Zero) { Write-Output 'not found'; exit 1 }

# dump children with class + rect + text
$rows = New-Object System.Collections.ArrayList
$ccb = {
  param($h, $lp)
  $c = New-Object System.Text.StringBuilder 64
  $t = New-Object System.Text.StringBuilder 256
  [void][ED]::GetClassNameW($h, $c, 64)
  [void][ED]::GetWindowTextW($h, $t, 256)
  [void]$rows.Add(('{0,-18} [{1}]' -f $c.ToString(), $t.ToString()))
  return $true
}
[ED]::EnumChildWindows($script:dlg, $ccb, [IntPtr]::Zero) | Out-Null
Write-Output '--- children ---'
$rows | ForEach-Object { Write-Output $_ }
