#!/usr/bin/env python
"""cap_blob: 启动解密期间截获密码对象与其 user blob。
机制: RtlFreeHeap(ntdll 层, 已验证不触发 ASProtect):
  - 释放块尺寸 0xb0..0x200 且首 dword 为密码区 vtable 指针 → 截获对象块
  - 同时尝试读 [obj+0x38] 指向的 0x1048B blob(此刻未释放)
  - 释放块尺寸 0x1040..0x1060 → 截获(blob 本体, 可能被擦)
"""
import frida, time, ctypes, subprocess, os, sys
import ctypes.wintypes as wt

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\flip_test.tsc'
OUT = os.path.join(HERE, 'blobs')
os.makedirs(OUT, exist_ok=True)

HOOK = r"""
'use strict';
let nObj = 0, nBlob = 0;
const RtlSizeHeap = new NativeFunction(Module.getGlobalExportByName('RtlSizeHeap'), 'size_t', ['pointer', 'uint32', 'pointer']);
Interceptor.attach(Module.getGlobalExportByName('RtlFreeHeap'), {
  onEnter: function (args) {
    const base = args[2];
    if (base.isNull()) return;
    let size = 0;
    try { size = Number(RtlSizeHeap(args[0], args[1].toInt32() >>> 0, base)); } catch (e) { return; }
    if (size <= 0 || size > 0x2000) return;
    let head = 0;
    try { head = base.readU32(); } catch (e) { return; }
    // 密码对象: vtable 指向 0x559000..0x570000
    if (size >= 0xb0 && size <= 0x200 && head >= 0x559000 && head < 0x570000) {
      nObj++;
      let obj = null;
      try { obj = base.readByteArray(size); } catch (e) {}
      if (obj) send({ type: 'obj', n: nObj, size: size, vt: head }, obj);
      // 尝试读 blob 指针 [+0x38]
      try {
        const bp = base.add(0x38).readPointer();
        if (!bp.isNull() && bp.compare(ptr(0x10000)) > 0 && bp.compare(ptr(0x7fffffff)) < 0) {
          const blob = bp.readByteArray(0x1048);
          nBlob++;
          send({ type: 'blob', n: nBlob, from: 'obj+0x38', ptr: bp.toString(16) }, blob);
        }
      } catch (e) {}
    }
    // blob 本体释放
    if (size >= 0x1040 && size <= 0x1060) {
      try {
        const blob = base.readByteArray(0x1048);
        nBlob++;
        send({ type: 'blob', n: nBlob, from: 'free', size: size }, blob);
      } catch (e) {}
    }
    if (nObj + nBlob > 400) return;
  }
});
send({ type: 'ready' });
"""

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(2)
device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
objs, blobs = [], []

def on_msg(m, d):
    if m.get('type') == 'send' and d:
        p = m['payload']
        if p.get('type') == 'obj':
            objs.append((p, d))
        elif p.get('type') == 'blob':
            blobs.append((p, d))

script = session.create_script(HOOK)
script.on('message', on_msg)
script.load()
device.resume(pid)

# 等启动解密完成(编辑器出现) + 额外几秒收尾
user32 = ctypes.windll.user32
WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
deadline = time.time() + 60
editor = False
while time.time() < deadline:
    time.sleep(1)
    found = []
    def cb(h, lp):
        p2 = wt.DWORD(); user32.GetWindowThreadProcessId(h, ctypes.byref(p2))
        if p2.value == pid:
            b = ctypes.create_unicode_buffer(64)
            user32.GetClassNameW(h, b, 64)
            if b.value == 'TSchematicEditor':
                found.append(h); return False
        return True
    user32.EnumWindows(WNDENUMPROC(cb), 0)
    if found:
        editor = True
        break
time.sleep(8)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
try: session.detach()
except Exception: pass

print(f'对象 {len(objs)} 个, blob {len(blobs)} 个')
for p, d in objs[:50]:
    vt = p['vt']
    print(f"  obj#{p['n']} size={p['size']} vt={vt:#x}(RVA {vt-0x400000:#x})")
    open(os.path.join(OUT, f"obj{p['n']}_{p['size']}.bin"), 'wb').write(d)
for p, d in blobs[:60]:
    tag = p.get('from', '?')
    open(os.path.join(OUT, f"blob{p['n']}_{tag}.bin"), 'wb').write(d)
    print(f"  blob#{p['n']} from={tag} 首末16B: {d[:16].hex()} / {d[-16:].hex()}")
