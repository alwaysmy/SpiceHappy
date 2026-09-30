import frida, time, ctypes, subprocess, os, json
import ctypes.wintypes as wt
TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\flip_test.tsc'
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(2)
device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
hits = []
def on_message(m, d):
    if m.get('type') == 'send':
        p = m['payload']
        if p.get('type') == 'key':
            hits.append(p)
            print(f"[KEY] {p['key']} rounds={p['rounds']} blk={p['blk']}", flush=True)
        elif p.get('type') == 'key-err':
            print('[key-err]', p['msg'], flush=True)
        elif p.get('type') == 'info':
            print('[i]', p['msg'], flush=True)
    elif m.get('type') == 'error':
        print('[!]', m.get('description'), flush=True)
script = session.create_script(open(os.path.join(HERE, 'stalker_key.js'), encoding='utf-8').read())
script.on('message', on_message)
script.load()
device.resume(pid)
time.sleep(1.5)
n = script.exports_sync.followAll()
print(f'[i] Stalker 已跟随 {n} 线程', flush=True)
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
time.sleep(6)
try:
    ks = script.exports_sync.keys()
    print(f'=== 共 {len(ks)} 个不同密钥 ===', flush=True)
    for k in ks[:6]: print('  ', k, flush=True)
    if ks:
        open(os.path.join(HERE, 'key_found.txt'), 'w').write('\n'.join(ks))
except Exception as e:
    print('[err]', e, flush=True)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
