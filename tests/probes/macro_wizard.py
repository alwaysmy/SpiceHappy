# Macro-wizard flow: spawn TINA, hook file dialogs, send New Macro Wizard (0x113),
# feed it the encrypted TL431 lib path invisibly, monitor the ciphertext page access.
import frida
import time
import ctypes
import ctypes.wintypes as wt
import subprocess

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
LIB = r'C:\Users\dell\AppData\Local\Temp\sh_trig\TL431_AVG.LIB'

def class_of(h):
    buf = ctypes.create_unicode_buffer(64)
    ctypes.windll.user32.GetClassNameW(h, buf, 64)
    return buf.value

def title_of(h):
    buf = ctypes.create_unicode_buffer(128)
    ctypes.windll.user32.GetWindowTextW(h, buf, 128)
    return buf.value

events = []

def on_message(message, data):
    if message.get('type') == 'send':
        p = message['payload']
        events.append(p)
        print('[hook]', p, flush=True)
    elif message.get('type') == 'error':
        print('[!]', message.get('description'), flush=True)

HOOK = r"""
'use strict';
const IMPORT_PATH = __LIB__;
let dialogAnswered = 0;
function mapToModuleOffset(addr) {
  try { const m = Process.findModuleByAddress(addr); if (m) return m.name + '+0x' + ptr(addr).sub(m.base).toInt32().toString(16); } catch (e) {}
  return addr.toString();
}
function fileDialogHook(isWide) {
  return new NativeCallback(function (ofn) {
    dialogAnswered++;
    send({type: 'dialog-call', n: dialogAnswered, api: isWide ? 'W' : 'A'});
    if (dialogAnswered === 1 && !ofn.isNull()) {
      try {
        const lpstrFile = ofn.add(28).readPointer();
        const nMaxFile = ofn.add(32).readU32();
        if (!lpstrFile.isNull() && IMPORT_PATH.length * 2 + 2 <= nMaxFile) {
          if (isWide) lpstrFile.writeUtf16String(IMPORT_PATH);
          else lpstrFile.writeAnsiString(IMPORT_PATH);
          send({type: 'dialog-answered', path: IMPORT_PATH});
          return 1;
        }
      } catch (e) { send({type: 'dialog-error', msg: String(e)}); }
    }
    return 0;
  }, 'int', ['pointer']);
}
Interceptor.replace(Module.getGlobalExportByName('GetOpenFileNameW'), fileDialogHook(true));
Interceptor.replace(Module.getGlobalExportByName('GetOpenFileNameA'), fileDialogHook(false));

const LIB_FRAGMENT = 'TL431_AVG';
let libHandle = null, armed = false, hitCount = 0;
function checkOpen(name, handle) {
  if (name && name.toUpperCase().indexOf(LIB_FRAGMENT.toUpperCase()) !== -1 && handle !== -1) {
    libHandle = handle;
    send({type: 'lib-open', path: name, handle: handle});
  }
}
Interceptor.attach(Module.getGlobalExportByName('CreateFileW'), {
  onEnter: function (a) { this.name = a[0].readUtf16String(); },
  onLeave: function (r) { checkOpen(this.name, r.toInt32()); }
});
Interceptor.attach(Module.getGlobalExportByName('CreateFileA'), {
  onEnter: function (a) { this.name = a[0].readAnsiString(); },
  onLeave: function (r) { checkOpen(this.name, r.toInt32()); }
});
Interceptor.attach(Module.getGlobalExportByName('ReadFile'), {
  onEnter: function (a) { if (libHandle === null || armed) return; this.h = a[0]; this.buf = a[1]; this.n = a[3].toInt32(); this.pending = true; },
  onLeave: function (r) {
    if (!this.pending) return; this.pending = false;
    if (!r.toInt32() || this.h.toInt32() !== libHandle) return;
    armed = true;
    const pageSize = 4096;
    const rangeBase = this.buf.and(ptr(pageSize - 1).not());
    const len = Math.min(this.n + this.buf.sub(rangeBase).toInt32(), 256*1024);
    send({type: 'arm', page: rangeBase.toString(), len: len});
    try {
      MemoryAccessMonitor.enable({base: rangeBase, size: len}, {
        onAccess: function (details) {
          if (hitCount >= 6) return;
          hitCount++;
          send({type: 'access', from: mapToModuleOffset(details.from), address: details.address.toString(),
                op: details.operation,
                bt: Thread.backtrace(details.context, Backtracer.FUZZY).slice(0,10).map(mapToModuleOffset)});
        }
      });
    } catch (e) { send({type: 'monitor-error', msg: String(e)}); }
  }
});
""".replace('__LIB__', repr(LIB))

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)

device = frida.get_local_device()
pid = device.spawn([TINA])
session = device.attach(pid)
script = session.create_script(HOOK)
script.on('message', on_message)
script.load()
device.resume(pid)
print(f'[i] spawned {pid}', flush=True)

user32 = ctypes.windll.user32
editor = None
for _ in range(40):
    time.sleep(0.5)
    found = []
    def cb(h, lp):
        p = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(p))
        if p.value == pid and class_of(h) == 'TSchematicEditor':
            found.append(h)
            return False
        return True
    WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
    user32.EnumWindows(WNDENUMPROC(cb), 0)
    if found:
        editor = found[0]
        break
print(f'[i] editor: {editor}', flush=True)
time.sleep(2)

# Tools -> New Macro Wizard (0x113)
user32.PostMessageW(editor, 0x111, 0x113, 0)
print('[i] macro wizard command sent', flush=True)
time.sleep(20)

# dump visible windows to see wizard state
vis = []
def cb2(h, lp):
    p = wt.DWORD()
    user32.GetWindowThreadProcessId(h, ctypes.byref(p))
    if p.value == pid and user32.IsWindowVisible(h):
        vis.append((class_of(h), title_of(h)))
    return True
WNDENUMPROC2 = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
user32.EnumWindows(WNDENUMPROC2(cb2), 0)
print('[i] visible:', vis, flush=True)
# keep TINA alive for control dump
import subprocess as sp
r = sp.run(['powershell','-NoProfile','-ExecutionPolicy','Bypass','-File', r'D:WorkDesigns_WorkToolsSpiceHappy	estsprobesdump_wizard.ps1'], capture_output=True, text=True)
print(r.stdout, flush=True)
print('[i] done (TINA left running)', flush=True)
