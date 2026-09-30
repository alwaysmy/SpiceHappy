#!/usr/bin/env python
"""脱壳镜像 dump: 跑一次完整仿真后, 外部 ReadProcessMemory 全模块映像。
ASProtect 按需解密代码页 —— 仿真执行过 SPICE 引擎 → 引擎代码页已解密 → dump 捕获。
对比 v1 dump(仅编辑器打开) 可分离出"仿真才解密"的页。"""
import ctypes
import ctypes.wintypes as wt
import time
import subprocess
import os

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\flip_test.tsc'
HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, 'tina_unpacked_sim.bin')
MOD_SIZE = 0x1E17000
BASE = 0x400000

user32 = ctypes.windll.user32
k32 = ctypes.windll.kernel32
WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)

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
time.sleep(3)

# 先 dump 一次(仿真前基线)
handle = k32.OpenProcess(0x10 | 0x400, False, pid)
buf = ctypes.create_string_buffer(1 << 20)


def dump_module(path):
    blob = bytearray(MOD_SIZE)
    off = 0
    while off < MOD_SIZE:
        n = min(1 << 20, MOD_SIZE - off)
        rd = ctypes.c_size_t(0)
        ok = k32.ReadProcessMemory(handle, ctypes.c_void_p(BASE + off), buf, n, ctypes.byref(rd))
        if ok and rd.value:
            blob[off:off + rd.value] = buf.raw[:rd.value]
        off += n
    open(path, 'wb').write(bytes(blob))
    return sum(1 for i in range(0, MOD_SIZE, 0x1000) if any(blob[i:i+0x1000]))


pages_pre = dump_module(os.path.join(HERE, 'tina_pre_sim.bin'))
print(f'[pre] 非零页: {pages_pre}', flush=True)

# 触发仿真(瞬态 0xAB + 确定), 让 SPICE 引擎跑
for attempt in range(3):
    user32.PostMessageW(editor, 0x111, 0xAB, 0)
    time.sleep(2)
    dlg = None
    dl = time.time() + 6
    while time.time() < dl and not dlg:
        res = []

        def dcb(h, lp):
            if class_of(h) == 'TTranAnalDlg':
                res.append(h)
                return False
            return True
        user32.EnumWindows(WNDENUMPROC(dcb), 0)
        if res:
            dlg = res[0]
        time.sleep(0.3)
    if dlg:
        ok = []

        def bcb(h, lp):
            c2 = ctypes.create_unicode_buffer(64)
            user32.GetClassNameW(h, c2, 64)
            t2 = ctypes.create_unicode_buffer(64)
            user32.GetWindowTextW(h, t2, 64)
            if c2.value == 'TBitBtn' and '确定' in t2.value:
                ok.append(h)
                return False
            return True
        user32.EnumChildWindows(dlg, WNDENUMPROC(bcb), 0)
        if ok:
            user32.PostMessageW(ok[0], 0xF5, 0, 0)
            print(f'[sim{attempt}] 已启动', flush=True)
    # 等结果窗口(TDFWindow = 曲线图出现 = 仿真完成)
    tdf = None
    dl = time.time() + 60
    while time.time() < dl and not tdf:
        res = []

        def tcb(h, lp):
            if class_of(h) == 'TDFWindow':
                res.append(h)
                return False
            return True
        user32.EnumWindows(WNDENUMPROC(tcb), 0)
        if res:
            tdf = res[0]
        time.sleep(1)
    if tdf:
        print(f'[sim{attempt}] TDFWindow 出现 = 仿真完成', flush=True)
        break

time.sleep(3)
pages_post = dump_module(OUT)
print(f'[post] 非零页: {pages_post} -> {OUT}', flush=True)

k32.CloseHandle(handle)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)

# 对比: 仿真才解密的页
pre = open(os.path.join(HERE, 'tina_pre_sim.bin'), 'rb').read()
post = open(OUT, 'rb').read()
new_pages = []
for i in range(0, MOD_SIZE, 0x1000):
    p = pre[i:i+0x1000]
    q = post[i:i+0x1000]
    if q != p and any(q) and not any(p):
        new_pages.append(i)
    elif q != p and any(q):
        new_pages.append(i)
print(f'[diff] 变化页: {len(new_pages)}', flush=True)
if new_pages:
    print('前 20 个变化页 RVA:', [hex(p) for p in new_pages[:20]])
