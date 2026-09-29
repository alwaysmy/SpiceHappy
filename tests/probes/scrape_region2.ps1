# Scrape regions containing the DAC8820 body, dump whole regions
Add-Type -TypeDefinition ([System.IO.File]::ReadAllText('C:\Users\dell\AppData\Local\Temp\tina_probe\memscraper2.cs')) -Language CSharp

$tina = Get-Process -Name tina -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $tina) { Write-Output 'tina not running'; exit 1 }

$out = New-Object System.IO.StreamWriter('C:\Users\dell\AppData\Local\Temp\tina_probe\region_dump2.txt', $false, [System.Text.Encoding]::UTF8)
$script:count = 0
$cb = {
  param($addr, $region)
  $text = [System.Text.Encoding]::ASCII.GetString($region)
  $script:out.WriteLine("########## REGION hit at 0x{0:X} size={1} ##########" -f $addr, $region.Length)
  $script:out.WriteLine($text)
  $script:out.WriteLine()
  $script:count++
}
$hits = [MemScraper2]::ScrapeRegions([uint32]$tina.Id, 'SUBCKT DAC8820  IOUT R1 RCOM VREF', 5, $cb)
$out.Flush(); $out.Close()
Write-Output ("regions hit: {0}" -f $hits)
