# Spawn TINA fully hidden (ShowWindow forced to SW_HIDE), then drive a transient
# simulation via window messages and run the capture hook — full headless decrypt POC.
import frida
import sys
import time
import os
import ctypes
import ctypes.wintypes as wt

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\dac8820.tsc'
OUTDIR = r'C:\Users\dell\AppData\Local\Temp\tina_probe\headless_captures'
os.makedirs(OUTDIR, exist_ok=True)

user32 = ctypes.windll.user32

def on_message(message, data):
    if message.get('type') == 'send':
        p = message['payload']
        if p.get('type') == 'hidden':
            print(f"[hidden] {p['api']} class=[{p['cls']}] origCmd={p['origCmd']}", flush=True)
        elif p.get('type') == 'capture':
            n = len(HEADLESS.captures) + 1
            path = os.path.join(OUTDIR, f'cap_{n}_{p["size"]}.bin')
            with open(path, 'wb') as f:
                f.write(data)
            HEADLESS.captures.append(path)
            print(f'[+] CAPTURE {p["size"]} bytes -> {path}', flush=True)
        elif p.get('type') == 'scan-done':
            print('[i] scan pass done', flush=True)
    elif message.get('type') == 'error':
        print('[!] script error:', message.get('description'), flush=True)

class Headless:
    captures = []

# combined script: hide windows + capture hook
combined = (
    open(r'C:\Users\dell\AppData\Local\Temp\tina_probe\hide2.js', encoding='utf-8').read()
    + '\n;\n'
    + open(r'C:\Users\dell\AppData\Local\Temp\tina_probe\hook.js', encoding='utf-8').read()
)

device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
script = session.create_script(combined)
script.on('message', on_message)
script.load()
device.resume(pid)
print(f'[i] spawned hidden pid {pid}', flush=True)
time.sleep(15)

# find TSchematicEditor window (it exists even though hidden)
hwnd = None

@ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
def enum_cb(h, lp):
    global hwnd
    buf = ctypes.create_unicode_buffer(64)
    user32.GetClassNameW(h, buf, 64)
    if buf.value == 'TSchematicEditor':
        hwnd = h
        return False
    return True

user32.EnumWindows(enum_cb, 0)
if not hwnd:
    print('[!] no TSchematicEditor window found'); sys.exit(1)
print(f'[i] editor hwnd {hwnd} (hidden)', flush=True)

# drive transient analysis: WM_COMMAND 0xAB then find dialog and click OK
WM_COMMAND = 0x111
user32.PostMessageW(hwnd, WM_COMMAND, 0xAB, 0)
time.sleep(3)

dlg = None
@ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
def enum_dlg(h, lp):
    global dlg
    buf = ctypes.create_unicode_buffer(64)
    user32.GetClassNameW(h, buf, 64)
    if buf.value == 'TTranAnalDlg':
        dlg = h
        return False
    return True

user32.EnumWindows(enum_dlg, 0)
if not dlg:
    print('[!] no TTranAnalDlg'); sys.exit(1)
print(f'[i] dialog hwnd {dlg}', flush=True)

# find OK button (TBitBtn with text 确定)
ok = None
buf_text = ctypes.create_unicode_buffer(64)
buf_cls = ctypes.create_unicode_buffer(64)

@ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
def enum_child(h, lp):
    global ok
    user32.GetClassNameW(h, buf_cls, 64)
    if buf_cls.value == 'TBitBtn':
        user32.GetWindowTextW(h, buf_text, 64)
        if '\u786e\u5b9a' in buf_text.value:  # 确定
            ok = h
            return False
    return True

user32.EnumChildWindows(dlg, enum_child, 0)
if not ok:
    print('[!] no OK button'); sys.exit(1)
print(f'[i] ok button {ok}', flush=True)
user32.PostMessageW(ok, 0xF5, 0, 0)  # BM_CLICK
print('[i] OK clicked, simulating...', flush=True)
time.sleep(18)

# trigger poll scans for capture
for _ in range(8):
    script.post('scan')
    time.sleep(2)
    if Headless.captures:
        break

print(f'[i] done, {len(Headless.captures)} captures', flush=True)
# kill tina
import subprocess
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
