#!/usr/bin/env python
"""外部全量内存转储：ctypes ReadProcessMemory，目标进程零足迹。
用法: python ext_dump.py <tsc路径> <输出bin>
流程: 等 TSchematicEditor 出现(加载完成) → 遍历 rw- 区 → 整段 ReadProcessMemory → 落盘。
"""
import ctypes
import ctypes.wintypes as wt
import time
import subprocess
import sys
import os
import json

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = sys.argv[1] if len(sys.argv) > 1 else r'C:\Users\dell\AppData\Local\Temp\tina_probe\flip_test.tsc'
OUT = sys.argv[2] if len(sys.argv) > 2 else r'D:\WorkDesigns\3_WorkTools\SpiceHappy-tina-re\re\ext_dump.bin'

PROCESS_VM_READ = 0x0010
PROCESS_QUERY_INFORMATION = 0x0400
k32 = ctypes.windll.kernel32
user32 = ctypes.windll.user32

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(2)
proc = subprocess.Popen([TINA, TSC])
pid = proc.pid
print(f'[i] pid={pid}', flush=True)


def class_of(h):
    b = ctypes.create_unicode_buffer(64)
    user32.GetClassNameW(h, b, 64)
    return b.value


editor = None
deadline = time.time() + 60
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
    user32.EnumWindows(ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)(cb), 0)
    if found:
        editor = found[0]
print('[i] editor:', bool(editor), flush=True)
time.sleep(2)

handle = k32.OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_INFORMATION, False, pid)
print('[i] OpenProcess:', bool(handle), flush=True)

# 遍历内存区域
class MBI(ctypes.Structure):
    _fields_ = [('BaseAddress', ctypes.c_void_p), ('AllocationBase', ctypes.c_void_p),
                ('AllocationProtect', wt.DWORD), ('RegionSize', ctypes.c_size_t),
                ('State', wt.DWORD), ('Protect', wt.DWORD), ('Type', wt.DWORD)]


regions = []
addr = 0x10000
MEM_COMMIT = 0x1000
while addr < 0x7FFF0000:
    mbi = MBI()
    sz = k32.VirtualQueryEx(handle, ctypes.c_void_p(addr), ctypes.byref(mbi), ctypes.sizeof(mbi))
    if sz == 0:
        addr += 0x1000
        continue
    if mbi.State == MEM_COMMIT and mbi.Protect in (0x02, 0x04, 0x20, 0x40, 0x08):  # READONLY/READWRITE/EXEC_R/EXEC_RW/WRITECOPY
        regions.append((mbi.BaseAddress, mbi.RegionSize))
    addr = (mbi.BaseAddress or addr) + mbi.RegionSize
print(f'[i] 可读区域 {len(regions)} 个, 总 {sum(r[1] for r in regions):,} B', flush=True)

blob = bytearray()
meta = []
buf = ctypes.create_string_buffer(1 << 22)
for base, size in regions:
    start = len(blob)
    off = 0
    while off < size:
        n = min(1 << 22, size - off)
        read = ctypes.c_size_t(0)
        ok = k32.ReadProcessMemory(handle, ctypes.c_void_p(base + off), buf, n, ctypes.byref(read))
        if ok and read.value:
            blob.extend(buf.raw[:read.value])
            off += read.value
        else:
            blob.extend(b'\x00' * (size - off))
            off = size
    meta.append({'start': start, 'end': len(blob), 'base': hex(base), 'size': size})
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
k32.CloseHandle(handle)
open(OUT, 'wb').write(bytes(blob))
json.dump(meta, open(OUT + '.json', 'w'))
print(f'[i] 已存 {OUT}: {len(blob):,} B', flush=True)
