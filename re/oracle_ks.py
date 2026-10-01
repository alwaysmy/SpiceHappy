#!/usr/bin/env python
"""G 预言机: 把 DAC882X.lib 密文体替换为同一 8B 块 x 重复 →
   pt_b(b>=1) = G(x), pt_0 = x ^ IV ^ G(x) → 一次量出 G(x) 与 IV。
用法: python oracle_ks.py <x的16进制16位>"""
import frida, time, ctypes, subprocess, os, sys
import ctypes.wintypes as wt

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
LIB = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\SPICELIB\DAC882X.lib'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\flip_test.tsc'
HERE = os.path.dirname(os.path.abspath(__file__))
HEAD = 21
X = bytes.fromhex(sys.argv[1].replace(' ', ''))

orig = open(LIB, 'rb').read()
body_len = len(orig) - HEAD
rep = (X * (body_len // 8 + 1))[:body_len]
mut = orig[:HEAD] + rep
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
    if (size < 8192 || size > 4 << 20) return;
    let buf;
    try { buf = base.readByteArray(size); } catch (e) { return; }
    const nb = new Uint8Array(buf);
    if (nb[0] === 0x4F && nb[1] === 0x42) return;
    // 结构特征: G(x) 重复 → buf[8:16]==buf[16:24]==buf[24:32] 且非全零/非全同单字节
    let eq = true;
    for (let j = 8; j < 32; j++) if (nb[j] !== nb[j - 8]) { eq = false; break; }
    if (!eq) return;
    let nz = 0;
    for (let j = 8; j < 16; j++) if (nb[j] !== 0) nz++;
    if (nz === 0) return;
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
    pt0 = best[:8]
    pt1 = best[8:16]
    pt2 = best[16:24]
    ptl = best[body_len-8:body_len]
    print(f'x      = {X.hex()}')
    print(f'pt_0   = {pt0.hex()}')
    print(f'pt_1   = {pt1.hex()}  ← 应 = G(x)')
    print(f'pt_2   = {pt2.hex()}  ← 应 = pt_1 (模型自证)')
    print(f'pt_last= {ptl.hex()}')
    # 统计全体 8B 块的分布
    from collections import Counter
    cnt = Counter(best[b:b+8] for b in range(0, body_len-7, 8))
    print(f'块分布: {[(k.hex(), v) for k, v in cnt.most_common(4)]}')
    if pt1 == pt2:
        G = pt1
        IV = bytes(a ^ b ^ c for a, b, c in zip(pt0, G, X))
        print(f'★ G(x) = {G.hex()}')
        print(f'★ IV   = {IV.hex()}')
