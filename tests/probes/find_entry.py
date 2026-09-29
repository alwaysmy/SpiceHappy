# find_entry v2: validated timing — spawn, wait for editor, then load backtrace hook
import frida
import time
import ctypes
import ctypes.wintypes as wt
import subprocess

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\dac8820.tsc'
OUT = r'D:\WorkDesigns\3_WorkTools\SpiceHappy\decrypted-tina\entry_capture.bin'

def title_of(h):
    buf = ctypes.create_unicode_buffer(128)
    ctypes.windll.user32.GetWindowTextW(h, buf, 128)
    return buf.value

def class_of(h):
    buf = ctypes.create_unicode_buffer(64)
    ctypes.windll.user32.GetClassNameW(h, buf, 64)
    return buf.value

def on_message(message, data):
    if message.get('type') == 'send':
        p = message['payload']
        if p.get('type') == 'hit':
            print(f"[HIT] alloc {p['addr']} size~{p['size']}", flush=True)
            for frame in p['backtrace']:
                print(f"    {frame}", flush=True)
            if data:
                with open(OUT, 'wb') as f:
                    f.write(data)
        else:
            print('[hook]', p, flush=True)
    elif message.get('type') == 'error':
        print('[!]', message.get('description'), flush=True)

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)

device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
device.resume(pid)
print(f'[i] spawned {pid}', flush=True)

user32 = ctypes.windll.user32
editor = None
for _ in range(40):
    time.sleep(0.5)
    found = []

    def cb(h, lp):
        p = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(p))
        if p.value == pid and class_of(h) == 'TSchematicEditor':
            found.append(h)
            return False
        return True

    WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
    user32.EnumWindows(WNDENUMPROC(cb), 0)
    if found:
        editor = found[0]
        break
print(f'[i] editor: {editor}', flush=True)

script = session.create_script(open(r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tests\probes\find_entry.js', encoding='utf-8').read())
script.on('message', on_message)
script.load()
print('[i] hook loaded (post-editor)', flush=True)
time.sleep(15)
# dump visible windows instead of killing (diagnose modal blocks)
vis = []
def cb2(h, lp):
    p = wt.DWORD()
    user32.GetWindowThreadProcessId(h, ctypes.byref(p))
    if p.value == pid and user32.IsWindowVisible(h):
        vis.append((class_of(h), title_of(h)))
    return True
WNDENUMPROC2 = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
user32.EnumWindows(WNDENUMPROC2(cb2), 0)
print('[i] visible windows:', vis, flush=True)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
print('[i] done', flush=True)
