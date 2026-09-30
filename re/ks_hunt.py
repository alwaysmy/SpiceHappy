#!/usr/bin/env python
"""步骤1: 重汇编瞬间捕 keystream 缓冲。
touch 库文件 → TINA 启动弹重汇编警告 → 自动点是 → 0.3s 快照 → 搜 ct^crib 的 96B。
同时搜密文头(确认文件读入)与明文 crib(确认解密发生)。"""
import ctypes
import ctypes.wintypes as wt
import time
import subprocess
import os

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
SRC = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\SPICELIB\DAC882X.lib'
HERE = os.path.dirname(os.path.abspath(__file__))
OUTDIR = os.path.join(HERE, 'ks_hunt')
os.makedirs(OUTDIR, exist_ok=True)

now = time.time()
os.utime(SRC, (now, now))
print('[i] touch 完成 → 触发重汇编', flush=True)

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
t0 = time.time()
proc = subprocess.Popen([TINA])
pid = proc.pid
time.sleep(2.0)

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
        if mbi.State == 0x1000 and mbi.Protect in (0x02, 0x04, 0x20, 0x40):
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


CT = open(SRC, 'rb').read()
crib = b'*' * 77 + b'\x0d\x0d\x0a' + b'* (C) Copyright '
KS = bytes(a ^ b for a, b in zip(CT[21:21 + 96], crib))
KS32, KS16, KS8 = KS[:32], KS[:16], KS[:8]
CT8 = CT[21:29]

for k in range(40):
    def cb(h, lp):
        p2 = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(p2))
        if p2.value == pid and class_of(h) == 'TMessageForm':
            def bcb(h2, lp2):
                c2 = ctypes.create_unicode_buffer(64)
                user32.GetClassNameW(h2, c2, 64)
                t2 = ctypes.create_unicode_buffer(64)
                user32.GetWindowTextW(h2, t2, 64)
                if c2.value in ('TButton', 'TBitBtn') and (t2.value.startswith('是') or t2.value.startswith('确')):
                    user32.PostMessageW(h2, BM_CLICK, 0, 0)
                return True
            user32.EnumChildWindows(h, WNDENUMPROC(bcb), 0)
        return True
    user32.EnumWindows(WNDENUMPROC(cb), 0)
    d = snap()
    open(os.path.join(OUTDIR, f'k{k}.bin'), 'wb').write(d)
    a32, a16, a8, c8 = d.find(KS32), d.find(KS16), d.find(KS8), d.find(CT8)
    pt = d.find(crib[:48])
    fmt = lambda v: ('%#x' % v) if v >= 0 else '-'
    print(f'k{k} t+{time.time()-t0:.1f}s {len(d)//1024//1024}MB ks32={fmt(a32)} ks16={fmt(a16)} ks8={fmt(a8)} ct8={fmt(c8)} crib48={fmt(pt)}', flush=True)
    if a16 >= 0:
        print('★ KEYSTREAM 16B 命中! 停止并保存上下文', flush=True)
        ctx = d[max(0, a16 - 256):a16 + 512]
        open(os.path.join(OUTDIR, 'ks_context.bin'), 'wb').write(ctx)
        open(os.path.join(OUTDIR, 'ks_addr.txt'), 'w').write(f'{a16:#x}')
        break
    time.sleep(0.3)

k32.CloseHandle(handle)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
print('[done]', flush=True)
