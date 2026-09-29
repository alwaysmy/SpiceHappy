# TINA menu tree enumeration v2 (correct Unicode marshaling)
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public class MenuEnum2 {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr GetMenu(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetMenuItemCount(IntPtr hMenu);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern uint GetMenuStringW(IntPtr hMenu, uint uIDItem, StringBuilder lpString, int cchMax, uint flags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr GetSubMenu(IntPtr hMenu, int nPos);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern uint GetMenuItemID(IntPtr hMenu, int nPos);
}

public class WinEnum {
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp

$pid2 = (Get-Process -Name tina -ErrorAction SilentlyContinue | Select-Object -First 1).Id
if (-not $pid2) { Write-Output 'tina not running'; exit 1 }

# find the main visible window of the tina process
$mainHwnd = [IntPtr]::Zero
$cb = {
  param($h, $lp)
  [uint32]$wpid = 0
  [WinEnum]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2 -and [WinEnum]::IsWindowVisible($h)) {
    $t = New-Object System.Text.StringBuilder 256
    [WinEnum]::GetWindowTextW($h, $t, 256) | Out-Null
    if ($t.ToString() -eq 'TINA') { $script:mainHwnd = $h; return $false }
  }
  return $true
}
[WinEnum]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
if ($mainHwnd -eq [IntPtr]::Zero) { Write-Output 'window not found'; exit 1 }
Write-Output "hwnd: $mainHwnd"

$menu = [MenuEnum2]::GetMenu([IntPtr]9377002)
if ($menu -eq [IntPtr]::Zero) { Write-Output "no menu on editor"; $menu2 = [MenuEnum2]::GetMenu([IntPtr]9377000); if ($menu2 -eq [IntPtr]::Zero) { Write-Output "no menu on editor2"; exit 1 } else { $menu = $menu2 } }

function Walk([IntPtr]$m, [int]$depth) {
  if ($depth -gt 3) { return }
  $n = [MenuEnum2]::GetMenuItemCount($m)
  if ($n -le 0) { return }
  for ($i = 0; $i -lt $n; $i++) {
    $sb = New-Object System.Text.StringBuilder 256
    [MenuEnum2]::GetMenuStringW($m, [uint32]$i, $sb, 256, 0x400) | Out-Null
    $clean = ($sb.ToString() -replace '&', '') -replace "`t.*", ''
    $sub = [MenuEnum2]::GetSubMenu($m, $i)
    $pad = '  ' * $depth
    if ($sub -ne [IntPtr]::Zero) {
      Write-Output "$pad+ $clean"
      Walk $sub ($depth + 1)
    } else {
      $id = [MenuEnum2]::GetMenuItemID($m, $i)
      Write-Output "$pad- $clean [id=0x{0:X}]" -f $id
    }
  }
}
Walk $menu 0
