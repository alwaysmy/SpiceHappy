# Open TINA transient analysis dialog via WM_COMMAND and dump its controls
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WMC {
  [DllImport("user32.dll")] public static extern IntPtr SendMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp

$pid2 = (Get-Process -Name tina -ErrorAction SilentlyContinue | Select-Object -First 1).Id
if (-not $pid2) { Write-Output 'tina not running'; exit 1 }

function WinInfo([IntPtr]$h) {
  $t = New-Object System.Text.StringBuilder 128
  $c = New-Object System.Text.StringBuilder 128
  [WMC]::GetWindowTextW($h, $t, 128) | Out-Null
  [WMC]::GetClassNameW($h, $c, 128) | Out-Null
  return @{ Hwnd = $h; Class = $c.ToString(); Title = $t.ToString() }
}

# snapshot top-level windows before
$before = New-Object System.Collections.ArrayList
$cb0 = {
  param($h, $lp)
  [uint32]$wpid = 0
  [WMC]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2) { [void]$before.Add($h) }
  return $true
}
[WMC]::EnumWindows($cb0, [IntPtr]::Zero) | Out-Null

# find editor window class TSchematicEditor
$editor = [IntPtr]::Zero
foreach ($h in $before) {
  $i = WinInfo $h
  if ($i.Class -eq 'TSchematicEditor') { $editor = $h; break }
}
if ($editor -eq [IntPtr]::Zero) { Write-Output 'no editor window'; exit 1 }
Write-Output ("editor: {0}" -f $editor)

# WM_COMMAND = 0x111, send transient analysis command (id 0xAB)
[WMC]::SendMessageW($editor, 0x111, [IntPtr]0xAB, [IntPtr]::Zero) | Out-Null
Start-Sleep -Seconds 3

# snapshot after, find new visible windows (the dialog)
$after = New-Object System.Collections.ArrayList
$cb1 = {
  param($h, $lp)
  [uint32]$wpid = 0
  [WMC]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2) { [void]$after.Add($h) }
  return $true
}
[WMC]::EnumWindows($cb1, [IntPtr]::Zero) | Out-Null

foreach ($h in $after) {
  if ($before -notcontains $h) {
    $i = WinInfo $h
    if ($i.Title -or $i.Class -match '^T') {
      Write-Output ("NEW TOP: hwnd={0} class=[{1}] title=[{2}]" -f $i.Hwnd, $i.Class, $i.Title)
      # enumerate children (controls)
      $ctrls = New-Object System.Collections.ArrayList
      $ccb = {
        param($ch, $lp2)
        $ci = WinInfo $ch
        [void]$ctrls.Add(("    child class=[{0}] title=[{1}]" -f $ci.Class, $ci.Title))
        return $true
      }
      [WMC]::EnumChildWindows($h, $ccb, [IntPtr]::Zero) | Out-Null
      $ctrls | ForEach-Object { Write-Output $_ }
    }
  }
}
