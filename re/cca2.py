#!/usr/bin/env python
"""重汇编黄金窗口: 改密文 → 启动 → 自动点'是'重汇编 → 每2s快照 → 找密文/明文同存帧。
用法: python cca2.py <offset|noflip>"""
import ctypes
import ctypes.wintypes as wt
import time
import subprocess
import os
import sys

ARG = sys.argv[1] if len(sys.argv) > 1 else 'noflip'
TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
TMP = r'C:\Users\dell\AppData\Local\Temp\tina_probe'
SRC = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\SPICELIB\DAC882X.lib'
LIBCOPY = os.path.join(TMP, 'trig_DAC882X.lib')
CIR = os.path.join(TMP, 'trig_DAC8820.cir')
OUTDIR = os.path.join(HERE, 'ra')

data = bytearray(open(SRC, 'rb').read())
tag = 'orig'
if ARG != 'noflip':
    OFF = int(ARG)
    data[0x15 + OFF] ^= 1
    tag = f'f{OFF}'
os.makedirs(OUTDIR, exist_ok=True)
open(LIBCOPY, 'wb').write(bytes(data))
open(CIR, 'w').write(f'* trig\nX1 n1 n2 DAC8820\n.include {LIBCOPY}\n.end\n')
print(f'[i] 副本[{tag}] 就绪', flush=True)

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
clicked = 0
editor = None
deadline = time.time() + 300
while time.time() < deadline and not editor:
    time.sleep(1)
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
        if cls == 'TMessageForm':
            buf = ctypes.create_unicode_buffer(64)
            user32.GetWindowTextW(h, buf, 64)

            def bcb(h2, lp2):
                c2 = ctypes.create_unicode_buffer(64)
                user32.GetClassNameW(h2, c2, 64)
                t2 = ctypes.create_unicode_buffer(64)
                user32.GetWindowTextW(h2, t2, 64)
                if c2.value in ('TButton', 'TBitBtn') and t2.value.startswith('是'):
                    user32.PostMessageW(h2, BM_CLICK, 0, 0)
                    print(f'[重汇编] 点是 @ {time.strftime("%H:%M:%S")}', flush=True)
                return True
            user32.EnumChildWindows(h, WNDENUMPROC(bcb), 0)
        return True
    user32.EnumWindows(WNDENUMPROC(cb), 0)
    if found:
        editor = found[0]
print('[i] editor:', bool(editor), flush=True)

# 编辑器出现后(重汇编可能仍在后台继续), 快照 30 份 x 2s
handle = k32.OpenProcess(0x10 | 0x400, False, pid)


class MBI(ctypes.Structure):
    _fields_ = [('BaseAddress', ctypes.c_void_p), ('AllocationBase', ctypes.c_void_p),
                ('AllocationProtect', wt.DWORD), ('RegionSize', ctypes.c_size_t),
                ('State', wt.DWORD), ('Protect', wt.DWORD), ('Type', wt.DWORD)]


def snap(path):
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
    d = bytes(blob)
    open(path, 'wb').write(d)
    return d


PT = b'SUBCKT DAC8820'
CT8 = bytes.fromhex('53f4d15e3cc941e6')
CT8f = bytes((data[0x15 + i] if i == 0 else data[0x15 + i]) for i in range(8))
if ARG != 'noflip':
    CT8f = bytes(data[0x15:0x15 + 8])

for k in range(30):
    d = snap(os.path.join(OUTDIR, f'{tag}_s{k}.bin'))
    a = d.find(PT)
    b = d.find(CT8f)
    print(f's{k}: {len(d):,}B 明文={"Y" if a>=0 else "-"} 密文={"Y" if b>=0 else "-"}', flush=True)
    time.sleep(2)

k32.CloseHandle(handle)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
print('[i] done', flush=True)
