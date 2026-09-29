# Headless v2: spawn tina normally (no API hooks that break it), poll for
# windows and shove them off-screen + no-activate via SetWindowPos.
# Combined with the capture hook (attach AFTER UI is up - no startup interference).
import frida
import time
import ctypes
import ctypes.wintypes as wt
import os
import subprocess

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\dac8820.tsc'
OUTDIR = r'C:\Users\dell\AppData\Local\Temp\tina_probe\headless_captures'
os.makedirs(OUTDIR, exist_ok=True)
user32 = ctypes.windll.user32

HWND_TOPMOST = -1
HWND_NOTOPMOST = -2
SWP_NOSIZE = 0x1
SWP_NOMOVE = 0x2
SWP_NOACTIVATE = 0x10
SWP_SHOWWINDOW = 0x40

def class_of(h):
    buf = ctypes.create_unicode_buffer(64)
    user32.GetClassNameW(h, buf, 64)
    return buf.value

def title_of(h):
    buf = ctypes.create_unicode_buffer(128)
    user32.GetWindowTextW(h, buf, 128)
    return buf.value

hidden = set()

def offscreen(h):
    if h in hidden:
        return
    hidden.add(h)
    # move window far off-screen, keep z-order low, never activate
    user32.SetWindowPos(h, HWND_TOPMOST, -32000, -32000, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE)
    user32.SetWindowPos(h, HWND_NOTOPMOST, -32000, -32000, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE)
    print(f'[offscreen] {class_of(h)} [{title_of(h)}]', flush=True)

def sweep():
    found = []

    @ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
    def cb(h, lp):
        if user32.IsWindowVisible(h):
            cls = class_of(h)
            t = title_of(h)
            pid = wt.DWORD()
            user32.GetWindowThreadProcessId(h, ctypes.byref(pid))
            if pid.value == TINA_PID.value and cls.startswith('T'):
                found.append(h)
        return True

    user32.EnumWindows(cb, 0)
    for h in found:
        offscreen(h)

captures = []

def on_message(message, data):
    if message.get('type') == 'send':
        p = message['payload']
        if p.get('type') == 'capture':
            n = len(captures) + 1
            path = os.path.join(OUTDIR, f'cap_{n}_{p["size"]}.bin')
            with open(path, 'wb') as f:
                f.write(data)
            captures.append(path)
            print(f'[+] CAPTURE {p["size"]}B from {p["source"]} -> {path}', flush=True)
    elif message.get('type') == 'error':
        print('[!] ', message.get('description'), flush=True)

# spawn WITHOUT loading any script yet
device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
TINA_PID = wt.DWORD(pid)
session = device.attach(pid)
device.resume(pid)
print(f'[i] spawned pid {pid} (no hooks yet)', flush=True)

# sweep windows off-screen as they appear
for i in range(20):
    time.sleep(0.5)
    sweep()
    if any(class_of(h) == 'TSchematicEditor' for h in hidden):
        print(f'[i] editor off-screen after {i+1} sweeps', flush=True)
        break

# now attach the capture hook (post-startup; RtlFreeHeap hooking is safe)
script = session.create_script(open(r'C:\Users\dell\AppData\Local\Temp\tina_probe\hook.js', encoding='utf-8').read())
script.on('message', on_message)
script.load()
print('[i] capture hook loaded', flush=True)

# find editor
editor = None

@ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
def ecb(h, lp):
    global editor
    if class_of(h) == 'TSchematicEditor':
        editor = h
        return False
    return True

user32.EnumWindows(ecb, 0)
print(f'[i] editor hwnd={editor}', flush=True)

# drive simulation
user32.PostMessageW(editor, 0x111, 0xAB, 0)
time.sleep(3)
dlg = None

@ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
def dcb(h, lp):
    global dlg
    if class_of(h) == 'TTranAnalDlg':
        dlg = h
        return False
    return True

user32.EnumWindows(dcb, 0)
print(f'[i] dialog hwnd={dlg}', flush=True)
ok = None
bt = ctypes.create_unicode_buffer(64)
bc = ctypes.create_unicode_buffer(64)

@ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
def ccb(h, lp):
    global ok
    user32.GetClassNameW(h, bc, 64)
    if bc.value == 'TBitBtn':
        user32.GetWindowTextW(h, bt, 64)
        if '\u786e\u5b9a' in bt.value:
            ok = h
            return False
    return True

user32.EnumChildWindows(dlg, ccb, 0)
print(f'[i] ok btn {ok}', flush=True)
user32.PostMessageW(ok, 0xF5, 0, 0)
print('[i] simulating...', flush=True)
time.sleep(18)

for _ in range(8):
    script.post('scan')
    time.sleep(2)
    if captures:
        break

print(f'[i] done, {len(captures)} captures', flush=True)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
