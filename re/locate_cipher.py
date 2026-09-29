#!/usr/bin/env python
"""定位密文内存位置 + MAM 抓读取者。"""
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
found_event = {'addr': None}


def on_message(message, data):
    if message.get('type') == 'send':
        p = message['payload']
        t = p.get('type')
        if t == 'found':
            found_event['addr'] = p['addr']
            print(f"[found] 密文 @ {p['addr']} prot={p['prot']} rangeSize={p['rangeSize']:,}", flush=True)
        elif t == 'access':
            print(f"[access] {p['op']} from {p['fromRva']}  (访问 {p['addr']})", flush=True)
        elif t == 'mam':
            print(f"[mam] 已布防页 {p['page']}", flush=True)
        elif t in ('mam-err',):
            print(f"[mam-err] {p['msg']}", flush=True)
        elif t == 'info':
            print('[i]', p['msg'], flush=True)
    elif message.get('type') == 'error':
        print('[!]', message.get('description'), flush=True)


script = session.create_script(open(os.path.join(HERE, 'locate_cipher.js'), encoding='utf-8').read())
script.on('message', on_message)
script.load()
api = script.exports_sync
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
    api.scan()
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
print('[i] 编辑器:', bool(editor), '| 密文定位:', found_event['addr'], flush=True)
# 编辑器出现后继续扫几轮 + MAM 观察
for i in range(8):
    time.sleep(1)
    api.scan()
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
