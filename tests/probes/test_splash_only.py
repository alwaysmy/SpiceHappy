# 假设验证：隐藏窗口会改变 TINA 的库加载。测试"只藏 splash，编辑器放行"能否保住完整捕获。
import frida, time, subprocess, os

HIDE_SPLASH_ONLY = r'''
'use strict';
const user32 = Process.getModuleByName('user32.dll');
const GetClassNameW = new NativeFunction(user32.getExportByName('GetClassNameW'), 'int', ['pointer', 'pointer', 'int']);
function cls(h) { const b = Memory.alloc(128); const n = GetClassNameW(h, b, 128); return n > 0 ? b.readUtf16String(n) : ''; }
['ShowWindow', 'ShowWindowAsync'].forEach(function (name) {
  Interceptor.attach(user32.getExportByName(name), {
    onEnter: function (args) {
      const cmd = args[1].toInt32();
      if (cmd >= 1 && cmd <= 11 && cmd !== 6) {
        const c = cls(args[0]);
        if (c === 'TSplashScreen') { args[1] = ptr(0); send({ type: 'splash-hidden' }); }
      }
    }
  });
});
send({ type: 'ready' });
'''

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\dac8820.tsc'

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)
device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
hs = session.create_script(HIDE_SPLASH_ONLY)
hs.on('message', lambda m, d: print('[hide]', m.get('payload'), flush=True))
hs.load()

# capture hook（轮询式，简单版：找含完整 ENDS 的缓冲）
CAP = r'''
'use strict';
const RtlSizeHeap = new NativeFunction(Process.getModuleByName('ntdll.dll').getExportByName('RtlSizeHeap'), 'size_t', ['pointer', 'uint32', 'pointer']);
let cap = 0;
Interceptor.attach(Process.getModuleByName('ntdll.dll').getExportByName('RtlFreeHeap'), {
  onEnter: function (args) {
    if (cap >= 8) return;
    let size = 0;
    try { size = Number(RtlSizeHeap(args[0], args[1].toInt32() >>> 0, args[2])); } catch (e) { return; }
    if (size < 4096 || size > 1048576) return;
    try {
      const buf = args[2].readByteArray(size);
      const bytes = new Uint8Array(buf);
      const pat = 'SUBCKT DAC8820';
      outer: for (let i = 0; i + pat.length <= bytes.length; i++) {
        for (let j = 0; j < pat.length; j++) if (bytes[i + j] !== pat.charCodeAt(j)) continue outer;
        let hasEnds = false;
        const text = String.fromCharCode.apply(null, bytes);
        if (text.indexOf('.ENDS') !== -1) hasEnds = true;
        send({ type: 'cap', size: size, hasEnds: hasEnds });
        cap++;
        return;
      }
    } catch (e) {}
  }
});
'''
cs = session.create_script(CAP)
cs.on('message', lambda m, d: print('[cap]', m.get('payload'), flush=True))
cs.load()
device.resume(pid)
time.sleep(25)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
session.detach()
