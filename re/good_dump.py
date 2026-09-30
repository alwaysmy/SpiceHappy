#!/usr/bin/env python
"""密钥提取主战脚本: frida spawn(可靠捕获) + 编辑器等待 + 外部转储(已验证逻辑)。
产出 good_dump.bin → 供 key_scan4 离线扫描。
"""
import frida
import time
import ctypes
import subprocess
import os
import ctypes.wintypes as wt

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\flip_test.tsc'
OUT = os.path.join(HERE, 'good_dump.bin')
PATTERN = b'SUBCKT DAC8820'

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(2)

user32 = ctypes.windll.user32
k32 = ctypes.windll.kernel32
WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
BM_CLICK = 0xF5


def class_of(h):
    b = ctypes.create_unicode_buffer(64)
    user32.GetClassNameW(h, b, 64)
    return b.value


# ---- frida: spawn + 捕获 hook ----
device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
captures = []


def on_message(m, d):
    if m.get('type') == 'send':
        p = m['payload']
        if p.get('type') == 'capture' and d is not None:
            captures.append(d)
            print(f"[capture] {len(d)} B via {p.get('source')}", flush=True)
        elif p.get('type') == 'info':
            print('[i]', p['msg'], flush=True)
    elif m.get('type') == 'error':
        print('[!]', m.get('description'), flush=True)


script = session.create_script(open(os.path.join(HERE, 'capture_stack.js'), encoding='utf-8').read())
script.on('message', on_message)
script.load()
device.resume(pid)

# ---- 等编辑器（含自动点警告框） ----
clicked = 0
editor = None
deadline = time.time() + 720
while time.time() < deadline and not editor:
    time.sleep(1.0)
    found = []

    def cb(h, lp):
        global clicked
        p2 = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(p2))
        if p2.value != pid:
            return True
        cls = class_of(h)
        if cls == 'TSchematicEditor':
            found.append(h)
            return False
        if cls in ('TMessageForm', 'TMessageBoxDlg'):
            buf = ctypes.create_unicode_buffer(64)
            user32.GetWindowTextW(h, buf, 64)

            def bcb(h2, lp2):
                c2 = ctypes.create_unicode_buffer(64)
                user32.GetClassNameW(h2, c2, 64)
                t2 = ctypes.create_unicode_buffer(64)
                user32.GetWindowTextW(h2, t2, 64)
                if c2.value in ('TButton', 'TBitBtn') and (t2.value.startswith('是') or t2.value.startswith('确') or t2.value.startswith('OK')):
                    user32.PostMessageW(h2, BM_CLICK, 0, 0)
                    print(f'[框] {buf.value} -> 点 {t2.value}', flush=True)
                return True
            user32.EnumChildWindows(h, WNDENUMPROC(bcb), 0)
        return True

    user32.EnumWindows(WNDENUMPROC(cb), 0)
    if found:
        editor = found[0]

print('[i] editor:', bool(editor), flush=True)

# 等完整捕获
deadline = time.time() + 30
while time.time() < deadline:
    if any(PATTERN in c and b'.ENDS' in c.upper() for c in captures):
        break
    time.sleep(2)
print(f'[i] 捕获 {len(captures)} 份', flush=True)
time.sleep(3)

# ---- 运行时读类 VMT ----
import json
try:
    vm = session.create_script(open(os.path.join(HERE, 'vmt_read.js'), encoding='utf-8').read())
    vm.on('message', lambda m, d: None)
    vm.load()
    r = vm.exports_sync.read()
    print(json.dumps(r, indent=1), flush=True)
    open(os.path.join(HERE, 'VMT_RESULT.json'), 'w').write(json.dumps(r))
except Exception as e:
    print('[vmt-err]', e, flush=True)

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(2)

user32 = ctypes.windll.user32
k32 = ctypes.windll.kernel32
WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
BM_CLICK = 0xF5


def class_of(h):
    b = ctypes.create_unicode_buffer(64)
    user32.GetClassNameW(h, b, 64)
    return b.value


# ---- frida: spawn + 捕获 hook ----
device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
captures = []


def on_message(m, d):
    if m.get('type') == 'send':
        p = m['payload']
        if p.get('type') == 'capture' and d is not None:
            captures.append(d)
            print(f"[capture] {len(d)} B via {p.get('source')}", flush=True)
        elif p.get('type') == 'info':
            print('[i]', p['msg'], flush=True)
    elif m.get('type') == 'error':
        print('[!]', m.get('description'), flush=True)


