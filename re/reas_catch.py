#!/usr/bin/env python
"""重汇编解密捕获: touch SPICELIB 原件 → 启动弹警告 → 自动点是 → 0.3s×30 超密快照。
重汇编是唯一全文读 .lib 解密的时机。"""
import ctypes
import ctypes.wintypes as wt
import time
import subprocess
import os

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
SRC = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\SPICELIB\DAC882X.lib'
OUTDIR = os.path.join(HERE, 'reas')
os.makedirs(OUTDIR, exist_ok=True)

# touch 原件 mtime(内容不变)
now = time.time()
os.utime(SRC, (now, now))
print('[i] 已 touch DAC882X.lib → 将触发重汇编', flush=True)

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
time.sleep(2.5)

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
        # 抓所有可读私有(不只 0x04)——重汇编可能用 r--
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


CT8 = bytes.fromhex('53f4d15e3cc941e6')
PT = b'SUBCKT DAC8820'
clicked = {'v': False}

for k in range(24):
    # 自动点警告框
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
                    if not clicked['v']:
                        clicked['v'] = True
                        print(f'[{time.time()-t0:.1f}s] 点了按钮', flush=True)
                return True
            user32.EnumChildWindows(h, WNDENUMPROC(bcb), 0)
        return True
    user32.EnumWindows(WNDENUMPROC(cb), 0)
    d = snap()
    open(os.path.join(OUTDIR, f'r{k}.bin'), 'wb').write(d)
    a = d.find(CT8)
    bpos = d.find(PT)
    print(f'r{k} t+{time.time()-t0:.1f}s: {len(d):,}B 密文={"%#x" % a if a>=0 else "-"} 明文={"%#x" % bpos if bpos>=0 else "-"}', flush=True)
    time.sleep(0.3)

k32.CloseHandle(handle)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
print('[i] done', flush=True)
