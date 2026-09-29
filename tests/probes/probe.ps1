# TINA-TI command-line probe: launch with candidate flags, observe behavior
$tina = 'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
$dir = 'C:\Users\dell\AppData\Local\Temp\tina_probe'
$flags = @('', '/run', '-run', '/b', '/a', '/r', '/n', '/x', '/p')

foreach ($f in $flags) {
  # clean snapshot
  Get-Process -Name tina -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 800
  $before = @(Get-ChildItem $dir -File | Select-Object -ExpandProperty Name)
  $argList = if ($f) { "test.tsc $f" } else { 'test.tsc' }
  $p = Start-Process -FilePath $tina -ArgumentList $argList -WorkingDirectory $dir -PassThru
  Start-Sleep -Seconds 9
  $p.Refresh()
  $exited = $p.HasExited
  $title = if (-not $exited) { $p.MainWindowTitle } else { "(exited code $($p.ExitCode))" }
  Start-Sleep -Milliseconds 500
  $after = @(Get-ChildItem $dir -File | Select-Object -ExpandProperty Name)
  $newFiles = @(Compare-Object $before $after | Where-Object SideIndicator -eq '=>' | Select-Object -ExpandProperty InputObject)
  Write-Output ("ARGS=[{0}] exited={1} title=[{2}] newFiles=[{3}]" -f $argList, $exited, $title, ($newFiles -join ','))
}
Get-Process -Name tina -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
