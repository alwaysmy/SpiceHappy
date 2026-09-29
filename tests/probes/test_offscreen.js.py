# 验证：窗口创建即移出（无闪现）
import frida, time, subprocess, os, ctypes, ctypes.wintypes as wt
TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\dac8820.tsc'
HERE = r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tools\tina-run'
user32 = ctypes.windll.user32

def onscreen_windows(pid):
    rows = []
    def cb(h, lp):
        p = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(p))
        if p.value == pid and user32.IsWindowVisible(h):
            r = wt.RECT()
            user32.GetWindowRect(h, ctypes.byref(r))
            if r.right > -25000:  # 屏幕上（非 -32000 区域）
                b = ctypes.create_unicode_buffer(64)
                user32.GetClassNameW(h, b, 64)
                rows.append(f'{b.value}@({r.left},{r.top})')
        return True
    user32.EnumWindows(ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)(cb), 0)
    return rows

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)
device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
src = open(os.path.join(HERE, 'tina_offscreen.js'), encoding='utf-8').read()
s = session.create_script(src)
msgs = []
s.on('message', lambda m, d: msgs.append(m.get('payload')) if m.get('type') == 'send' else None)
s.load()
device.resume(pid)

# 高频采样（每 100ms）抓闪现
flash = []
for i in range(200):
    time.sleep(0.1)
    onscreen = onscreen_windows(pid)
    if onscreen:
        flash.append((round(i * 0.1, 1), onscreen))
    if any('SchematicEditor' in str(m) for m in msgs if isinstance(m, dict)):
        if i > 40:
            break

print(f'[i] hook 消息: {[m.get("cls") or m.get("type") for m in msgs if isinstance(m, dict)][:8]}', flush=True)
print(f'[i] 屏幕上出现的采样点: {len(flash)}', flush=True)
for t, w in flash[:5]:
    print(f'    t={t}s {w}', flush=True)
print('[+] 无闪现' if not flash else '[!] 仍有闪现', flush=True)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
session.detach()
