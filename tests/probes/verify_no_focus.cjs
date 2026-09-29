// 用户视角验证：TINA 运行时，前台窗口是否被抢走、屏幕上是否有 TINA 窗口
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');

function getForegroundAndTinaWindows() {
  const ps = `
Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class V {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L,T,R,B; }
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
}
'@
$fg = [V]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 256
[void][V]::GetWindowTextW($fg, $sb, 256)
Write-Output ('FOREGROUND=' + $sb.ToString())
$rows = New-Object System.Collections.ArrayList
$cb = { param($h, $lp)
  if ([V]::IsWindowVisible($h)) {
    $c = New-Object System.Text.StringBuilder 64
    [void][V]::GetClassNameW($h, $c, 64)
    if ($c.ToString() -like 'T*' -or $c.ToString() -eq '#32770') {
      $r = New-Object V+RECT
      [void][V]::GetWindowRect($h, [ref]$r)
      [void]$rows.Add(('WINDOW class=' + $c.ToString() + ' rect=(' + $r.L + ',' + $r.T + ')'))
    }
  }
  return $true
}
[V]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
$rows | ForEach-Object { Write-Output $_ }
`;
  const out = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
  return out.trim().split(/\r?\n/);
}

console.log('--- 运行前 ---');
const before = getForegroundAndTinaWindows();
console.log(before.join('\n'));

// 启动 tina-run（后台）
const child = spawn('.venv-frida/Scripts/python.exe', [
  'tools/tina-run/tina_run.py',
  '--tsc', 'C:\Users\dell\AppData\Local\Temp\tina_probe\dac8820.tsc',
  '--export', 'D:\WorkDesigns\3_WorkTools\SpiceHappy\decrypted-tina\focus_test.cir',
  '--analysis', 'none', '--quiet',
], { stdio: 'pipe' });

let peak = [];
const sampler = setInterval(() => {
  const rows = getForegroundAndTinaWindows();
  peak.push(rows);
}, 1500);

child.on('close', (code) => {
  clearInterval(sampler);
  console.log('\n--- 运行中采样（每 1.5s）---');
  let sawTinaWindow = false;
  let focusStolen = false;
  for (const snap of peak) {
    const fg = snap.find((l) => l.startsWith('FOREGROUND='));
    const wins = snap.filter((l) => l.startsWith('WINDOW'));
    for (const w of wins) if (/(TApplication|TSchematicEditor|TSplash|#32770)/.test(w) && !w.includes('rect=(-32000')) {
      sawTinaWindow = true;
    }
    if (fg && /TINA|DesignSoft/.test(fg)) focusStolen = true;
  }
  console.log(`采样 ${peak.length} 次`);
  console.log(`屏幕上有 TINA 窗口（非 -32000）: ${sawTinaWindow ? '有 ✗' : '无 ✓'}`);
  console.log(`前台焦点被 TINA 抢走: ${focusStolen ? '有 ✗' : '无 ✓'}`);
  console.log(`导出成功: ${fs.existsSync('D:\WorkDesigns\3_WorkTools\SpiceHappy\decrypted-tina\focus_test.cir') ? '是 ✓' : '否 ✗'} (exit=${code})`);
});
