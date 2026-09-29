# export result as text: WM_COMMAND 0x177 to TDFWindow, then drive the Save dialog
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WExp {
  [DllImport("user32.dll")] public static extern IntPtr SendMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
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
[void][WExp]::SendMessageW($tdf, 0x111, [IntPtr]0x177, [IntPtr]::Zero)
Write-Output 'sent export-as-text; waiting for Save dialog...'
Start-Sleep -Seconds 3

$pid2 = (Get-Process -Name tina -ErrorAction SilentlyContinue | Select-Object -First 1).Id
$saveDlg = [IntPtr]::Zero
$cb = {
  param($h, $lp)
  [uint32]$wpid = 0
  [WExp]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
  if ($wpid -eq $pid2) {
    $c = New-Object System.Text.StringBuilder 128
    $t = New-Object System.Text.StringBuilder 128
    [void][WExp]::GetClassNameW($h, $c, 128)
    [void][WExp]::GetWindowTextW($h, $t, 128)
    $cls = $c.ToString()
    if ($cls -eq '#32770' -or $cls -like 'T*Save*' -or $cls -like 'TFileDialog*') {
      $script:saveDlg = $h
      Write-Output ("save dialog: hwnd={0} class=[{1}] title=[{2}]" -f $h, $cls, $t.ToString())
      return $false
    }
  }
  return $true
}
[WExp]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
if ($saveDlg -eq [IntPtr]::Zero) { Write-Output 'no save dialog found'; exit 1 }

# find the filename edit (Edit class) and the save button
$editHwnd = [IntPtr]::Zero
$btnSave = [IntPtr]::Zero
$ccb = {
  param($h, $lp)
  $c = New-Object System.Text.StringBuilder 128
  $t = New-Object System.Text.StringBuilder 128
  [void][WExp]::GetClassNameW($h, $c, 128)
  [void][WExp]::GetWindowTextW($h, $t, 128)
  $cls = $c.ToString(); $txt = $t.ToString()
  if ($cls -eq 'Edit' -and $editHwnd -eq [IntPtr]::Zero) { $script:editHwnd = $h }
  if ($cls -eq 'Button' -and ($txt -match '保存' -or $txt -match "\(&S\)")) { $script:btnSave = $h }
  return $true
}
[WExp]::EnumChildWindows($saveDlg, $ccb, [IntPtr]::Zero) | Out-Null
Write-Output ("edit={0} saveBtn={1}" -f $editHwnd, $btnSave)
if ($editHwnd -eq [IntPtr]::Zero) { Write-Output 'no edit found'; exit 1 }

[void][WExp]::SetWindowTextW($editHwnd, 'C:\Users\dell\AppData\Local\Temp\tina_probe\result.txt')
Start-Sleep -Milliseconds 300
if ($btnSave -ne [IntPtr]::Zero) {
  [void][WExp]::SendMessageW($btnSave, 0xF5, [IntPtr]::Zero, [IntPtr]::Zero)
} else {
  # default button = save: send WM_COMMAND IDOK(1) to dialog
  [void][WExp]::SendMessageW($saveDlg, 0x111, [IntPtr]1, [IntPtr]::Zero)
}
Write-Output 'save clicked'
Start-Sleep -Seconds 3
Get-Item 'C:\Users\dell\AppData\Local\Temp\tina_probe\result.txt' -ErrorAction SilentlyContinue | Select-Object FullName, Length | Format-List | Out-String
