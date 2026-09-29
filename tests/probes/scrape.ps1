# Scrape TINA memory for decrypted library text
Add-Type -TypeDefinition ([System.IO.File]::ReadAllText('C:\Users\dell\AppData\Local\Temp\tina_probe\memscraper.cs')) -Language CSharp

$tina = Get-Process -Name tina -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $tina) { Write-Output 'tina not running'; exit 1 }
Write-Output ("scraping pid {0}..." -f $tina.Id)

$hits = 0
$out = New-Object System.IO.StreamWriter('C:\Users\dell\AppData\Local\Temp\tina_probe\scrape_out.txt', $false, [System.Text.Encoding]::UTF8)
$cb = {
  param($addr, $buf, $off, $len)
  $text = [System.Text.Encoding]::ASCII.GetString($buf, $off, $len)
  $script:out.WriteLine("=== hit at 0x{0:X} ===" -f $addr)
  $script:out.WriteLine($text)
  $script:out.WriteLine("")
  $script:hits++
}
$hits = [MemScraper]::Scrape([uint32]$tina.Id, 'SUBCKT ADC161S626', 'SUBCKT ADC161S626', 5, $cb)
$out.Flush(); $out.Close()
Write-Output ("hits: {0}, output: scrape_out.txt" -f $hits)
