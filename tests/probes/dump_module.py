# Spawn TINA, load dac8820 (decrypt happens), then dump decrypted module image
import frida
import time
import ctypes
import ctypes.wintypes as wt
import subprocess

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\dac8820.tsc'
OUT = r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tests\probes\tina_mem_dump.bin'

def class_of(h):
    buf = ctypes.create_unicode_buffer(64)
    ctypes.windll.user32.GetClassNameW(h, buf, 64)
    return buf.value

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)

device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
device.resume(pid)

# wait for editor (decrypt done by then)
user32 = ctypes.windll.user32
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
        break
time.sleep(5)  # settle

state = {'base': None, 'size': None, 'f': open(OUT, 'wb'), 'written': {}}

def on_message(message, data):
    p = message.get('payload', {}) if message.get('type') == 'send' else {}
    if p.get('type') == 'mod':
        state['base'] = p['base']
        state['size'] = p['size']
        print(f"[mod] base={p['base']} size={p['size']:#x}", flush=True)
    elif p.get('type') == 'chunk':
        state['f'].seek(p['off'])
        state['f'].write(data)
        state['written'][p['off']] = p['len']
    elif p.get('type') == 'skip':
        print(f"[skip] off={p['off']:#x}: {p['msg']}", flush=True)
    elif p.get('type') == 'dump-done':
        print('[i] dump complete', flush=True)
    elif message.get('type') == 'error':
        print('[!]', message.get('description'), flush=True)

script = session.create_script(open(r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tests\probes\dump_module.js', encoding='utf-8').read())
script.on('message', on_message)
script.load()
time.sleep(20)
state['f'].close()
ok = sum(state['written'].values())
print(f'[i] dumped {ok}/{state["size"]} bytes -> {OUT}', flush=True)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
