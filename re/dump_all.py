import frida, time, ctypes, subprocess, os
import ctypes.wintypes as wt
TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\flip_test.tsc'
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(2)
device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
def on_message(m, d):
    if m.get('type') == 'send' and m['payload'].get('type') == 'info':
        print('[i]', m['payload']['msg'], flush=True)
script = session.create_script(open(os.path.join(HERE, 'dump_all.js'), encoding='utf-8').read())
script.on('message', on_message)
script.load()
device.resume(pid)
def class_of(h):
    b = ctypes.create_unicode_buffer(64); ctypes.windll.user32.GetClassNameW(h, b, 64); return b.value
user32 = ctypes.windll.user32
editor = None
deadline = time.time() + 60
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
time.sleep(2)
api = script.exports_sync
ranges = api.dump()
print(f'[i] rw- 区域 {len(ranges)} 个, 总 {sum(r["size"] for r in ranges):,} B', flush=True)
blob = bytearray()
regions = []
CH = 1 << 20
for r in ranges:
    base = int(r['base'], 16); size = r['size']
    start = len(blob)
    ok = 0
    for off in range(0, size, CH):
        n = min(CH, size - off)
        hx = api.chunk(r['base'], off, n)
        if hx:
            blob.extend(bytes.fromhex(hx)); ok += n
        else:
            blob.extend(b'\x00' * n)
    regions.append((start, len(blob), r['base'], size))
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
open(os.path.join(HERE, 'rw_dump.bin'), 'wb').write(bytes(blob))
import json
json.dump(regions, open(os.path.join(HERE, 'rw_regions.json'), 'w'))
print(f'[i] 已存 rw_dump.bin {len(blob):,} B', flush=True)
