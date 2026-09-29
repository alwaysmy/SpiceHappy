﻿# copy curve data via clipboard: select-all-curves (0x182) then copy (0x17F) on TDFWindow
$src = @'
using System;
using System.Runtime.InteropServices;
public class WClip {
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
}
'@
Add-Type -TypeDefinition $src -Language CSharp
Add-Type -AssemblyName System.Windows.Forms

$tdf = [IntPtr]28255842
[void][WClip]::ShowWindow($tdf, 9)
[void][WClip]::SetForegroundWindow($tdf)
Start-Sleep -Milliseconds 800
[void][WClip]::PostMessageW($tdf, 0x111, [IntPtr]0x182, [IntPtr]::Zero)  # select all curves
Start-Sleep -Milliseconds 800
[void][WClip]::PostMessageW($tdf, 0x111, [IntPtr]0x17F, [IntPtr]::Zero)  # copy
Start-Sleep -Milliseconds 1500

$content = [System.Windows.Forms.Clipboard]::GetText()
if ($content) {
  Write-Output ("clipboard text: {0} chars" -f $content.Length)
  $lines = $content -split "`r?`n"
  Write-Output ("lines: {0}" -f $lines.Count)
  $lines | Select-Object -First 12 | ForEach-Object { Write-Output $_ }
} else {
  Write-Output 'clipboard empty (may contain image instead)'
  $img = [System.Windows.Forms.Clipboard]::GetImage()
  if ($img) { Write-Output ("clipboard IMAGE: {0}x{1}" -f $img.Width, $img.Height) }
}
