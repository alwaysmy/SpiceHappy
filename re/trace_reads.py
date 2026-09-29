#!/usr/bin/env python
"""追踪 TINA 对 TSC 的文件读：偏移模式 → 定位密文记录。"""
import frida
import time
import ctypes
import ctypes.wintypes as wt
import subprocess
import sys
import os

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
TSC = r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tests\fixtures\dac8820.tsc'

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)

reads = []
opens = []

device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)


def on_message(message, data):
    if message.get('type') == 'send':
        p = message['payload']
        t = p.get('type')
        if t == 'read':
            reads.append((p['off'], p['req'], p['got'], p['head']))
        elif t == 'open':
            opens.append(p['handle'])
            print(f"[open] TSC handle {p['handle']}", flush=True)
        elif t == 'info':
            print('[i]', p['msg'], flush=True)
    elif message.get('type') == 'error':
        print('[!]', message.get('description'), flush=True)


script = session.create_script(open(os.path.join(HERE, 'trace_reads.js'), encoding='utf-8').read())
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
time.sleep(6)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)

print(f"\n=== TSC 打开 {len(opens)} 次, 读 {len(reads)} 次 ===")
tsc_bytes = open(TSC, 'rb').read()
pos = 0
runs = []  # (start_off, kind) kind = big/small
for idx, (off, req, got, head) in enumerate(reads):
    if got <= 0:
        continue
    kind = 'big' if got >= 0x100 else 'small'
    file_bytes = tsc_bytes[pos:pos + got]
    match = file_bytes[:4].hex() == head[:8] if len(file_bytes) >= 4 else None
    runs.append((pos, got, kind, match, head))
    pos += got
print(f"[i] 读取累计 {pos:,} B / 文件 {len(tsc_bytes):,} B")
# 汇总连续小读区
i = 0
while i < len(runs):
    start, got, kind, match, head = runs[i]
    if kind == 'small':
        j = i
        while j < len(runs) and runs[j][2] == 'small':
            j += 1
        print(f"  小读区: 文件偏移 {start:#x}..{runs[j-1][0]+runs[j-1][1]:#x}  ({j-i} 次 4B 读)")
        i = j
    else:
        i += 1
# 校验匹配率
ok = sum(1 for r in runs if r[3] is True)
print(f"[i] 内容与文件偏移吻合: {ok}/{len(runs)}")
# 小读区字节样例
for idx, (start, got, kind, match, head) in enumerate(runs):
    if kind == 'small':
        a = start
        print(f"  小读区起始 {a:#x} 处文件字节: {tsc_bytes[a:a+48].hex(' ')}")
        break
