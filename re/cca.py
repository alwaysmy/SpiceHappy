#!/usr/bin/env python
"""选择密文攻击: 改 trig 副本密文 1 字节 → 抓解密缓冲 → diff 原输出。
用法: python cca.py <offset>   (密文体偏移)
"""
import ctypes
import ctypes.wintypes as wt
import time
import subprocess
import os
import sys

OFF = int(sys.argv[1]) if len(sys.argv) > 1 else 0
TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
TMP = r'C:\Users\dell\AppData\Local\Temp\tina_probe'
SRC = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\SPICELIB\DAC882X.lib'
LIBCOPY = os.path.join(TMP, 'trig_DAC882X.lib')
CIR = os.path.join(TMP, 'trig_DAC8820.cir')
OUT = os.path.join(HERE, f'cca_{OFF}.bin')

# 构造改动副本: 密文体 OFF 字节 XOR 1
data = bytearray(open(SRC, 'rb').read())
data[0x15 + OFF] ^= 1
open(LIBCOPY, 'wb').write(bytes(data))
open(CIR, 'w').write(f'* trig\nX1 n1 n2 DAC8820\n.include {LIBCOPY}\n.end\n')
print(f'[i] 密文体[{OFF}] 翻转 → 副本就绪', flush=True)

user32 = ctypes.windll.user32
k32 = ctypes.windll.kernel32
WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(2)
proc = subprocess.Popen([TINA])
pid = proc.pid


def class_of(h):
    b = ctypes.create_unicode_buffer(64)
    user32.GetClassNameW(h, b, 64)
    return b.value


editor = None
deadline = time.time() + 120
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
    user32.PostMessageW(netlist, 0x111, 0x187, 0)
    time.sleep(6)

# 外部转储
handle = k32.OpenProcess(0x10 | 0x400, False, pid)


class MBI(ctypes.Structure):
    _fields_ = [('BaseAddress', ctypes.c_void_p), ('AllocationBase', ctypes.c_void_p),
                ('AllocationProtect', wt.DWORD), ('RegionSize', ctypes.c_size_t),
                ('State', wt.DWORD), ('Protect', wt.DWORD), ('Type', wt.DWORD)]


regions = []
addr = 0x10000
while addr < 0x7FFF0000:
    mbi = MBI()
    if k32.VirtualQueryEx(handle, ctypes.c_void_p(addr), ctypes.byref(mbi), ctypes.sizeof(mbi)) == 0:
        addr += 0x1000
        continue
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
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
open(OUT, 'wb').write(bytes(blob))
i = bytes(blob).find(b'SUBCKT DAC8820')
print(f'[i] {OUT} {len(blob):,}B 明文 @ {hex(i) if i>=0 else "无"}', flush=True)
