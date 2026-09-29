# After hooked import: check netlist editor state, enumerate its menu, drive analysis
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class NE {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr GetMenu(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetMenuItemCount(IntPtr hMenu);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern uint GetMenuStringW(IntPtr hMenu, uint uIDItem, StringBuilder lpString, int cchMax, uint flags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr GetSubMenu(IntPtr hMenu, int nPos);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern uint GetMenuItemID(IntPtr hMenu, int nPos);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp

$pid2 = (Get-Process -Name tina -ErrorAction SilentlyContinue | Select-Object -First 1).Id
if (-not $pid2) { Write-Output 'tina not running'; exit 1 }

$script:netlist = [IntPtr]::Zero
$cb = {
  param($h, $lp)
  [uint32]$wpid = 0
  [NE]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2) {
    $c = New-Object System.Text.StringBuilder 64
    [void][NE]::GetClassNameW($h, $c, 64)
    if ($c.ToString() -eq 'TNetlistEditor') { $script:netlist = $h; return $false }
  }
  return $true
}
[NE]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
if ($script:netlist -eq [IntPtr]::Zero) { Write-Output 'no TNetlistEditor'; exit 1 }
$t = New-Object System.Text.StringBuilder 256
[void][NE]::GetWindowTextW($script:netlist, $t, 256)
Write-Output ("netlist editor: {0} title=[{1}]" -f $script:netlist, $t.ToString())

$menu = [NE]::GetMenu($script:netlist)
if ($menu -eq [IntPtr]::Zero) { Write-Output 'no menu'; exit 1 }

$script:lines = New-Object System.Collections.ArrayList
function Walk([IntPtr]$m, [int]$depth) {
  if ($depth -gt 2) { return }
  $n = [NE]::GetMenuItemCount($m)
  if ($n -le 0) { return }
  for ($i = 0; $i -lt $n; $i++) {
    $sb = New-Object System.Text.StringBuilder 256
    [void][NE]::GetMenuStringW($m, [uint32]$i, $sb, 256, 0x400)
    $clean = ($sb.ToString() -replace '&', '') -replace "`t.*", ''
    $sub = [NE]::GetSubMenu($m, $i)
    $pad = '  ' * $depth
    if ($sub -ne [IntPtr]::Zero) {
      [void]$script:lines.Add("$pad+ $clean")
      Walk $sub ($depth + 1)
    } else {
      $id = [NE]::GetMenuItemID($m, $i)
      $idHex = '{0:X}' -f $id
      [void]$script:lines.Add("$pad- $clean [id=$idHex]")
    }
  }
}
Walk $menu 0
$script:lines | ForEach-Object { Write-Output $_ }
