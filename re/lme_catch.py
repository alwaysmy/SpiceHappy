#!/usr/bin/env python
"""终极捕获: 冷路径库 lme49724 —— Compile 必须解密正文。
Compile 前基线快照 + Compile 后密集快照 → 找 LM49724 明文/密文同存帧。"""
import ctypes
import ctypes.wintypes as wt
import time
import subprocess
import os

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
TMP = r'C:\Users\dell\AppData\Local\Temp\tina_probe'
SRC = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\SPICELIB\lme49724.lib'
LIBCOPY = os.path.join(TMP, 'trig_LME.lib')
CIR = os.path.join(TMP, 'trig_LME.cir')
OUTDIR = os.path.join(HERE, 'lme')
os.makedirs(OUTDIR, exist_ok=True)
open(LIBCOPY, 'wb').write(open(SRC, 'rb').read())
# IND: LME49724 主模型 8 引脚左右(名字列表 CMRR+/D_IDEAL/... 是子电路家族)
open(CIR, 'w').write(f'* trig LME\nX1 n1 n2 n3 n4 n5 n6 n7 n8 LME49724\n.include {LIBCOPY}\n.end\n')
print('[i] 冷库触发就绪', flush=True)

user32 = ctypes.windll.user32
k32 = ctypes.windll.kernel32
WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
BM_CLICK = 0xF5


def class_of(h):
    b = ctypes.create_unicode_buffer(64)
    user32.GetClassNameW(h, b, 64)
    return b.value


subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(2)
proc = subprocess.Popen([TINA])
pid = proc.pid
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

handle = k32.OpenProcess(0x10 | 0x400, False, pid)


class MBI(ctypes.Structure):
    _fields_ = [('BaseAddress', ctypes.c_void_p), ('AllocationBase', ctypes.c_void_p),
                ('AllocationProtect', wt.DWORD), ('RegionSize', ctypes.c_size_t),
                ('State', wt.DWORD), ('Protect', wt.DWORD), ('Type', wt.DWORD)]


def snap():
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
    return bytes(blob)


PT = b'LME49724'
CT8 = bytes.fromhex('8e5cc7af3c1db547')

# Compile 前基线
d = snap()
open(os.path.join(OUTDIR, 'pre.bin'), 'wb').write(d)
print(f'pre: {d.count(PT)} 处 LME49724, 密文 {"Y" if d.find(CT8)>=0 else "无"}', flush=True)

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
    # Compile 密集快照(每0.6s x 20)
    user32.PostMessageW(netlist, 0x111, 0x187, 0)
    for k in range(20):
        d = snap()
        open(os.path.join(OUTDIR, f'c{k}.bin'), 'wb').write(d)
        a = d.find(CT8)
        pc = d.count(PT)
        print(f'c{k}: LME49724={pc} 密文={"%#x" % a if a>=0 else "-"}', flush=True)
        time.sleep(0.6)

k32.CloseHandle(handle)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
print('[i] done', flush=True)
