# 枚举所有可能改变窗口位置的 API —— 找出我漏掉的那条路径
# 思路：在 TINA 运行时，对编辑器窗口的 rect 做高频采样（5ms），
# 同时在 Frida 里 hook 所有"可能移动窗口"的 API，看哪一条在时间上对应位置变化。
APIS = '''
'use strict';
const user32 = Process.getModuleByName('user32.dll');
const names = [
  'SetWindowPos', 'MoveWindow', 'DeferWindowPos', 'SetWindowPlacement',
  'ShowWindow', 'ShowWindowAsync', 'SetWindowLongW', 'SetWindowLongA',
  'SetWindowLongPtrW', 'SetWindowLongPtrA', 'CreateWindowExW', 'CreateWindowExA',
  'NtUserSetWindowPos', 'NtUserMoveWindow', 'NtUserShowWindow',
  'SetWindowPos', 'SetWindowRect', 'SetWindowBand'
];
const seen = {};
for (const n of names) {
  try {
    const p = user32.getExportByName(n);
    if (!p) { seen[n] = 'absent'; continue; }
    Interceptor.attach(p, { onEnter: function (args) {
      send({ type: 'api', name: n, a0: args[0].toString(), ts: Date.now() });
    }});
    seen[n] = 'hooked';
  } catch (e) { seen[n] = 'fail:' + String(e).slice(0, 40); }
}
// win32u.dll 里的低级路径
try {
  const win32u = Process.getModuleByName('win32u.dll');
  for (const n of ['NtUserSetWindowPos', 'NtUserMoveWindow', 'NtUserShowWindow', 'NtUserSetWindowPlacement']) {
    try {
      const p = win32u.getExportByName(n);
      if (p) {
        Interceptor.attach(p, { onEnter: function (args) {
          send({ type: 'api-win32u', name: n, a0: args[0].toString(), ts: Date.now() });
        }});
        seen['win32u.' + n] = 'hooked';
      }
    } catch (e) {}
  }
} catch (e) { seen['win32u'] = 'module-absent'; }
send({ type: 'enumerated', seen });
'''
import frida, time, subprocess, os, json, ctypes, ctypes.wintypes as wt

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\dac8820.tsc'
user32 = ctypes.windll.user32

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)
device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
script = session.create_script(APIS)
events = []
def on_msg(m, d):
    if m.get('type') == 'send':
        p = m['payload']
        if p.get('type') == 'enumerated':
            print('[i] hook 状态:', json.dumps(p['seen'], indent=None)[:400], flush=True)
        else:
            events.append(p)
script.on('message', on_msg)
script.load()
device.resume(pid)

# 5ms 高频采样编辑器窗口位置，记录每次变化
last_rect = None
changes = []
t0 = time.time()
while time.time() - t0 < 12:
    rows = []
    def cb(h, lp):
        p = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(p))
        if p.value == pid:
            buf = ctypes.create_unicode_buffer(64)
            user32.GetClassNameW(h, buf, 64)
            if buf.value == 'TSchematicEditor':
                r = wt.RECT()
                user32.GetWindowRect(h, ctypes.byref(r))
                rows.append((r.left, r.top, r.right, r.bottom))
        return True
    user32.EnumWindows(ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)(cb), 0)
    if rows:
        rect = rows[0]
        if rect != last_rect:
            changes.append((round((time.time() - t0) * 1000), rect))
            last_rect = rect
    time.sleep(0.005)

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
session.detach()

print(f'\n[i] 编辑器窗口 rect 变化序列（{len(changes)} 次）:', flush=True)
for ms, rect in changes[:12]:
    print(f'    t={ms}ms rect={rect}', flush=True)

print(f'\n[i] 被 hook 的 API 调用（前 20 条，含时间戳）:', flush=True)
for e in events[:20]:
    print(f"    {e.get('name')} a0={e.get('a0')}", flush=True)
