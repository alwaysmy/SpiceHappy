"""无 frida 干净重汇编: 外部点'是', 等编辑器出现 = 重汇编完成。"""
import ctypes, time, subprocess, sys
import ctypes.wintypes as wt
TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\flip_test.tsc'
user32 = ctypes.windll.user32
BM_CLICK = 0xF5

proc = subprocess.Popen([TINA, TSC])
pid = proc.pid
print(f'[i] pid={pid} (无注入)', flush=True)

def class_of(h):
    b = ctypes.create_unicode_buffer(64); user32.GetClassNameW(h, b, 64); return b.value

WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
clicked = {'n': 0, 'err': 0}
editor = None
deadline = time.time() + 900  # 15 分钟
while time.time() < deadline and not editor:
    time.sleep(1.0)
    found = []
    def cb(h, lp):
        p2 = wt.DWORD(); user32.GetWindowThreadProcessId(h, ctypes.byref(p2))
        if p2.value != pid: return True
        cls = class_of(h)
        if cls == 'TSchematicEditor':
            found.append(h); return False
        if cls in ('TMessageForm', 'TMessageBoxDlg'):
            buf = ctypes.create_unicode_buffer(64); user32.GetWindowTextW(h, buf, 64)
            # Protection Error 或其他错误框: 点确定关闭
            if 'Error' in buf.value or '错误' in buf.value:
                def ecb(h2, lp2):
                    c2 = ctypes.create_unicode_buffer(64); user32.GetClassNameW(h2, c2, 64)
                    if c2.value in ('TButton', 'TBitBtn'):
                        user32.PostMessageW(h2, BM_CLICK, 0, 0)
                    return True
                user32.EnumChildWindows(h, WNDENUMPROC(ecb), 0)
                clicked['err'] += 1
                print(f'[框] {cls}: {buf.value} -> 点确定', flush=True)
                return True
            # 警告框(重汇编): 点 '是(Y)'
            def bcb(h2, lp2):
                c2 = ctypes.create_unicode_buffer(64); user32.GetClassNameW(h2, c2, 64)
                t2 = ctypes.create_unicode_buffer(64); user32.GetWindowTextW(h2, t2, 64)
                if c2.value in ('TButton', 'TBitBtn') and (t2.value.startswith('是') or t2.value.startswith('&Yes') or t2.value.startswith('Y')):
                    user32.PostMessageW(h2, BM_CLICK, 0, 0)
                    clicked['n'] += 1
                    print(f'[重汇编] 已点是 (第{clicked["n"]}次) @ {time.strftime("%H:%M:%S")}', flush=True)
                return True
            user32.EnumChildWindows(h, WNDENUMPROC(bcb), 0)
        return True
    user32.EnumWindows(WNDENUMPROC(cb), 0)
    if found: editor = found[0]

if editor:
    print(f'[OK] 编辑器出现 @ {time.strftime("%H:%M:%S")} —— 重汇编完成, 数据库已重建', flush=True)
    time.sleep(3)
    user32.PostMessageW(editor, 0x0012, 0, 0)  # WM_CLOSE
    time.sleep(3)
else:
    print('[!!] 15 分钟内编辑器未出现', flush=True)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
