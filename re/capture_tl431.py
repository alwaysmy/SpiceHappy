#!/usr/bin/env python
"""TL431 完整缓冲捕获: .cir 导入触发（生产流程），抓全部含 TL431 的释放缓冲。"""
import frida
import time
import ctypes
import ctypes.wintypes as wt
import subprocess
import os

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)

captures = []

device = frida.get_local_device()
pid = device.spawn([TINA])
session = device.attach(pid)


def on_message(message, data):
    if message.get('type') == 'send':
        p = message['payload']
        t = p.get('type')
        if t == 'capture' and data is not None:
            captures.append((p['size'], p.get('addr'), p.get('source'), data))
            print(f"[capture] {p['size']} B @ {p.get('addr')} via {p.get('source')}", flush=True)
        elif t in ('info', 'import-path', 'import-error'):
            print(f"[{t}]", p.get('msg', p.get('api', p.get('path', ''))), flush=True)
    elif message.get('type') == 'error':
        print('[!]', message.get('description'), flush=True)


script = session.create_script(open(os.path.join(HERE, 'capture_tl431.js'), encoding='utf-8').read())
script.on('message', on_message)
script.load()
device.resume(pid)


def class_of(h):
    buf = ctypes.create_unicode_buffer(64)
    ctypes.windll.user32.GetClassNameW(h, buf, 64)
    return buf.value


user32 = ctypes.windll.user32
editor = None
deadline = time.time() + 50
while time.time() < deadline and not editor:
    time.sleep(0.5)
    found = []

    def cb(h, lp):
        p2 = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(p2))
        if p2.value == pid and class_of(h) == 'TSchematicEditor':
            found.append(h)
            return False
        return True
    WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
    user32.EnumWindows(WNDENUMPROC(cb), 0)
    if found:
        editor = found[0]
print('[i] 编辑器:', bool(editor), flush=True)
time.sleep(2)

# 导入 .cir → 编译 → 解密
user32.PostMessageW(editor, 0x111, 0x2C, 0)
netlist = None
deadline = time.time() + 15
while time.time() < deadline and not netlist:
    result = []

    def ncb(h, lp):
        c2 = ctypes.create_unicode_buffer(64)
        user32.GetClassNameW(h, c2, 64)
        if c2.value == 'TNetlistEditor':
            result.append(h)
            return False
        return True
    user32.EnumWindows(WNDENUMPROC(ncb), 0)
    if result:
        netlist = result[0]
    time.sleep(0.4)
print('[i] 网表编辑器:', bool(netlist), flush=True)
if netlist:
    time.sleep(2)
    user32.PostMessageW(netlist, 0x111, 0x187, 0)
    print('[i] 已发 Compile', flush=True)

deadline = time.time() + 20
last_n = len(captures)
while time.time() < deadline:
    time.sleep(2)
    if len(captures) > last_n:
        last_n = len(captures)
        deadline = time.time() + 8

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)

print(f"\n=== {len(captures)} 个捕获 ===")
os.makedirs(os.path.join(HERE, 'tl431_caps'), exist_ok=True)
for i, (size, addr, src, data) in enumerate(captures):
    fn = os.path.join(HERE, 'tl431_caps', f'cap{i}_{size}.bin')
    open(fn, 'wb').write(data)
    head = data[:80]
    print(f"  cap{i}: {size} B 头: {bytes(32<=x<127 and x or 46 for x in head).decode('latin1')!r}")
