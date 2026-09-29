# fill file edit + Next, then read capture events from the live frida session
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WZ3 {
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool SetWindowTextW(IntPtr h, string s);
}
'@
Add-Type -TypeDefinition $src -Language CSharp
[void][WZ3]::SetWindowTextW([IntPtr]3148682, 'C:\Users\dell\AppData\Local\Temp\sh_trig\TL431_AVG.LIB')
Start-Sleep -Milliseconds 400
[void][WZ3]::PostMessageW([IntPtr]43717732, 0xF5, [IntPtr]::Zero, [IntPtr]::Zero)
Write-Output 'path set + Next clicked'
