# export v2: PostMessage flow with polling, Enter-key filename commit
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WX2 {
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool SetWindowTextW(IntPtr h, string s);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp

$tdf = [IntPtr]28255842
$target = 'C:\Users\dell\AppData\Local\Temp\tina_probe\result.txt'

# 1) trigger export-as-text (WM_COMMAND 0x177) - PostMessage, non-blocking
[void][WX2]::PostMessageW($tdf, 0x111, [IntPtr]0x177, [IntPtr]::Zero)

# 2) poll for the save dialog (max 10s)
$saveDlg = [IntPtr]::Zero
$pid2 = (Get-Process -Name tina -ErrorAction SilentlyContinue | Select-Object -First 1).Id
for ($i = 0; $i -lt 20 -and $saveDlg -eq [IntPtr]::Zero; $i++) {
  Start-Sleep -Milliseconds 500
  $cb = {
    param($h, $lp)
    [uint32]$wpid = 0
    [WX2]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
    if ($wpid -eq $pid2) {
      $c = New-Object System.Text.StringBuilder 64
      [void][WX2]::GetClassNameW($h, $c, 64)
      if ($c.ToString() -eq '#32770') { $script:saveDlg = $h; return $false }
    }
    return $true
  }
  $script:saveDlg = [IntPtr]::Zero
  [WX2]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
  $saveDlg = $script:saveDlg
}
if ($saveDlg -eq [IntPtr]::Zero) { Write-Output 'FAIL: save dialog never appeared'; exit 1 }
Write-Output ("save dialog found: {0}" -f $saveDlg)

# 3) find filename edit
$script:editHwnd = [IntPtr]::Zero
$ccb = {
  param($h, $lp)
  $c = New-Object System.Text.StringBuilder 64
  [void][WX2]::GetClassNameW($h, $c, 64)
  if ($c.ToString() -eq 'Edit') { $script:editHwnd = $h; return $false }
  return $true
}
[WX2]::EnumChildWindows($saveDlg, $ccb, [IntPtr]::Zero) | Out-Null
if ($script:editHwnd -eq [IntPtr]::Zero) { Write-Output 'FAIL: no edit'; exit 1 }

# 4) set text, then commit with Enter key on the edit (VK_RETURN = 0x0D)
[void][WX2]::SetWindowTextW($script:editHwnd, $target)
Start-Sleep -Milliseconds 400
[void][WX2]::PostMessageW($script:editHwnd, 0x100, [IntPtr]0x0D, [IntPtr]::Zero)  # WM_KEYDOWN
[void][WX2]::PostMessageW($script:editHwnd, 0x101, [IntPtr]0x0D, [IntPtr]::Zero)  # WM_KEYUP
Write-Output 'path set + enter sent'
Start-Sleep -Seconds 3

if (Test-Path $target) {
  $f = Get-Item $target
  Write-Output ("SUCCESS: {0} ({1} bytes)" -f $f.FullName, $f.Length)
} else {
  # maybe an overwrite-confirm appeared; try clicking it away
  Write-Output 'file not present yet'
}
