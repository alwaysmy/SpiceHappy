# 测试：spawn 后立即挂 ShowWindow hook（进程内，非 replace），把后续显示请求改为 SW_HIDE，
# 观察 TINA 能否正常完成初始化（早前 replace 版本会卡死启动链）。
import frida
import time
import subprocess
import ctypes
import ctypes.wintypes as wt

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\dac8820.tsc'
user32 = ctypes.windll.user32


def class_of(h):
    buf = ctypes.create_unicode_buffer(64)
    user32.GetClassNameW(h, buf, 64)
    return buf.value


def title_of(h):
    buf = ctypes.create_unicode_buffer(128)
    user32.GetWindowTextW(h, buf, 128)
    return buf.value


def report_visible(pid):
    rows = []

    def cb(h, lp):
        p = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(p))
        if p.value == pid and user32.IsWindowVisible(h):
            r = wt.RECT()
            user32.GetWindowRect(h, ctypes.byref(r))
            on_screen = r.right > -30000
            rows.append((class_of(h), title_of(h), on_screen, (r.left, r.top)))
        return True

    user32.EnumWindows(ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)(cb), 0)
    return rows


HOOK = open(r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tools\tina-run\tina_hide.js', encoding='utf-8').read()

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)

device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
script = session.create_script(HOOK)


def on_msg(m, d):
    if m.get('type') == 'send':
        print('[hook]', m['payload'], flush=True)
    elif m.get('type') == 'error':
        print('[!]', m.get('description'), flush=True)


script.on('message', on_msg)
script.load()
device.resume(pid)
print(f'[i] spawned {pid} with ShowWindow->SW_HIDE hook', flush=True)

# 观察 25 秒：TINA 是否完成初始化（出现 TSchematicEditor）？窗口是否从未上屏？
editor_seen = False
worst = None
for i in range(50):
    time.sleep(0.5)
    rows = report_visible(pid)
    onscreen = [r for r in rows if r[2]]
    if onscreen:
        worst = onscreen
    if any(r[0] == 'TSchematicEditor' for r in rows):
        editor_seen = True
        if i > 6:  # 编辑器出现后再多观察几轮
            break

print(f'[i] editor appeared: {editor_seen}', flush=True)
if worst:
    print('[!] 有窗口曾上屏:', worst, flush=True)
else:
    print('[+] 从未有窗口上屏（连创建瞬间都不可见）', flush=True)

rows = report_visible(pid)
print(f'[i] 当前可见窗口数: {len(rows)}', flush=True)
for r in rows[:6]:
    print(f'    {r[0]} [{r[1]}] onscreen={r[2]}', flush=True)

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
session.detach()
