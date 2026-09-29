# send import command (0x2C) to running TINA, then dump visible windows
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class Imp {
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp

$pid2 = (Get-Process -Name tina | Select-Object -First 1).Id
$script:editor = [IntPtr]::Zero
$cb = {
  param($h, $lp)
  [uint32]$wpid = 0
  [Imp]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2) {
    $c = New-Object System.Text.StringBuilder 64
    [void][Imp]::GetClassNameW($h, $c, 64)
    if ($c.ToString() -eq 'TSchematicEditor') { $script:editor = $h; return $false }
  }
  return $true
}
[Imp]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
Write-Output ("editor: " + $script:editor)

[void][Imp]::PostMessageW($script:editor, 0x111, [IntPtr]0x2C, [IntPtr]::Zero)
Write-Output 'import cmd (0x2C) sent; waiting...'
Start-Sleep 4

$found = New-Object System.Collections.ArrayList
$cb2 = {
  param($h, $lp)
  [uint32]$wpid = 0
  [Imp]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2 -and [Imp]::IsWindowVisible($h)) {
    $c = New-Object System.Text.StringBuilder 64
    $t = New-Object System.Text.StringBuilder 128
    [void][Imp]::GetClassNameW($h, $c, 64)
    [void][Imp]::GetWindowTextW($h, $t, 128)
    [void]$found.Add($c.ToString() + ' [' + $t.ToString() + ']')
  }
  return $true
}
[Imp]::EnumWindows($cb2, [IntPtr]::Zero) | Out-Null
$found | ForEach-Object { Write-Output ("visible: " + $_) }
