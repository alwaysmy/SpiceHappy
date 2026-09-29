#!/usr/bin/env python
"""捕获解密明文 + 期间所有堆大分配快照；离线判定哪个快照是"组装后的密文"。
判据: 快照窗口(≥16B)出现在 TSC 原始字节里 → 组装自 TSC 记录 → 真密文候选。
"""
import frida
import time
import ctypes
import ctypes.wintypes as wt
import subprocess
import sys
import os
import json

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
TSC = r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tests\fixtures\dac8820.tsc'
tsc_bytes = open(TSC, 'rb').read()

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)

plain_buf = {'data': None}
allocs = []

device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)


def on_message(message, data):
    if message.get('type') == 'send':
        p = message['payload']
        t = p.get('type')
        if t == 'plain' and data is not None:
            plain_buf['data'] = data
            print(f"[plain] {len(data)} bytes via {p.get('source')}", flush=True)
        elif t == 'alloc':
            allocs.append((p['ptr'], p['size'], p['head']))
        elif t == 'allocs':
            print(f"[allocs] 即将接收 {p['n']} 条快照", flush=True)
        elif t == 'info':
            print('[i]', p['msg'], flush=True)
    elif message.get('type') == 'error':
        print('[!]', message.get('description'), flush=True)


script = session.create_script(open(os.path.join(HERE, 'capture_allocs.js'), encoding='utf-8').read())
script.on('message', on_message)
script.load()
device.resume(pid)


def class_of(h):
    buf = ctypes.create_unicode_buffer(64)
    ctypes.windll.user32.GetClassNameW(h, buf, 64)
    return buf.value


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
time.sleep(10)

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)

# ---------- 离线判定 ----------
print(f"\n[i] 快照 {len(allocs)} 条, 明文 {len(plain_buf['data']) if plain_buf['data'] else 0} bytes")
if not plain_buf['data']:
    print('[!] 没抓到明文')
    sys.exit(1)

plain = plain_buf['data']
with open(os.path.join(HERE, 'plain_dac8820.bin'), 'wb') as f:
    f.write(plain)

hits = []
for ptr, size, head_hex in allocs:
    head = bytes.fromhex(head_hex)
    # 16B 窗口在 TSC 里找（滑 4 个窗口）
    found_window = False
    for w in range(0, min(48, len(head) - 16), 16):
        win = head[w:w + 16]
        # 全 0/全 ff 窗口无判别力
        if len(set(win)) <= 2:
            continue
        if tsc_bytes.find(win) >= 0:
            found_window = True
            break
    if found_window:
        hits.append((ptr, size, head_hex))

print(f"\n=== TSC 窗口匹配的快照 {len(hits)} 条 ===")
for ptr, size, head_hex in hits[:10]:
    print(f"  {ptr} size={size} head={head_hex[:64]}")
    with open(os.path.join(HERE, f'cand_{ptr.strip("0x")}.bin'), 'wb') as f:
        f.write(bytes.fromhex(head_hex))

# XOR 检查: 若某快照=密文且与明文等长前缀，K=C⊕P 应有结构
print("\n=== XOR 结构检查（快照 ⊕ 明文）===")
for ptr, size, head_hex in hits[:10]:
    head = bytes.fromhex(head_hex)
    k = bytes(a ^ b for a, b in zip(head, plain[:len(head)]))
    printable = sum(1 for b in k if 32 <= b < 127)
    print(f"  {ptr} size={size}: K 前 32B = {k[:32].hex(' ')}  可打印 {printable}/{len(k)}")
