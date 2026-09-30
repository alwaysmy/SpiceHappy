#!/usr/bin/env python
"""高速堆扫描: 只抓私有 RW 页(~15MB, 150ms 周期), 从进程启动抓重汇编解密瞬间。
搜索: 密码对象(P态+版本5+方法指针) 与 keystream(16B)。"""
import ctypes
import ctypes.wintypes as wt
import time
import subprocess
import os

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
SRC = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\SPICELIB\DAC882X.lib'
HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, 'fast_ks.bin')

now = time.time()
os.utime(SRC, (now, now))
user32 = ctypes.windll.user32
k32 = ctypes.windll.kernel32
WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
BM_CLICK = 0xF5

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)
t0 = time.time()
proc = subprocess.Popen([TINA])
pid = proc.pid
time.sleep(1.2)  # 尽早开始

handle = k32.OpenProcess(0x10 | 0x400, False, pid)


class MBI(ctypes.Structure):
    _fields_ = [('BaseAddress', ctypes.c_void_p), ('AllocationBase', ctypes.c_void_p),
                ('AllocationProtect', wt.DWORD), ('RegionSize', ctypes.c_size_t),
                ('State', wt.DWORD), ('Protect', wt.DWORD), ('Type', wt.DWORD)]


# 预枚举私有 RW 页(重汇编期间布局基本稳定)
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
print(f'[i] 私有RW区 {len(regions)} 个, 总 {sum(r[1] for r in regions)//1024//1024}MB', flush=True)

CT = open(SRC, 'rb').read()
crib = b'*' * 77 + b'\x0d\x0d\x0a' + b'* (C) Copyright '
KS16 = bytes(a ^ b for a, b in zip(CT[21:37], crib[:16]))

import struct
buf = ctypes.create_string_buffer(1 << 22)
best = []
for k in range(120):
    # 自动点是
    def cb(h, lp):
        p2 = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(p2))
        if p2.value == pid and class_of_(h) == 'TMessageForm':
            def bcb(h2, lp2):
                c2 = ctypes.create_unicode_buffer(64)
                user32.GetClassNameW(h2, c2, 64)
                t2 = ctypes.create_unicode_buffer(64)
                user32.GetWindowTextW(h2, t2, 64)
                if c2.value in ('TButton', 'TBitBtn') and t2.value.startswith(('是', '确')):
                    user32.PostMessageW(h2, BM_CLICK, 0, 0)
                return True
            user32.EnumChildWindows(h, WNDENUMPROC(bcb), 0)
        return True
    user32.EnumWindows(WNDENUMPROC(cb), 0)
    # 快扫
    hit = False
    for base, size in regions:
        off = 0
        while off < size:
            n = min(1 << 22, size - off)
            rd = ctypes.c_size_t(0)
            ok = k32.ReadProcessMemory(handle, ctypes.c_void_p(base + off), buf, n, ctypes.byref(rd))
            if ok and rd.value:
                chunk = buf.raw[:rd.value]
                if KS16 in chunk or chunk.find(KS16) >= 0:
                    i = chunk.find(KS16)
                    print(f'★ t+{time.time()-t0:.2f}s KS16 @{(base+off+i):#x}', flush=True)
                    open(OUT, 'wb').write(chunk[max(0,i-512):i+1024])
                    hit = True
                    break
                # 密码对象: 版本5+方法指针
                for j in range(0, len(chunk) - 0xc4, 4):
                    if chunk[j+0xb8] == 5 and struct.unpack_from('<I', chunk, j+0xc0)[0] in range(0x551000, 0x571000):
                        P = struct.unpack_from('<8I', chunk, j + 0x98)
                        if len(set(P)) >= 6:
                            print(f'◆ t+{time.time()-t0:.2f}s 密码对象 @{(base+off+j):#x} P={[hex(x) for x in P]}', flush=True)
                            best.append((base + off + j, P))
            off += n
        if hit:
            break
    if hit:
        break
    if k % 20 == 0:
        print(f'..k{k} t+{time.time()-t0:.1f}s', flush=True)
    time.sleep(0.15)

k32.CloseHandle(handle)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
print(f'[done] 密码对象 {len(best)} 个', flush=True)


def class_of_(h):
    b = ctypes.create_unicode_buffer(64)
    user32.GetClassNameW(h, b, 64)
    return b.value
