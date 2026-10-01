#!/usr/bin/env python
"""G 预言机: 把 TPS62230_TRANS.LIB 密文体替换为同一 8B 块 x 重复 →
   pt_b(b>=1) = G(x), pt_0 = x ^ IV ^ G(x) → 一次量出 G(x) 与 IV。
用法: python oracle_ks.py <x的16进制16位>"""
import frida, time, ctypes, subprocess, os, sys
import ctypes.wintypes as wt

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
LIB = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\SPICELIB\TPS62230_TRANS.LIB'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\flip_test.tsc'
HERE = os.path.dirname(os.path.abspath(__file__))
HEAD = 21
X = bytes.fromhex(sys.argv[1].replace(' ', ''))

orig = open(LIB, 'rb').read()
body_len = len(orig) - HEAD
NKEEP = 1376  # 保留前 1376 块原始密文(过滤器锚点), 其余 53 块换 x
mut = orig[:HEAD] + orig[HEAD:NKEEP*8] + (X * (body_len//8 - NKEEP + 1))[:body_len - NKEEP*8]
open(LIB, 'wb').write(mut)
print(f'[i] 体替换为 {X.hex()} × {body_len//8} 块', flush=True)

HOOK = r"""
'use strict';
let captured = 0;
const RtlSizeHeap = new NativeFunction(Module.getGlobalExportByName('RtlSizeHeap'), 'size_t', ['pointer', 'uint32', 'pointer']);
Interceptor.attach(Module.getGlobalExportByName('RtlFreeHeap'), {
  onEnter: function (args) {
    if (captured >= 40) return;
    const base = args[2];
    if (base.isNull()) return;
    let size = 0;
    try { size = Number(RtlSizeHeap(args[0], args[1].toInt32() >>> 0, base)); } catch (e) { return; }
    if (size < 4096 || size > 4 << 20) return;
    let buf;
    try { buf = base.readByteArray(size); } catch (e) { return; }
    const nb = new Uint8Array(buf);
    if (nb[0] === 0x4F && nb[1] === 0x42) return;
    function contains(bytes, pat) {
      outer: for (let i = 0; i + pat.length <= bytes.length; i++) {
        for (let j = 0; j < pat.length; j++) if (bytes[i + j] !== pat.charCodeAt(j)) continue outer;
        return i;
      }
      return -1;
    }
    if (contains(nb, 'SUBCKT TPS62230') < 0) return;
    captured++;
    send({ type: 'capture', n: captured, size: size }, buf);
  }
});
send({ type: 'ready' });
"""

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(2)
device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
caps = []

def on_msg(m, d):
    if m.get('type') == 'send' and m['payload'].get('type') == 'capture' and d:
        caps.append(d)

script = session.create_script(HOOK)
script.on('message', on_msg)
script.load()
device.resume(pid)

def class_of(h):
    b = ctypes.create_unicode_buffer(64)
    ctypes.windll.user32.GetClassNameW(h, b, 64)
    return b.value

user32 = ctypes.windll.user32
WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
editor = None
deadline = time.time() + 120
while time.time() < deadline and not editor:
    time.sleep(1)
    found = []
    def cb(h, lp):
        p2 = wt.DWORD(); user32.GetWindowThreadProcessId(h, ctypes.byref(p2))
        if p2.value != pid:
            return True
        cls = class_of(h)
        if cls == 'TSchematicEditor':
            found.append(h); return False
        if cls == 'TMessageForm':
            def yc(h2, lp2):
                c2 = ctypes.create_unicode_buffer(64); user32.GetClassNameW(h2, c2, 64)
                t2 = ctypes.create_unicode_buffer(64); user32.GetWindowTextW(h2, t2, 64)
                if c2.value in ('TButton', 'TBitBtn') and t2.value.startswith('是'):
                    user32.PostMessageW(h2, 0xF5, 0, 0)
                return True
            user32.EnumChildWindows(h, WNDENUMPROC(yc), 0)
        return True
    user32.EnumWindows(WNDENUMPROC(cb), 0)
    if found: editor = found[0]

for r in range(3):
    try:
        user32.PostMessageW(editor, 0x111, 0xAB, 0)
        time.sleep(2)
        dlg = None
        dl = time.time() + 6
        while time.time() < dl and not dlg:
            res = []
            def dcb(h, lp):
                if class_of(h) == 'TTranAnalDlg': res.append(h); return False
                return True
            user32.EnumWindows(WNDENUMPROC(dcb), 0)
            if res: dlg = res[0]
            time.sleep(0.3)
        if dlg:
            ok = []
            def bcb(h, lp):
                c2 = ctypes.create_unicode_buffer(64); user32.GetClassNameW(h, c2, 64)
                t2 = ctypes.create_unicode_buffer(64); user32.GetWindowTextW(h, t2, 64)
                if c2.value == 'TBitBtn' and '确定' in t2.value: ok.append(h); return False
                return True
            user32.EnumChildWindows(dlg, WNDENUMPROC(bcb), 0)
            if ok: user32.PostMessageW(ok[0], 0xF5, 0, 0)
    except Exception:
        pass
    time.sleep(4)

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
try: session.detach()
except Exception: pass

open(LIB, 'wb').write(orig)
print('[i] 原文件已还原', flush=True)

best = None
for c in caps:
    if best is None or len(c) > len(best):
        best = c
print(f'捕获 {len(caps)} 段, 最大 {len(best) if best else 0}B')
if best:
    open(os.path.join(HERE, f'oracle_{X.hex()[:6]}.bin'), 'wb').write(best)
    tail = best[NKEEP*8:NKEEP*8+32]
    print(f'x        = {X.hex()}')
    print(f'尾4块pt  = {tail[:8].hex()} {tail[8:16].hex()} {tail[16:24].hex()} {tail[24:32].hex()}')
    from collections import Counter
    cnt = Counter(best[b:b+8] for b in range(NKEEP*8+8, body_len-7, 8))
    print(f'尾区块分布: {[(k.hex(), v) for k, v in cnt.most_common(3)]}')
    if tail[8:16] == tail[16:24] == tail[24:32]:
        G = tail[8:16]
        # pt_r (首个替换块) = x ^ ct_{r-1} ^ G(x) → 自证
        ct_prev = mut[HEAD+NKEEP*8-8:HEAD+NKEEP*8]
        pt_r = best[NKEEP*8:NKEEP*8+8]
        chk = bytes(a^b^c for a,b,c in zip(X, ct_prev, G))
        print(f'首替换块验证: pt_r={pt_r.hex()} 期望={chk.hex()} {"✓" if pt_r==chk else "✗"}')
        print(f'★ G({X.hex()}) = {G.hex()}')
