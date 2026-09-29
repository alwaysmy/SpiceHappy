# Send Compile (0x187) to the netlist editor with loaded TL431 cir, then scan memory
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class Comp {
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp
$pid2 = (Get-Process -Name tina | Select-Object -First 1).Id
$script:netlist = [IntPtr]::Zero
$cb = {
  param($h, $lp)
  [uint32]$wpid = 0
  [Comp]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2) {
    $c = New-Object System.Text.StringBuilder 64
    [void][Comp]::GetClassNameW($h, $c, 64)
    if ($c.ToString() -eq 'TNetlistEditor') { $script:netlist = $h; return $false }
  }
  return $true
}
[Comp]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
Write-Output ("netlist editor: " + $script:netlist)
[void][Comp]::PostMessageW($script:netlist, 0x111, [IntPtr]0x187, [IntPtr]::Zero)
Write-Output 'Compile (0x187) sent'
