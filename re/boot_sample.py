#!/usr/bin/env python
"""启动黄金窗口: Popen 后立刻 1.5s 间隔快照 40 份 —— 库装载/解密发生在启动期。"""
import ctypes
import ctypes.wintypes as wt
import time
import subprocess
import os

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
OUTDIR = os.path.join(HERE, 'boot')
os.makedirs(OUTDIR, exist_ok=True)
k32 = ctypes.windll.kernel32
user32 = ctypes.windll.user32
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
print(f'[i] pid={pid} 启动 @ {time.strftime("%H:%M:%S")}', flush=True)
time.sleep(3)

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


PT = b'SUBCKT DAC8820'
CT8 = bytes.fromhex('53f4d15e3cc941e6')
TMPL = bytes.fromhex('3277542c5a44645d4e4060')  # 80B 样板头 10B

for k in range(40):
    d = snap()
    open(os.path.join(OUTDIR, f'b{k}.bin'), 'wb').write(d)
    a = d.find(PT)
    b = d.find(CT8)
    c = d.find(TMPL)
    print(f'b{k} t+{time.time()-t0:.0f}s: {len(d):,}B 明文={"+%#x" % a if a>=0 else "-"} 密文={"+%#x" % b if b>=0 else "-"} 样板={"+%#x" % c if c>=0 else "-"}', flush=True)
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
                if c2.value in ('TButton', 'TBitBtn') and t2.value.startswith('是'):
                    user32.PostMessageW(h2, BM_CLICK, 0, 0)
                    print('   [点是]', flush=True)
                return True
            user32.EnumChildWindows(h, WNDENUMPROC(bcb), 0)
        return True
    user32.EnumWindows(WNDENUMPROC(cb), 0)
    time.sleep(1.5)

k32.CloseHandle(handle)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
print('[i] done', flush=True)
