// generate exportdump.ps1 from export2.ps1 with a full-control-tree dump tail
const fs = require('fs');
let s = fs.readFileSync('D:/WorkDesigns/3_WorkTools/SpiceHappy/tests/probes/export2.ps1', 'utf8');
s = s.replace(/^\uFEFF/, '');
const tail = `
# 3) dump full control tree of save dialog
$script:rows = New-Object System.Collections.ArrayList
$ccb = {
  param($h, $lp)
  $c = New-Object System.Text.StringBuilder 64
  $t = New-Object System.Text.StringBuilder 64
  [void][WX2]::GetClassNameW($h, $c, 64)
  [void][WX2]::GetWindowTextW($h, $t, 64)
  [void]$script:rows.Add(('{0,-22} text=[{1}]' -f $c.ToString(), $t.ToString()))
  return $true
}
[WX2]::EnumChildWindows($saveDlg, $ccb, [IntPtr]::Zero) | Out-Null
$script:rows | ForEach-Object { Write-Output $_ }
`;
s = s.replace(/# 3\) find filename edit[\s\S]*$/, tail);
fs.writeFileSync('D:/WorkDesigns/3_WorkTools/SpiceHappy/tests/probes/exportdump.ps1', '\uFEFF' + s, 'utf8');
console.log('exportdump.ps1 written');
