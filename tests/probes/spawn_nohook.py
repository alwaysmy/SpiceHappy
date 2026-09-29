# Diagnostic: spawn tina under frida with NO hooks, check editor window appears
import frida
import time
import ctypes
import ctypes.wintypes as wt
import subprocess

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\dac8820.tsc'
user32 = ctypes.windll.user32

device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
# minimal script: just prove spawn+resume works
script = session.create_script('send("alive");')
msgs = []
script.on('message', lambda m, d: msgs.append(m))
script.load()
device.resume(pid)
print(f'[i] resumed pid {pid}', flush=True)

hwnd = None
for i in range(30):
    time.sleep(1)

    buf = ctypes.create_unicode_buffer(64)
    found = []

    @ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
    def cb(h, lp):
        user32.GetClassNameW(h, buf, 64)
        if buf.value == 'TSchematicEditor':
            found.append(h)
            return False
        return True

    user32.EnumWindows(cb, 0)
    if found:
        hwnd = found[0]
        print(f'[+] editor window after {i+1}s: hwnd={hwnd} visible={user32.IsWindowVisible(hwnd)}', flush=True)
        break

if not hwnd:
    print('[!] editor never appeared in 30s', flush=True)
else:
    # prove messages work on it
    user32.PostMessageW(hwnd, 0x111, 0xAB, 0)
    time.sleep(3)
    dlg = None

    @ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
    def cb2(h, lp):
        global dlg
        b = ctypes.create_unicode_buffer(64)
        user32.GetClassNameW(h, b, 64)
        if b.value == 'TTranAnalDlg':
            dlg = h
            return False
        return True

    user32.EnumWindows(cb2, 0)
    print(f'[i] tran dialog: {dlg} visible={user32.IsWindowVisible(dlg) if dlg else "-"}', flush=True)

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
print('[i] cleaned', flush=True)
