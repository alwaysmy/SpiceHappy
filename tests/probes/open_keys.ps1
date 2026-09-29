# drive Open dialog via real keyboard events (SendInput through SendKeys):
# focus edit, type path, press Enter
Add-Type -AssemblyName System.Windows.Forms
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class OF2 {
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp

$pid2 = (Get-Process -Name tina | Select-Object -First 1).Id
$script:dlg = [IntPtr]::Zero
$cb = {
  param($h, $lp)
  [uint32]$wpid = 0
  [OF2]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2) {
    $c = New-Object System.Text.StringBuilder 64
    $t = New-Object System.Text.StringBuilder 128
    [void][OF2]::GetClassNameW($h, $c, 64)
    [void][OF2]::GetWindowTextW($h, $t, 128)
    if ($c.ToString() -eq '#32770' -and $t.ToString() -like 'Open File*' -and [OF2]::IsWindowVisible($h)) { $script:dlg = $h; return $false }
  }
  return $true
}
[OF2]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
if ($script:dlg -eq [IntPtr]::Zero) { Write-Output 'no open dialog'; exit 1 }
Write-Output ("dialog: " + $script:dlg)

# focus the dialog, then the edit control
[void][OF2]::SetForegroundWindow($script:dlg)
Start-Sleep -Milliseconds 400
$script:edit = [IntPtr]::Zero
$ccb = {
  param($h, $lp)
  $c = New-Object System.Text.StringBuilder 64
  [void][OF2]::GetClassNameW($h, $c, 64)
  if ($c.ToString() -eq 'Edit') { $script:edit = $h; return $false }
  return $true
}
[OF2]::EnumChildWindows($script:dlg, $ccb, [IntPtr]::Zero) | Out-Null
[void][OF2]::SetFocus($script:edit)
Start-Sleep -Milliseconds 300

# send the path as keystrokes + Enter
[System.Windows.Forms.SendKeys]::SendWait('C:\Users\dell\AppData\Local\Temp\tina_probe\trigger_tl431.cir')
Start-Sleep -Milliseconds 500
[System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
Write-Output 'path typed + enter'
Start-Sleep 5
