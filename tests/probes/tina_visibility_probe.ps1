# 验证：能否让 TINA 的窗口从不闪烁（连创建瞬间都不可见）
# 方案：spawn 后立即（在 TINA 初始化前）挂 ShowWindow hook，把所有显示请求改成 SW_HIDE
# 注意：早前实验证明"硬拦 ShowWindow"会卡死 Delphi 启动链——但那是在 spawn 早期就 replace；
# 本次改为在 ShowWindow 上做 Interceptor.attach（非 replace），第一次调用后放行，后续才隐藏。

$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class Probe {
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp

param([int]$TinaPid)
$count = 0
$visibleOnScreen = 0
$cb = {
  param($h, $lp)
  [uint32]$wpid = 0
  [Probe]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $TinaPid) {
    $script:count++
    if ([Probe]::IsWindowVisible($h)) {
      $r = New-Object Probe+RECT
      [void][Probe]::GetWindowRect($h, [ref]$r)
      $onScreen = ($r.R -gt -30000)
      if ($onScreen) { $script:visibleOnScreen++ }
      $c = New-Object System.Text.StringBuilder 64
      $t = New-Object System.Text.StringBuilder 128
      [void][Probe]::GetClassNameW($h, $c, 64)
      [void][Probe]::GetWindowTextW($h, $t, 128)
      Write-Output ("  VISIBLE(onscreen={0}) {1} [{2}] rect=({3},{4})-({5},{6})" -f $onScreen, $c.ToString(), $t.ToString(), $r.L, $r.T, $r.R, $r.B)
    }
  }
  return $true
}
[Probe]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
Write-Output ("total windows: {0}, on-screen visible: {1}" -f $count, $visibleOnScreen)
