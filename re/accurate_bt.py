import frida, time, ctypes, subprocess, os
import ctypes.wintypes as wt
TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe.flip_test.tsc'
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(5)
device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
n = {'bt': 0}
def on_message(m, d):
    if m.get('type') == 'send':
        p = m['payload']
        if p.get('type') == 'bt':
            n['bt'] += 1
            print(f"[bt#{n['bt']}] size={p['size']}", flush=True)
            for f in p['accurate'][:16]: print('  A', f, flush=True)
        elif p.get('type') == 'info':
            print('[i]', p['msg'], flush=True)
    elif m.get('type') == 'error':
        print('[!]', m.get('description'), flush=True)
script = session.create_script(open(os.path.join(HERE, 'accurate_bt.js'), encoding='utf-8').read())
script.on('message', on_message)
script.load()
device.resume(pid)
def class_of(h):
    b = ctypes.create_unicode_buffer(64)
    ctypes.windll.user32.GetClassNameW(h, b, 64)
    return b.value
user32 = ctypes.windll.user32
editor = None
deadline = time.time() + 50
while time.time() < deadline and not editor:
    time.sleep(0.5)
    found = []
    def cb(h, lp):
        p2 = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(p2))
        if p2.value == pid and class_of(h) == 'TSchematicEditor':
            found.append(h); return False
        return True
    WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
    user32.EnumWindows(WNDENUMPROC(cb), 0)
    if found: editor = found[0]
print('[i] editor:', bool(editor), flush=True)
# 诊断: 若编辑器未出现, 列出进程所有窗口类 + 进程存活
if not editor:
    alive = True
    try:
        p3 = wt.DWORD(); user32.GetWindowThreadProcessId(user32.GetForegroundWindow(), ctypes.byref(p3))
    except Exception: pass
    wins = []
    def dcb(h, lp):
        p4 = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(p4))
        if p4.value == pid:
            b4 = ctypes.create_unicode_buffer(96)
            user32.GetClassNameW(h, b4, 96)
            vis = user32.IsWindowVisible(h)
            wins.append(f"{b4.value}{'(vis)' if vis else ''}")
        return True
    user32.EnumWindows(WNDENUMPROC(dcb), 0)
    print('[diag] 窗口:', wins[:20], flush=True)
    # 读模态框文字
    texts = []
    def tcb(h, lp):
        p5 = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(p5))
        if p5.value == pid:
            cls = ctypes.create_unicode_buffer(96); user32.GetClassNameW(h, cls, 96)
            if cls.value in ('TMessageForm', 'TMessageBoxDlg'):
                buf6 = ctypes.create_unicode_buffer(512)
                user32.GetWindowTextW(h, buf6, 512)
                texts.append(f"{cls.value}: {buf6.value}")
                # 枚举子窗口(Static)拿正文
                def scb(h2, lp2):
                    c2 = ctypes.create_unicode_buffer(96); user32.GetClassNameW(h2, c2, 96)
                    if c2.value == 'Static':
                        b2 = ctypes.create_unicode_buffer(1024)
                        user32.GetWindowTextW(h2, b2, 1024)
                        if b2.value: texts.append('  | ' + b2.value)
                    return True
                user32.EnumChildWindows(h, ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)(scb), 0)
        return True
    user32.EnumWindows(WNDENUMPROC(tcb), 0)
    for t in texts: print('[BOX]', t, flush=True)
    print('[diag] 进程存活:', bool(subprocess.run(['tasklist', '/FI', f'PID eq {pid}'], capture_output=True, text=True).stdout and str(pid) in subprocess.run(['tasklist'], capture_output=True, text=True).stdout), flush=True)
time.sleep(15)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
print('[i] bt count:', n['bt'])
