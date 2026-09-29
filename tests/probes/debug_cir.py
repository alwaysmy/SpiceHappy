# Debug: full --cir flow with live inspection of TNetlistEditor
import frida
import time
import ctypes
import ctypes.wintypes as wt
import subprocess
import sys

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
CIR = r'D:\WorkDesigns\3_WorkTools\SpiceHappy\decrypted-tina\triggers\TL431_AVG.cir'
user32 = ctypes.windll.user32

HOOK = r"""
'use strict';
const IMPORT_PATH = __CIR__;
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
          send({type: 'import-path', api: isWide ? 'W' : 'A'});
          return 1;
        }
      } catch (e) { send({type: 'import-error', msg: String(e)}); }
    }
    return 0;
  }, 'int', ['pointer']);
}
Interceptor.replace(Module.getGlobalExportByName('GetOpenFileNameW'), makeFileDialogHook(true));
Interceptor.replace(Module.getGlobalExportByName('GetOpenFileNameA'), makeFileDialogHook(false));
""".replace('__CIR__', repr(CIR))

def class_of(h):
    buf = ctypes.create_unicode_buffer(64)
    user32.GetClassNameW(h, buf, 64)
    return buf.value

def title_of(h):
    buf = ctypes.create_unicode_buffer(128)
    user32.GetWindowTextW(h, buf, 128)
    return buf.value

def find_window(cls_name, pid):
    result = []

    def cb(h, lp):
        p = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(p))
        if p.value == pid and class_of(h) == cls_name:
            result.append(h)
            return False
        return True

    WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
    user32.EnumWindows(WNDENUMPROC(cb), 0)
    return result[0] if result else None

def on_message(message, data):
    if message.get('type') == 'send':
        print('[hook]', message['payload'], flush=True)
    elif message.get('type') == 'error':
        print('[script-error]', message.get('description'), flush=True)

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)

device = frida.get_local_device()
pid = device.spawn([TINA])
session = device.attach(pid)
script = session.create_script(HOOK)
script.on('message', on_message)
script.load()
device.resume(pid)
print(f'[i] spawned {pid} with dialog hook', flush=True)

# wait for editor
editor = None
for _ in range(40):
    time.sleep(0.5)
    editor = find_window('TSchematicEditor', pid)
    if editor:
        break
print(f'[i] editor: {editor} title=[{title_of(editor) if editor else "-"}]', flush=True)
time.sleep(3)

# send import
user32.PostMessageW(editor, 0x111, 0x2C, 0)
print('[i] 0x2C sent', flush=True)
time.sleep(5)

netlist = find_window('TNetlistEditor', pid)
print(f'[i] netlist editor: {netlist} title=[{title_of(netlist) if netlist else "-"}]', flush=True)

if netlist:
    # enumerate its menu looking for analysis entries
    out = session.create_script(r"""
    'use strict';
    // can't call Win32 menu APIs from Frida JS easily on Windows; skip - PS side does it
    send({type: 'noop'});
    """)
    out.on('message', on_message)
    out.load()
    print('[i] dump menu via PowerShell next', flush=True)

print('[i] TINA left running for inspection', flush=True)
