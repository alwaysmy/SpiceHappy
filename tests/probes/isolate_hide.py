# 对照实验：hide hook + 只有轮询捕获（不含 RtlFreeHeap hook）
import frida, time, ctypes, ctypes.wintypes as wt, subprocess, os

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\dac8820.tsc'
HIDE = r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tools\tina-run\tina_hide.js'
user32 = ctypes.windll.user32

def visible_windows(pid):
    rows = []
    def cb(h, lp):
        p = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(p))
        if p.value == pid and user32.IsWindowVisible(h):
            buf = ctypes.create_unicode_buffer(64)
            user32.GetClassNameW(h, buf, 64)
            rows.append(buf.value)
        return True
    user32.EnumWindows(ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)(cb), 0)
    return rows

for mode in ['with-hide', 'without-hide']:
    subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
    time.sleep(1)
    device = frida.get_local_device()
    pid = device.spawn([TINA, TSC])
    session = device.attach(pid)
    if mode == 'with-hide':
        hs = session.create_script(open(HIDE, encoding='utf-8').read())
        hs.load()
    device.resume(pid)
    # 等编辑器窗口出现（或超时）
    seen = False
    for _ in range(40):
        time.sleep(0.5)
        if any('SchematicEditor' in c for c in visible_windows(pid)):
            seen = True
            break
    print(f'[{mode}] editor visible={seen} visible_windows={visible_windows(pid)}', flush=True)
    session.detach()
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
