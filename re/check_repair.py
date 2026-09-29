#!/usr/bin/env python
"""验证 hook 存活性：读回被 hook 地址的字节。"""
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
hit_count = {'n': 0}


def on_message(message, data):
    if message.get('type') == 'send':
        p = message['payload']
        if p.get('type') == 'hit':
            hit_count['n'] += 1
            print(f"[hit] tina+{p['rva']:x}", flush=True)
        elif p.get('type') == 'info':
            print('[i]', p['msg'], flush=True)
    elif message.get('type') == 'error':
        print('[!]', message.get('description'), flush=True)


script = session.create_script(open(os.path.join(HERE, 'check_repair.js'), encoding='utf-8').read())
script.on('message', on_message)
script.load()

# resume 前先看一次字节（hook 刚装上）
api = script.exports_sync
print('=== 挂钩后立即读（应看到 Frida 的跳转字节）===')
for k, v in api.check().items():
    print(f'  {k}: {v}')
print('  hits:', api.hits())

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
time.sleep(4)

print('=== 加载完成后读（若变回原文=被修复）===')
for k, v in api.check().items():
    print(f'  {k}: {v}')
print('  hits:', api.hits(), '| 事件命中:', hit_count['n'])
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
