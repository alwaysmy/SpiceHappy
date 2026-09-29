import frida, time, ctypes, subprocess, os
import ctypes.wintypes as wt
TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\flip_test.tsc'
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)
device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
def on_message(m, d):
    if m.get('type') == 'send': print('[i]', m['payload'].get('msg'), flush=True)
script = session.create_script(open(os.path.join(HERE, 'hunt_obj.js'), encoding='utf-8').read())
script.on('message', on_message)
script.load()
device.resume(pid)
def class_of(h):
    b = ctypes.create_unicode_buffer(64); ctypes.windll.user32.GetClassNameW(h, b, 64); return b.value
user32 = ctypes.windll.user32
editor = None
deadline = time.time() + 50
while time.time() < deadline and not editor:
    time.sleep(0.5)
    found = []
    def cb(h, lp):
        p2 = wt.DWORD(); user32.GetWindowThreadProcessId(h, ctypes.byref(p2))
        if p2.value == pid and class_of(h) == 'TSchematicEditor': found.append(h); return False
        return True
    user32.EnumWindows(ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)(cb), 0)
    if found: editor = found[0]
print('[i] editor:', bool(editor), flush=True)
api = script.exports_sync
import json
objs = api.hunt()
print(json.dumps(objs, indent=1))
for o in objs:
    open(os.path.join(HERE, 'key_found.txt'), 'w').write(o['key'])
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
