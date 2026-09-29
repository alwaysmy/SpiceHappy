# drive the save dialog: set path, click save
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WSave {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool SetWindowTextW(IntPtr h, string s);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr lp);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp

$saveDlg = [IntPtr]5576780
$script:editHwnd = [IntPtr]::Zero
$script:btnSave = [IntPtr]::Zero
$ccb = {
  param($h, $lp)
  $c = New-Object System.Text.StringBuilder 128
  $t = New-Object System.Text.StringBuilder 128
  [void][WSave]::GetClassNameW($h, $c, 128)
  [void][WSave]::GetWindowTextW($h, $t, 128)
  $cls = $c.ToString(); $txt = $t.ToString()
  if ($cls -eq 'Edit' -and $script:editHwnd -eq [IntPtr]::Zero) { $script:editHwnd = $h }
  if ($cls -eq 'Button' -and $txt -match 'Save|保存') { $script:btnSave = $h }
  return $true
}
[WSave]::EnumChildWindows($saveDlg, $ccb, [IntPtr]::Zero) | Out-Null
Write-Output ("edit={0} saveBtn={1}" -f $script:editHwnd, $script:btnSave)
[void][WSave]::SetWindowTextW($script:editHwnd, 'C:\Users\dell\AppData\Local\Temp\tina_probe\result.txt')
Start-Sleep -Milliseconds 400
if ($script:btnSave -ne [IntPtr]::Zero) {
  [void][WSave]::SendMessageW($script:btnSave, 0xF5, [IntPtr]::Zero, [IntPtr]::Zero)
  Write-Output 'save clicked'
} else {
  Write-Output 'save button not found'
}
