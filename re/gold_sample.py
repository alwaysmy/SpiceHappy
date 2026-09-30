#!/usr/bin/env python
"""黄金窗口采样: 无注入进程 + Compile 自动化 + 300ms 间隔连续外部转储。
目标: 抓解密进行瞬间(密文/明文/密钥对象同存)。"""
import ctypes
import ctypes.wintypes as wt
import time
import subprocess
import os
import sys

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
TMP = r'C:\Users\dell\AppData\Local\Temp\tina_probe'
CIR = os.path.join(TMP, 'trig_DAC8820.cir')
OUTDIR = os.path.join(HERE, 'gold')
os.makedirs(OUTDIR, exist_ok=True)

user32 = ctypes.windll.user32
k32 = ctypes.windll.kernel32
WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
PROCESS_VM_READ = 0x0010
PROCESS_QUERY_INFORMATION = 0x0400


def class_of(h):
    b = ctypes.create_unicode_buffer(64)
    user32.GetClassNameW(h, b, 64)
    return b.value


def dump_mem(pid, path):
    handle = k32.OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_INFORMATION, False, pid)
    if not handle:
        return 0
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
        # 只抓堆区(private rw) —— 代码区已有 v1
        if mbi.State == 0x1000 and mbi.Protect == 0x04 and mbi.Type == 0x20000:
            regions.append((mbi.BaseAddress, mbi.RegionSize))
        addr = (mbi.BaseAddress or addr) + mbi.RegionSize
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
    open(path, 'wb').write(bytes(blob))
    return len(blob)


subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(2)
proc = subprocess.Popen([TINA])
pid = proc.pid
print(f'[i] pid={pid} (无注入)', flush=True)

# 等编辑器
editor = None
deadline = time.time() + 180
while time.time() < deadline and not editor:
    time.sleep(1)
    found = []

    def cb(h, lp):
        p2 = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(p2))
        if p2.value == pid and class_of(h) == 'TSchematicEditor':
            found.append(h)
            return False
        return True
    user32.EnumWindows(WNDENUMPROC(cb), 0)
    if found:
        editor = found[0]
print('[i] editor:', bool(editor), flush=True)
time.sleep(2)
user32.PostMessageW(editor, 0x111, 0x2C, 0)

netlist = None
deadline = time.time() + 20
while time.time() < deadline and not netlist:
    time.sleep(0.5)
    result = []

    def ncb(h, lp):
        if class_of(h) == 'TNetlistEditor':
            result.append(h)
            return False
        return True
    user32.EnumWindows(WNDENUMPROC(ncb), 0)
    if result:
        netlist = result[0]
print('[i] netlist:', bool(netlist), flush=True)

if netlist:
    time.sleep(2)
    print('[i] Compile! 高频采样开始', flush=True)
    user32.PostMessageW(netlist, 0x111, 0x187, 0)
    for k in range(8):
        p = os.path.join(OUTDIR, f'snap{k}.bin')
        n = dump_mem(pid, p)
        print(f'  snap{k}: {n:,} B', flush=True)
        time.sleep(0.3)

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
print('[i] done. 搜索明文...', flush=True)
needle_pt = b'SUBCKT DAC8820'
needle_ct = bytes.fromhex('53f4d15e3cc941e6')
for k in range(8):
    p = os.path.join(OUTDIR, f'snap{k}.bin')
    if not os.path.exists(p):
        continue
    d = open(p, 'rb').read()
    a = d.find(needle_pt)
    b = d.find(needle_ct)
    print(f'snap{k}: 明文={"%#x" % a if a >= 0 else "无"} 密文={"%#x" % b if b >= 0 else "无"}', flush=True)
