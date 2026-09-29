# click 从文件 radio, verify check state, dump all edits with rects
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WZ2 {
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp
$pid2 = (Get-Process -Name tina | Select-Object -First 1).Id
$script:wiz = [IntPtr]::Zero
$cb = {
  param($h, $lp)
  [uint32]$wpid = 0
  [WZ2]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2) {
    $c = New-Object System.Text.StringBuilder 64
    [void][WZ2]::GetClassNameW($h, $c, 64)
    if ($c.ToString() -eq 'TfMacroWiz') { $script:wiz = $h; return $false }
  }
  return $true
}
[WZ2]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
if ($script:wiz -eq [IntPtr]::Zero) { Write-Output 'no wizard'; exit 1 }

# collect all radios + edits with rects
$items = New-Object System.Collections.ArrayList
$ccb = {
  param($h, $lp)
  $c = New-Object System.Text.StringBuilder 64
  $t = New-Object System.Text.StringBuilder 128
  [void][WZ2]::GetClassNameW($h, $c, 64)
  [void][WZ2]::GetWindowTextW($h, $t, 128)
  $r = New-Object WZ2+RECT
  [void][WZ2]::GetWindowRect($h, [ref]$r)
  if ($c.ToString() -in @('TRadioButton','TEdit')) {
    [void]$items.Add(@{ H = $h; Cls = $c.ToString(); Txt = $t.ToString(); L = $r.L; T = $r.T })
  }
  return $true
}
[WZ2]::EnumChildWindows($script:wiz, $ccb, [IntPtr]::Zero) | Out-Null
foreach ($it in $items) {
  $chk = '?'
  if ($it.Cls -eq 'TRadioButton') {
    $state = [WZ2]::SendMessageW($it.H, 0xF0, [IntPtr]::Zero, [IntPtr]::Zero)  # BM_GETCHECK
    $chk = if ($state.ToInt64() -ne 0) { 'CHECKED' } else { 'off' }
  }
  Write-Output ("{0} [{1}] hwnd={2} rect=({3},{4}) {5}" -f $it.Cls, $it.Txt, $it.H, $it.L, $it.T, $chk)
}
