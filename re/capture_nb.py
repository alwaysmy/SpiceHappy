#!/usr/bin/env python
"""明文捕获 + ±1MB 邻域快照；离线在快照里找"组装后的密文"。
判据: 密文缓冲的 32B 窗口应出现在 TSC 原始字节里（记录逐字搬运），
      或 X⊕明文 的 K 呈现结构。
"""
import frida
import time
import ctypes
import ctypes.wintypes as wt
import subprocess
import os
import sys

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
TSC = r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tests\fixtures\dac8820.tsc'
tsc_bytes = open(TSC, 'rb').read()

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)

state = {'plain': None, 'nb': {}, 'nb_addr': None, 'total': 0, 'done': False}

device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)


def on_message(message, data):
    if message.get('type') == 'send':
        p = message['payload']
        t = p.get('type')
        if t == 'plain' and data is not None:
            state['plain'] = (p.get('size'), data)
            print(f"[plain] {len(data)} B via {p.get('source')}", flush=True)
        elif t == 'nb-start':
            state['nb_addr'] = int(p['addr'], 16)
            state['total'] = p['total']
            print(f"[nb] 邻域起点 {p['addr']} 共 {p['total']:,} B", flush=True)
        elif t == 'nb' and data is not None:
            state['nb'][p['off']] = data
        elif t == 'nb-done':
            state['done'] = True
            got = sum(len(v) for v in state['nb'].values())
            print(f"[nb] 完成 {got:,}/{state['total']:,} B", flush=True)
        elif t == 'info':
            print('[i]', p['msg'], flush=True)
    elif message.get('type') == 'error':
        print('[!]', message.get('description'), flush=True)


script = session.create_script(open(os.path.join(HERE, 'capture_nb.js'), encoding='utf-8').read())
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
time.sleep(10)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)

if not state['done'] or not state['plain']:
    print('[!] 捕获不完整')
    sys.exit(1)

# 拼邻域
base_addr = state['nb_addr']
size = state['total']
nb = bytearray(size)
for off, chunk in state['nb'].items():
    nb[off:off + len(chunk)] = chunk
open(os.path.join(HERE, 'nb_snapshot.bin'), 'wb').write(bytes(nb))
plain_size, plain = state['plain']
open(os.path.join(HERE, 'plain_full.bin'), 'wb').write(plain)
print(f"[i] 邻域 {size:,} B 已存 nb_snapshot.bin; 明文 {plain_size} B")

# 在邻域里找 TSC 乱码区窗口（候选密文特征）
probes = []
for lo, name in ((0x26f2a, 'garbageA'), (0xc2880, 'garbageB'), (0x26f8a, 'YV_')):
    win = tsc_bytes[lo:lo + 32]
    probes.append((win, f'tsc@{lo:#x}({name})'))

# 也用明文窗口反向找：明文中非平凡 32B（应能在邻域找到明文缓冲本身→校验坐标系）
plain_off = nb.find(plain[:4096])
print(f"[i] 明文缓冲在邻域偏移 {plain_off:#x}（内存 {base_addr + plain_off:#x}）")

for win, name in probes:
    pos = 0
    hits = []
    while True:
        i = nb.find(win, pos)
        if i < 0:
            break
        hits.append(i)
        pos = i + 1
    print(f"  {name}: 邻域内 {len(hits)} 处 " + ", ".join(f"{base_addr + h:#x}(邻域+{h:#x})" for h in hits[:4]))
    if hits:
        h = hits[0]
        print(f"    上下文: {bytes(nb[h-16:h+48]).hex(' ')}")
