# Drive macro wizard: select From-file, fill lib path, Next
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WZ {
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool SetWindowTextW(IntPtr h, string s);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp
$pid2 = (Get-Process -Name tina | Select-Object -First 1).Id
$script:wiz = [IntPtr]::Zero
$cb = {
  param($h, $lp)
  [uint32]$wpid = 0
  [WZ]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2) {
    $c = New-Object System.Text.StringBuilder 64
    [void][WZ]::GetClassNameW($h, $c, 64)
    if ($c.ToString() -eq 'TfMacroWiz') { $script:wiz = $h; return $false }
  }
  return $true
}
[WZ]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
if ($script:wiz -eq [IntPtr]::Zero) { Write-Output 'no wizard'; exit 1 }
Write-Output ("wizard: {0}" -f $script:wiz)

$script:radioFile = [IntPtr]::Zero
$script:editAfterRadio = [IntPtr]::Zero
$script:nextBtn = [IntPtr]::Zero
$lastWasFileRadio = $false
$ccb = {
  param($h, $lp)
  $c = New-Object System.Text.StringBuilder 64
  $t = New-Object System.Text.StringBuilder 128
  [void][WZ]::GetClassNameW($h, $c, 64)
  [void][WZ]::GetWindowTextW($h, $t, 128)
  $cls = $c.ToString(); $txt = $t.ToString()
  if ($cls -eq 'TRadioButton' -and $txt -eq '从文件') { $script:radioFile = $h; $script:lastWasFileRadio = $true; }
  elseif ($cls -eq 'TEdit' -and $script:lastWasFileRadio -and $script:editAfterRadio -eq [IntPtr]::Zero) { $script:editAfterRadio = $h }
  if ($cls -eq 'TButton' -and $txt -like '*下一步*') { $script:nextBtn = $h }
  if ($cls -ne 'TRadioButton') { $script:lastWasFileRadio = $false }
  return $true
}
[WZ]::EnumChildWindows($script:wiz, $ccb, [IntPtr]::Zero) | Out-Null
Write-Output ("radioFile={0} edit={1} next={2}" -f $script:radioFile, $script:editAfterRadio, $script:nextBtn)

# BM_CLICK the radio (0xF5)
[void][WZ]::PostMessageW($script:radioFile, 0xF5, [IntPtr]::Zero, [IntPtr]::Zero)
Start-Sleep -Milliseconds 400
# set path in edit
[void][WZ]::SetWindowTextW($script:editAfterRadio, 'C:\Users\dell\AppData\Local\Temp\sh_trig\TL431_AVG.LIB')
Start-Sleep -Milliseconds 400
# click Next
[void][WZ]::PostMessageW($script:nextBtn, 0xF5, [IntPtr]::Zero, [IntPtr]::Zero)
Write-Output 'from-file + path + Next sent'
Start-Sleep 3
