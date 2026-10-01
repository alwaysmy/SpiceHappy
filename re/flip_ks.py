#!/usr/bin/env python
"""FLIP-KS 判别实验: 翻转 DAC882X.lib 密文一字节 → 重汇编捕获 → ks 变化边界。
用法: python flip_ks.py <offset> [bitmask]
- offset: 密文体偏移(0-based, 21B 头之后)
- 自动备份/还原原文件(与 2014 .bak 已验证逐字节一致)
产出: flip_out<offset>/*.bin + ks 对比报告
"""
import frida, time, ctypes, subprocess, os, sys
import ctypes.wintypes as wt

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
LIB = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\SPICELIB\DAC882X.lib'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\flip_test.tsc'
HERE = os.path.dirname(os.path.abspath(__file__))
OFFSET = int(sys.argv[1])
MASK = int(sys.argv[2], 0) if len(sys.argv) > 2 else 0x01
OUT = os.path.join(HERE, f'flip_out{OFFSET}')
HEAD = 21

orig = open(LIB, 'rb').read()
assert orig[:HEAD] == b'<Encrypted Library>\n\r', '文件头不符'
mut = bytearray(orig)
mut[HEAD + OFFSET] ^= MASK
open(LIB, 'wb').write(bytes(mut))
print(f'[i] 已翻转 body[{OFFSET}] ^={MASK:#x}, 开始捕获', flush=True)

HOOK = r"""
'use strict';
const TARGET = 'SUBCKT DAC8820';
let captured = 0;
function contains(bytes, pat) {
  outer: for (let i = 0; i + pat.length <= bytes.length; i++) {
    for (let j = 0; j < pat.length; j++) if (bytes[i + j] !== pat.charCodeAt(j)) continue outer;
    return i;
  }
  return -1;
}
const RtlSizeHeap = new NativeFunction(Module.getGlobalExportByName('RtlSizeHeap'), 'size_t', ['pointer', 'uint32', 'pointer']);
Interceptor.attach(Module.getGlobalExportByName('RtlFreeHeap'), {
  onEnter: function (args) {
    if (captured >= 40) return;
    const base = args[2];
    if (base.isNull()) return;
    let size = 0;
    try { size = Number(RtlSizeHeap(args[0], args[1].toInt32() >>> 0, base)); } catch (e) { return; }
    if (size <= 0 || size > 4 << 20) return;
    let buf;
    try { buf = base.readByteArray(size); } catch (e) { return; }
    const nb = new Uint8Array(buf);
    if (nb[0] === 0x4F && nb[1] === 0x42) return;
    if (contains(nb, TARGET) < 0) return;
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
                    print('[重汇编] 点是', flush=True)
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

os.makedirs(OUT, exist_ok=True)
best = None
for i, c in enumerate(caps):
    open(os.path.join(OUT, f'f{i}_{len(c)}.bin'), 'wb').write(c)
    if best is None or len(c) > len(best):
        best = c
print(f'捕获 {len(caps)} 段, 最大 {len(best) if best else 0}B')

if best:
    ks_old = open(os.path.join(HERE, 'ks_ground.bin'), 'rb').read()
    ct_old = orig[HEAD:]
    pt_old = bytes(a ^ b for a, b in zip(ct_old, ks_old))
    pt_new = best[:len(ct_old)]
    ks_new = bytes(a ^ b for a, b in zip(bytes(mut[HEAD:]), pt_new))
    diffs = [i for i in range(min(len(ks_new), len(ks_old))) if ks_new[i] != ks_old[i]]
    if diffs:
        print(f'ks 差异: {len(diffs)} 字节, 首 @{diffs[0]}, 末 @{diffs[-1]} (翻转位置 {OFFSET})')
        print(f'前 8 个差异位置: {diffs[:8]}')
    else:
        print('ks 完全一致?! (捕获可能未受翻转影响)')
    open(os.path.join(OUT, f'ks_flip{OFFSET}.bin'), 'wb').write(ks_new)
