"""Compile 后枚举全部窗口, 看 UI 卡在哪"""
import frida, time, ctypes, subprocess, os
import ctypes.wintypes as wt
TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
user32 = ctypes.windll.user32
WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(2)
device = frida.get_local_device()
# 复用 libpipe 的 hook（对话框应答+捕获）
import importlib.util
spec = importlib.util.spec_from_file_location('lp', os.path.join(HERE, 'libpipe_dac.py'))
# 太重, 直接内联最小 hook: 只需要 GetOpenFileName 应答
HOOK = open(os.path.join(HERE, 'hwbp.js'), encoding='utf-8').read()  # 不用
pid = device.spawn([TINA])
session = device.attach(pid)

CAP_HOOK = r"""
'use strict';
const IMPORT_PATH = '__IMPORT__';
let importDone = false;
function makeFileDialogHook(isWide) {
  return new NativeCallback(function (ofn) {
    if (!importDone && !ofn.isNull()) {
      try {
        const lpstrFile = ofn.add(28).readPointer();
        const nMaxFile = ofn.add(32).readU32();
        if (!lpstrFile.isNull() && IMPORT_PATH.length * 2 + 2 <= nMaxFile) {
          if (isWide) lpstrFile.writeUtf16String(IMPORT_PATH);
          else lpstrFile.writeAnsiString(IMPORT_PATH);
          importDone = true;
          send({ type: 'import-path', api: isWide ? 'W' : 'A' });
          return 1;
        }
      } catch (e) { send({ type: 'import-error', msg: String(e) }); }
    }
    return 0;
  }, 'int', ['pointer']);
}
const ofnW = Module.getGlobalExportByName('GetOpenFileNameW');
const ofnA = Module.getGlobalExportByName('GetOpenFileNameA');
if (ofnW && !ofnW.isNull()) Interceptor.replace(ofnW, makeFileDialogHook(true));
if (ofnA && !ofnA.isNull()) Interceptor.replace(ofnA, makeFileDialogHook(false));
send({ type: 'info', msg: 'diag hook ready' });
""".replace('__IMPORT__', r'C:\Users\dell\AppData\Local\Temp\tina_probe\trig_DAC8820.cir')

script = session.create_script(CAP_HOOK)
script.on('message', lambda m, d: print('[hook]', m.get('payload'), flush=True))
script.load()
device.resume(pid)

def class_of(h):
    b = ctypes.create_unicode_buffer(64); user32.GetClassNameW(h, b, 64); return b.value
def title_of(h):
    b = ctypes.create_unicode_buffer(128); user32.GetWindowTextW(h, b, 128); return b.value

editor = None
deadline = time.time() + 90
while time.time() < deadline and not editor:
    time.sleep(1)
    found = []
    def cb(h, lp):
        p2 = wt.DWORD(); user32.GetWindowThreadProcessId(h, ctypes.byref(p2))
        if p2.value == pid and class_of(h) == 'TSchematicEditor':
            found.append(h); return False
        return True
    user32.EnumWindows(WNDENUMPROC(cb), 0)
    if found: editor = found[0]
print('[i] editor:', bool(editor), flush=True)
time.sleep(2)
user32.PostMessageW(editor, 0x111, 0x2C, 0)
time.sleep(6)

def dumpwins(tag):
    print(f'--- 窗口 @{tag} ---', flush=True)
    def cb2(h, lp):
        p2 = wt.DWORD(); user32.GetWindowThreadProcessId(h, ctypes.byref(p2))
        if p2.value == pid:
            vis = user32.IsWindowVisible(h)
            print(f'  {class_of(h):24} vis={vis} {title_of(h)!r}', flush=True)
        return True
    user32.EnumWindows(WNDENUMPROC(cb2), 0)
dumpwins('导入后')
# 找 netlist editor
netlist = None
def cb3(h, lp):
    global netlist
    if class_of(h) == 'TNetlistEditor': netlist = h; return False
    return True
user32.EnumWindows(WNDENUMPROC(cb3), 0)
print('[i] netlist:', bool(netlist), flush=True)
if netlist:
    time.sleep(1)
    user32.PostMessageW(netlist, 0x111, 0x187, 0)
    time.sleep(8)
    dumpwins('Compile 后')
    # 子窗口细节
    def cb4(h, lp):
        b = ctypes.create_unicode_buffer(512)
        user32.GetWindowTextW(h, b, 512)
        if b.value and len(b.value) > 3:
            print(f'  [child] {class_of(h)}: {b.value[:200]!r}', flush=True)
        return True
    user32.EnumChildWindows(netlist, WNDENUMPROC(cb4), 0)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
