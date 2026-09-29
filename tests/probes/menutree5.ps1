# TINA menu tree v5: locate TSchematicEditor by class, fixed formatting
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class ME5 {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr GetMenu(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetMenuItemCount(IntPtr hMenu);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern uint GetMenuStringW(IntPtr hMenu, uint uIDItem, StringBuilder lpString, int cchMax, uint flags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr GetSubMenu(IntPtr hMenu, int nPos);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern uint GetMenuItemID(IntPtr hMenu, int nPos);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp

$pid2 = (Get-Process -Name tina -ErrorAction SilentlyContinue | Select-Object -First 1).Id
if (-not $pid2) { Write-Output 'tina not running'; exit 1 }

$script:editorHwnd = [IntPtr]::Zero
$cb = {
  param($h, $lp)
  [uint32]$wpid = 0
  [ME5]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2) {
    $c = New-Object System.Text.StringBuilder 128
    [ME5]::GetClassNameW($h, $c, 128) | Out-Null
    if ($c.ToString() -eq 'TSchematicEditor') { $script:editorHwnd = $h; return $false }
  }
  return $true
}
[ME5]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
if ($script:editorHwnd -eq [IntPtr]::Zero) { Write-Output 'no TSchematicEditor top window; trying children'; }

# also check children of all windows
if ($script:editorHwnd -eq [IntPtr]::Zero) {
  $cb2 = {
    param($h, $lp)
    [uint32]$wpid = 0
    [ME5]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
    if ($wpid -eq $pid2) {
      $ccb = {
        param($ch, $lp2)
        $c2 = New-Object System.Text.StringBuilder 128
        [ME5]::GetClassNameW($ch, $c2, 128) | Out-Null
        if ($c2.ToString() -eq 'TSchematicEditor') { $script:editorHwnd = $ch; return $false }
        return $true
      }
      [ME5]::EnumChildWindows($h, $ccb, [IntPtr]::Zero) | Out-Null
    }
    return ($script:editorHwnd -eq [IntPtr]::Zero)
  }
  [ME5]::EnumWindows($cb2, [IntPtr]::Zero) | Out-Null
}
Write-Output ("editor hwnd: {0}" -f $script:editorHwnd)
$menu = [ME5]::GetMenu($script:editorHwnd)
if ($menu -eq [IntPtr]::Zero) { Write-Output 'editor has no menu'; exit 1 }

$script:lines = New-Object System.Collections.ArrayList
function Walk([IntPtr]$m, [int]$depth) {
  if ($depth -gt 3) { return }
  $n = [ME5]::GetMenuItemCount($m)
  if ($n -le 0) { return }
  for ($i = 0; $i -lt $n; $i++) {
    $sb = New-Object System.Text.StringBuilder 256
    [ME5]::GetMenuStringW($m, [uint32]$i, $sb, 256, 0x400) | Out-Null
    $clean = ($sb.ToString() -replace '&', '') -replace "`t.*", ''
    $sub = [ME5]::GetSubMenu($m, $i)
    $pad = '  ' * $depth
    if ($sub -ne [IntPtr]::Zero) {
      [void]$script:lines.Add("$pad+ $clean")
      Walk $sub ($depth + 1)
    } else {
      $id = [ME5]::GetMenuItemID($m, $i)
      $idHex = '{0:X}' -f $id
      [void]$script:lines.Add("$pad- $clean [id=$idHex]")
    }
  }
}
Walk $menu 0
$script:lines | ForEach-Object { Write-Output $_ }
