#!/usr/bin/env python
"""轮询扫描内存中的密文窗口，落盘命中上下文。"""
import frida
import time
import ctypes
import ctypes.wintypes as wt
import subprocess
import os

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
TSC = r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tests\fixtures\dac8820.tsc'

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)

hits = []
device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)


def on_message(message, data):
    if message.get('type') == 'send':
        p = message['payload']
        if p.get('type') == 'hit':
            hits.append((p['addr'], data))
            print(f"[hit] {p['addr']} in {p.get('range')} ctx={len(data) if data else 0}B", flush=True)
        elif p.get('type') == 'scan-done':
            pass
        elif p.get('type') == 'info':
            print('[i]', p['msg'], flush=True)
    elif message.get('type') == 'error':
        print('[!]', message.get('description'), flush=True)


script = session.create_script(open(os.path.join(HERE, 'scan_cipher.js'), encoding='utf-8').read())
script.on('message', on_message)
script.load()
device.resume(pid)


def class_of(h):
    buf = ctypes.create_unicode_buffer(64)
    ctypes.windll.user32.GetClassNameW(h, buf, 64)
    return buf.value


user32 = ctypes.windll.user32
editor_deadline = time.time() + 50
while time.time() < editor_deadline:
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
        break

# 编辑器出现后持续扫描（库加载窗口）
for i in range(12):
    script.post('scan')
    time.sleep(2)

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)

print(f"\n=== 命中 {len(hits)} 处 ===")
for i, (addr, ctx) in enumerate(hits[:8]):
    fn = os.path.join(HERE, f'cipher_ctx_{i}_{addr.strip("0x")}.bin')
    if ctx:
        open(fn, 'wb').write(ctx)
    print(f"  {addr} -> {os.path.basename(fn)}")
