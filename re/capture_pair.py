#!/usr/bin/env python
"""运行 TINA 加载指定 TSC，捕获解密函数 (cipher, plain) 配对。
用法: python capture_pair.py <abs.tsc> [输出前缀]
"""
import frida
import time
import ctypes
import ctypes.wintypes as wt
import subprocess
import sys
import os

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
OUTDIR = HERE

tsc = sys.argv[1] if len(sys.argv) > 1 else r'C:\Users\dell\AppData\Local\Temp\tina_probe\dac8820.tsc'
prefix = sys.argv[2] if len(sys.argv) > 2 else 'pair'
assert os.path.isabs(tsc), 'TINA 需要绝对路径'


def class_of(h):
    buf = ctypes.create_unicode_buffer(64)
    ctypes.windll.user32.GetClassNameW(h, buf, 64)
    return buf.value


subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)

device = frida.get_local_device()
pid = device.spawn([TINA, tsc])
session = device.attach(pid)

pairs = {'cipher': {}, 'plain': {}}
files = {}


def path_for(kind, pid_):
    return os.path.join(OUTDIR, f'{prefix}_{kind}_{pid_}.bin')


def on_message(message, data):
    if message.get('type') == 'send':
        p = message['payload']
        t = p.get('type')
        if t in ('cipher', 'plain') and data is not None:
            fn = path_for(t, p['id'])
            files.setdefault(fn, open(fn, 'wb')).seek(0)
            files[fn].write(data)
            files[fn].truncate()
            print(f"[{t}] id={p['id']} len={p['len']} -> {os.path.basename(fn)}", flush=True)
        elif t in ('cipher-null', 'plain-null', 'plain-err'):
            print(f"[{t}] id={p.get('id')} {p.get('msg', p.get('raw', ''))}", flush=True)
        elif t == 'info':
            print('[i]', p['msg'], flush=True)
    elif message.get('type') == 'error':
        print('[!]', message.get('description'), flush=True)


script = session.create_script(open(os.path.join(HERE, 'capture_pair.js'), encoding='utf-8').read())
script.on('message', on_message)
script.load()
device.resume(pid)

# 等编辑器出现（库解密发生在此之前/期间）
user32 = ctypes.windll.user32
deadline = time.time() + 60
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
time.sleep(8)  # 让库加载充分进行

for f in files.values():
    f.close()
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
print('[i] done', flush=True)
