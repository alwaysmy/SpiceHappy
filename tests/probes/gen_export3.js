// generate export3.ps1: set edit text then WM_COMMAND IDOK to dialog
const fs = require('fs');
let s = fs.readFileSync('D:/WorkDesigns/3_WorkTools/SpiceHappy/tests/probes/export2.ps1', 'utf8');
s = s.replace(/^\uFEFF/, '');
const tail = `
# 3) set filename, commit with IDOK to the dialog itself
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
[void][WX2]::SetWindowTextW($script:editHwnd, $target)
Start-Sleep -Milliseconds 600
# verify readback
$rb = New-Object System.Text.StringBuilder 256
[void][WX2]::GetWindowTextW($script:editHwnd, $rb, 256)
Write-Output ("edit now: [{0}]" -f $rb.ToString())
# IDOK = 1
[void][WX2]::PostMessageW($saveDlg, 0x111, [IntPtr]1, [IntPtr]::Zero)
Write-Output 'IDOK sent'
Start-Sleep -Seconds 4
if (Test-Path $target) {
  $f = Get-Item $target
  Write-Output ("SUCCESS: {0} ({1} bytes)" -f $f.FullName, $f.Length)
} else {
  Write-Output 'no file at target'
}
`;
s = s.replace(/# 3\) find filename edit[\s\S]*$/, tail);
fs.writeFileSync('D:/WorkDesigns/3_WorkTools/SpiceHappy/tests/probes/export3.ps1', '\uFEFF' + s, 'utf8');
console.log('export3.ps1 written');
