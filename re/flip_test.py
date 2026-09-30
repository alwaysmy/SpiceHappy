#!/usr/bin/env python
"""翻字节实验框架：
  用法: python flip_test.py base                # 基线捕获
        python flip_test.py flip <file_off_hex> # 在副本上翻一个字节再捕获
产出: re/pt_base.bin 或 re/pt_flip_<off>.bin
捕获: 等"完整"明文（含 SUBCKT DAC8820 且其后有 .ENDS），复用生产判定。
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
SRC_TSC = r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tests\fixtures\dac8820.tsc'
WORK_TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\flip_test.tsc'
PATTERN = b'SUBCKT DAC8820'

mode = sys.argv[1] if len(sys.argv) > 1 else 'base'
flip_off = None
if mode == 'flip':
    flip_off = int(sys.argv[2], 16)

# 准备工作副本
LIB = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\SPICELIB\DAC882X.lib'
if mode == 'flip':
    lib = bytearray(open(LIB, 'rb').read())
    lib[0x15 + flip_off] ^= 0x01  # 翻转密文字节最低位
    open(LIB, 'wb').write(bytes(lib))
    import atexit
    atexit.register(lambda: open(LIB, 'wb').write(bytes(open('DAC882X.lib.bak', 'rb').read())))
    data = bytearray(open(SRC_TSC, 'rb').read())
else:
    data = bytearray(open(SRC_TSC, 'rb').read())
os.makedirs(os.path.dirname(WORK_TSC), exist_ok=True)
open(WORK_TSC, 'wb').write(bytes(data))

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)

captures = []  # bytes
stacks = []

device = frida.get_local_device()
pid = device.spawn([TINA, WORK_TSC])
session = device.attach(pid)


def on_message(message, data):
    if message.get('type') == 'send':
        p = message['payload']
        if p.get('type') == 'capture' and data is not None:
            captures.append(data)
            stacks.append(p.get('stack', []))
            print(f"[capture] {len(data)} B via {p.get('source')} stack={len(p.get('stack', []))}", flush=True)
        else:
            print('[msg]', p, flush=True)
        if False: p and None
        elif False: pass
        elif p.get('type') == 'info':
            print('[i]', p['msg'], flush=True)
    elif message.get('type') == 'error':
        print('[!]', message.get('description'), flush=True)


script = session.create_script(open(os.path.join(HERE, 'capture_stack.js'), encoding='utf-8').read())
script.on('message', on_message)
script.load()
device.resume(pid)


def class_of(h):
    buf = ctypes.create_unicode_buffer(64)
    ctypes.windll.user32.GetClassNameW(h, buf, 64)
    return buf.value


user32 = ctypes.windll.user32
editor_deadline = time.time() + 720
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
time.sleep(4)

# 轮询扫描直到抓到完整明文
deadline = time.time() + 25
while time.time() < deadline:
    script.post('scan')
    time.sleep(2)
    if any(PATTERN in c and b'.ENDS' in c.upper() for c in captures):
        break

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)

best = None
for c in captures:
    if PATTERN in c and b'.ENDS' in c.upper():
        if best is None or len(c) > len(best):
            best = c
if best is None and captures:
    best = max(captures, key=len)

if best is None:
    print('[!] 无捕获（解密可能被破坏）')
    sys.exit(2)

import json
json.dump(stacks, open(os.path.join(HERE, 'stacks.json'), 'w'))
try:
    tb = script.exports_sync.teab()
    print('=== TEA 解密命中 ===', flush=True)
    for o in tb[:4]:
        print(json.dumps(o), flush=True)
    if tb:
        open(os.path.join(HERE, 'key_found.txt'), 'w').write(tb[0]['key'] + ' rounds=' + str(tb[0]['rounds']))
except Exception as e:
    print('[teab-err]', e, flush=True)
# ---- 外部转储: editor 成功出现后, 从本进程用 ctypes 读 TINA 全部内存 ----
try:
    import ctypes as C
    import ctypes.wintypes as WT
    k32 = C.windll.kernel32
    PROCESS_VM_READ = 0x10; PROCESS_QUERY_INFORMATION = 0x400
    handle = k32.OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_INFORMATION, False, pid)
    print('[dump] OpenProcess:', bool(handle), flush=True)
    class MBI(C.Structure):
        _fields_ = [('BaseAddress', C.c_void_p), ('AllocationBase', C.c_void_p),
                    ('AllocationProtect', WT.DWORD), ('RegionSize', C.c_size_t),
                    ('State', WT.DWORD), ('Protect', WT.DWORD), ('Type', WT.DWORD)]
    regions = []
    addr = 0x10000
    while addr < 0x7FFF0000:
        mbi = MBI()
        sz = k32.VirtualQueryEx(handle, C.c_void_p(addr), C.byref(mbi), C.sizeof(mbi))
        if sz == 0:
            addr += 0x1000; continue
        if mbi.State == 0x1000 and mbi.Protect in (0x02, 0x04, 0x20, 0x40, 0x08):
            regions.append((mbi.BaseAddress, mbi.RegionSize))
        addr = (mbi.BaseAddress or addr) + mbi.RegionSize
    print(f'[dump] {len(regions)} 区, 总 {sum(r[1] for r in regions):,} B', flush=True)
    blob = bytearray(); buf = C.create_string_buffer(1 << 22)
    for base, size in regions:
        off = 0
        while off < size:
            n = min(1 << 22, size - off)
            rd = C.c_size_t(0)
            ok = k32.ReadProcessMemory(handle, C.c_void_p(base + off), buf, n, C.byref(rd))
            if ok and rd.value:
                blob.extend(buf.raw[:rd.value]); off += rd.value
            else:
                blob.extend(b'' * (size - off)); off = size
    k32.CloseHandle(handle)
    open(os.path.join(HERE, 'good_dump.bin'), 'wb').write(bytes(blob))
    print(f'[dump] 已存 good_dump.bin {len(blob):,} B', flush=True)
except Exception as e:
    print('[dump-err]', e, flush=True)

out = os.path.join(HERE, 'pt_base.bin' if mode == 'base' else f'pt_flip_{flip_off:x}.bin')
if best is not None:
    open(out, 'wb').write(best)
os.makedirs(os.path.join(HERE, 'caps'), exist_ok=True)
for i, c in enumerate(captures):
    open(os.path.join(HERE, 'caps', f'cap{i:02d}_{len(c)}.bin'), 'wb').write(c)
print(f"[i] {mode} {'off=' + hex(flip_off) if flip_off is not None else ''} -> {out} ({len(best)} B, {len(captures)} 次捕获)")
