// generate export5.ps1: drive the already-open Save As dialog (hwnd param)
const fs = require('fs');
const dialogHwnd = process.argv[2];
const src = `
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WX5 {
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool SetWindowTextW(IntPtr h, string s);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
Add-Type -TypeDefinition $src -Language CSharp

$saveDlg = [IntPtr]${dialogHwnd}
$target = 'C:\\Users\\dell\\AppData\\Local\\Temp\\tina_probe\\result.txt'
$script:editHwnd = [IntPtr]::Zero
$script:btnSave = [IntPtr]::Zero
$ccb = {
  param($h, $lp)
  $c = New-Object System.Text.StringBuilder 64
  $t = New-Object System.Text.StringBuilder 64
  [void][WX5]::GetClassNameW($h, $c, 64)
  [void][WX5]::GetWindowTextW($h, $t, 64)
  if ($c.ToString() -eq 'Edit' -and $script:editHwnd -eq [IntPtr]::Zero) { $script:editHwnd = $h }
  if ($c.ToString() -eq 'Button' -and $t.ToString() -match 'Save|保存') { $script:btnSave = $h }
  return $true
}
[WX5]::EnumChildWindows($saveDlg, $ccb, [IntPtr]::Zero) | Out-Null
Write-Output ("edit={0} saveBtn={1}" -f $script:editHwnd, $script:btnSave)
[void][WX5]::SetWindowTextW($script:editHwnd, $target)
Start-Sleep -Milliseconds 500
[void][WX5]::PostMessageW($script:btnSave, 0xF5, [IntPtr]::Zero, [IntPtr]::Zero)
Write-Output 'save clicked (posted)'
Start-Sleep -Seconds 4
if (Test-Path $target) {
  $f = Get-Item $target
  Write-Output ("SUCCESS: {0} ({1} bytes)" -f $f.FullName, $f.Length)
} else { Write-Output 'no file at target' }
`;
fs.writeFileSync('D:/WorkDesigns/3_WorkTools/SpiceHappy/tests/probes/export5.ps1', '\uFEFF' + src, 'utf8');
console.log('export5.ps1 written for dialog ' + dialogHwnd);