script = session.create_script(open(os.path.join(HERE, 'capture_stack.js'), encoding='utf-8').read())
script.on('message', on_message)
script.load()
device.resume(pid)

# ---- 等编辑器（含自动点警告框） ----
clicked = 0
editor = None
deadline = time.time() + 720
while time.time() < deadline and not editor:
    time.sleep(1.0)
    found = []

    def cb(h, lp):
        global clicked
        p2 = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(p2))
        if p2.value != pid:
            return True
        cls = class_of(h)
        if cls == 'TSchematicEditor':
            found.append(h)
            return False
        if cls in ('TMessageForm', 'TMessageBoxDlg'):
            buf = ctypes.create_unicode_buffer(64)
            user32.GetWindowTextW(h, buf, 64)

            def bcb(h2, lp2):
                c2 = ctypes.create_unicode_buffer(64)
                user32.GetClassNameW(h2, c2, 64)
                t2 = ctypes.create_unicode_buffer(64)
                user32.GetWindowTextW(h2, t2, 64)
                if c2.value in ('TButton', 'TBitBtn') and (t2.value.startswith('是') or t2.value.startswith('确') or t2.value.startswith('OK')):
                    user32.PostMessageW(h2, BM_CLICK, 0, 0)
                    print(f'[框] {buf.value} -> 点 {t2.value}', flush=True)
                return True
            user32.EnumChildWindows(h, WNDENUMPROC(bcb), 0)
        return True

    user32.EnumWindows(WNDENUMPROC(cb), 0)
    if found:
        editor = found[0]

print('[i] editor:', bool(editor), flush=True)

# 等完整捕获
deadline = time.time() + 30
while time.time() < deadline:
    if any(PATTERN in c and b'.ENDS' in c.upper() for c in captures):
        break
    time.sleep(2)
print(f'[i] 捕获 {len(captures)} 份', flush=True)
time.sleep(3)

# ---- 外部转储（ext_dump.py 已验证逻辑） ----
PROCESS_VM_READ = 0x0010
PROCESS_QUERY_INFORMATION = 0x0400
handle = k32.OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_INFORMATION, False, pid)
print('[dump] OpenProcess:', bool(handle), flush=True)


class MBI(ctypes.Structure):
    _fields_ = [('BaseAddress', ctypes.c_void_p), ('AllocationBase', ctypes.c_void_p),
                ('AllocationProtect', wt.DWORD), ('RegionSize', ctypes.c_size_t),
                ('State', wt.DWORD), ('Protect', wt.DWORD), ('Type', wt.DWORD)]


regions = []
addr = 0x10000
while addr < 0x7FFF0000:
    mbi = MBI()
    sz = k32.VirtualQueryEx(handle, ctypes.c_void_p(addr), ctypes.byref(mbi), ctypes.sizeof(mbi))
    if sz == 0:
        addr += 0x1000
        continue
    if mbi.State == 0x1000 and mbi.Protect in (0x02, 0x04, 0x20, 0x40, 0x08):
        regions.append((mbi.BaseAddress, mbi.RegionSize))
    addr = (mbi.BaseAddress or addr) + mbi.RegionSize
print(f'[dump] {len(regions)} 区, 总 {sum(r[1] for r in regions):,} B', flush=True)

blob = bytearray()
buf = ctypes.create_string_buffer(1 << 22)
for base, size in regions:
    off = 0
    while off < size:
        n = min(1 << 22, size - off)
        rd = ctypes.c_size_t(0)
        ok = k32.ReadProcessMemory(handle, ctypes.c_void_p(base + off), buf, n, ctypes.byref(rd))
        if ok and rd.value:
            blob.extend(buf.raw[:rd.value])
            off += rd.value
        else:
            blob.extend(b'\x00' * (size - off))
            off = size
k32.CloseHandle(handle)

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
open(OUT, 'wb').write(bytes(blob))
print(f'[dump] 已存 {OUT}: {len(blob):,} B', flush=True)
# 保存最佳明文
best = None
for c in captures:
    if PATTERN in c and b'.ENDS' in c.upper():
        if best is None or len(c) > len(best):
            best = c
if best:
    open(os.path.join(HERE, 'pt_good.bin'), 'wb').write(best)
    print('[i] pt_good.bin 已存', flush=True)
