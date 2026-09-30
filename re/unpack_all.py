#!/usr/bin/env python
"""全分析类型脱壳: 对每种分析(tran/ac/dc/noise/fourier)各触发一次, 每次后 dump 增量。
ASProtect 按需解密 —— 不同分析路径解密不同引擎代码。合并所有时刻 = 最大化解密覆盖。"""
import ctypes
import ctypes.wintypes as wt
import time
import subprocess
import os

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\flip_test.tsc'
HERE = os.path.dirname(os.path.abspath(__file__))
OUTDIR = os.path.join(HERE, 'unpack')
os.makedirs(OUTDIR, exist_ok=True)
MOD_SIZE = 0x1E17000
BASE = 0x400000

user32 = ctypes.windll.user32
k32 = ctypes.windll.kernel32
WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)

# 分析命令 ID(研究档案): 瞬态 0xAB / AC 0xA7 / DC传输 0xA2 / 噪声 0xC2 / 傅立叶 0xAE
ANALYSES = [('tran', 0xAB), ('ac', 0xA7), ('dc', 0xA2), ('noise', 0xC2), ('fourier', 0xAE)]


def class_of(h):
    b = ctypes.create_unicode_buffer(64)
    user32.GetClassNameW(h, b, 64)
    return b.value


def find_win(cls, pid):
    res = []

    def cb(h, lp):
        p2 = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(p2))
        if p2.value == pid and class_of(h) == cls:
            res.append(h)
            return False
        return True
    user32.EnumWindows(WNDENUMPROC(cb), 0)
    return res[0] if res else None


def click_ok(pid):
    """对任何出现的分析参数对话框/消息框点确定。"""
    for cls in ('TTranAnalDlg', 'TACAnalDlg', 'TDCAnalDlg', 'TNoiseAnalDlg',
                'TFourierAnalDlg', 'TMessageForm', 'TAnalysisDlg'):
        dlg = find_win(cls, pid)
        if not dlg:
            continue
        ok = []

        def bcb(h, lp):
            c2 = ctypes.create_unicode_buffer(64)
            user32.GetClassNameW(h, c2, 64)
            t2 = ctypes.create_unicode_buffer(64)
            user32.GetWindowTextW(h, t2, 64)
            if c2.value in ('TBitBtn', 'TButton') and ('确定' in t2.value or t2.value.startswith('OK')):
                ok.append(h)
                return False
            return True
        user32.EnumChildWindows(dlg, WNDENUMPROC(bcb), 0)
        if ok:
            user32.PostMessageW(ok[0], 0xF5, 0, 0)
            return True
        # 对话框无按钮: 关掉
        user32.PostMessageW(dlg, 0x0010, 0, 0)
    return False


subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(2)
proc = subprocess.Popen([TINA, TSC])
pid = proc.pid
print(f'[i] pid={pid}', flush=True)
editor = None
deadline = time.time() + 120
while time.time() < deadline and not editor:
    time.sleep(1)
    editor = find_win('TSchematicEditor', pid)
print('[i] editor:', bool(editor), flush=True)
time.sleep(3)

handle = k32.OpenProcess(0x10 | 0x400, False, pid)
buf = ctypes.create_string_buffer(1 << 20)
merged = bytearray(MOD_SIZE)  # 0 = 未知, 用累积方式: 任何时刻非零即保留


def dump_into(merged):
    off = 0
    while off < MOD_SIZE:
        n = min(1 << 20, MOD_SIZE - off)
        rd = ctypes.c_size_t(0)
        ok = k32.ReadProcessMemory(handle, ctypes.c_void_p(BASE + off), buf, n, ctypes.byref(rd))
        if ok and rd.value:
            chunk = buf.raw[:rd.value]
            # 合并: 目标为零而新非零 → 写入
            for i in range(0, len(chunk), 0x1000):
                pg_old = merged[off+i:off+i+0x1000]
                pg_new = chunk[i:i+0x1000]
                if not any(pg_old) and any(pg_new):
                    merged[off+i:off+i+len(pg_new)] = pg_new
        off += n


dump_into(merged)
base_pages = sum(1 for i in range(0, MOD_SIZE, 0x1000) if any(merged[i:i+0x1000]))
print(f'[base] 非零页 {base_pages}', flush=True)

for name, cmd in ANALYSES:
    # 关掉可能残留的结果窗口
    for cls in ('TDFWindow',):
        w = find_win(cls, pid)
        if w:
            user32.PostMessageW(w, 0x0010, 0, 0)
            time.sleep(0.5)
    user32.PostMessageW(editor, 0x111, cmd, 0)
    time.sleep(2)
    clicked_any = False
    for _ in range(8):
        if click_ok(pid):
            clicked_any = True
            break
        time.sleep(0.7)
    # 等计算(TDFWindow 或 8s)
    tdf = None
    dl = time.time() + 45
    while time.time() < dl and not tdf:
        tdf = find_win('TDFWindow', pid)
        if not tdf:
            click_ok(pid)  # 过程中可能弹错误框
        time.sleep(1)
    time.sleep(2)
    dump_into(merged)
    pages = sum(1 for i in range(0, MOD_SIZE, 0x1000) if any(merged[i:i+0x1000]))
    print(f'[{name}] cmd={cmd:#x} clicked={clicked_any} TDF={bool(tdf)} 累计非零页 {pages}', flush=True)
    # 再点一轮可能的错误框
    click_ok(pid)

k32.CloseHandle(handle)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
out = os.path.join(OUTDIR, 'tina_unpacked_max.bin')
open(out, 'wb').write(bytes(merged))
pages = sum(1 for i in range(0, MOD_SIZE, 0x1000) if any(merged[i:i+0x1000]))
print(f'[done] {out}: 非零页 {pages}/{MOD_SIZE//0x1000}', flush=True)
