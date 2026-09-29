#!/usr/bin/env python
"""dump v2：运行 TINA 做多种操作触发按需解密，累积解密页 → 合成镜像。
周期性 flush 避免单次 rpc 载荷过大。
"""
import frida
import time
import ctypes
import ctypes.wintypes as wt
import subprocess
import os
import json

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
TSC = r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tests\fixtures\dac8820.tsc'
OUT = os.path.join(HERE, 'tina_dump_v2.bin')
MAP = os.path.join(HERE, 'tina_dump_v2.json')

MOD_SIZE = 0x1e17000
PAGE = 0x1000

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)

merged = {}  # rva -> hex str
device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
batches = {'n': 0}


def on_message(message, data):
    if message.get('type') == 'send':
        p = message['payload']
        if p.get('type') == 'info':
            print('[i]', p['msg'], flush=True)
    elif message.get('type') == 'error':
        print('[!]', message.get('description'), flush=True)


script = session.create_script(open(os.path.join(HERE, 'dump_v2.js'), encoding='utf-8').read())
script.on('message', on_message)
script.load()
device.resume(pid)
api = script.exports_sync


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
print('[i] 编辑器:', '已出现' if editor else '未出现', flush=True)


def flush():
    try:
        st = api.stats()
        if st['trackedPages'] == 0:
            return
        res = api.flush()
        for pg in res['pages']:
            rva = pg['rva']
            if rva not in merged or len(pg['hex']) > 16:  # 非全零页优先
                if any(c != '0' for c in pg['hex'][:64]) or rva not in merged:
                    merged[rva] = pg['hex']
        print(f"[flush#{res['batch']}] 累计 {len(merged)} 页", flush=True)
    except Exception as e:
        print('[!] flush 失败:', e, flush=True)


# 阶段1: 加载后频繁 flush（解密最密集的窗口）
for i in range(8):
    time.sleep(1)
    flush()

# 阶段2: 加载后静置累积（对话框驱动另跑，避免时序敏感崩溃）
for i in range(6):
    time.sleep(2)
    flush()

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
flush()

# 合成镜像
img = bytearray(MOD_SIZE)
filled = 0
for rva_s, hx in merged.items():
    rva = int(rva_s)
    b = bytes.fromhex(hx)
    if any(b):
        img[rva:rva + len(b)] = b
        filled += 1
open(OUT, 'wb').write(bytes(img))
json.dump({str(k): v for k, v in merged.items()}, open(MAP, 'w'))
print(f"[i] 镜像 {OUT}: {filled:,} 个非零页 / {len(merged):,} 页快照", flush=True)
