#!/usr/bin/env python
"""记录 TSC 加载期间所有 .lib 文件的打开与读取。"""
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

device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
opens = []
reads = []


def on_message(message, data):
    if message.get('type') == 'send':
        p = message['payload']
        t = p.get('type')
        if t == 'open':
            opens.append(p['name'])
            print(f"[open] {p['name']}", flush=True)
        elif t == 'read':
            reads.append(p)
            if len(reads) <= 40:
                print(f"[read] {p['name']} req={p['req']} got={p['got']} head={p['head'][:24]}", flush=True)
        elif t == 'info':
            print('[i]', p['msg'], flush=True)
    elif message.get('type') == 'error':
        print('[!]', message.get('description'), flush=True)


script = session.create_script(open(os.path.join(HERE, 'lib_watcher.js'), encoding='utf-8').read())
script.on('message', on_message)
script.load()
device.resume(pid)


def class_of(h):
    buf = ctypes.create_unicode_buffer(64)
    ctypes.windll.user32.GetClassNameW(h, buf, 64)
    return buf.value


user32 = ctypes.windll.user32
deadline = time.time() + 50
while time.time() < deadline:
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
time.sleep(8)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
print(f"\n=== .lib 打开 {len(opens)} 次, 读取 {len(reads)} 次 ===")
