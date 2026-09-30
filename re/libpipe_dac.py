#!/usr/bin/env python
"""触发 .lib 解密管线并全套提取:
  1) 复制加密 DAC882X.lib 到 temp（.include 目标）
  2) frida spawn（GetOpenFileNameW 隐形应答 + RtlFreeHeap 捕获）
  3) File>Import PSpice netlist(0x2C) → TNetlistEditor → Compile(0x187)
  4) 捕获解密缓冲（SUBCKT DAC8820）+ 外部全内存转储（同管线 key 窗口）
用法: python libpipe_dac.py [model]   # model 默认 DAC8820（库 DAC882X.lib）
"""
import frida
import time
import ctypes
import subprocess
import os
import sys
import ctypes.wintypes as wt

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
SPICELIB = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\SPICELIB'
TMP = r'C:\Users\dell\AppData\Local\Temp\tina_probe'

MODEL = sys.argv[1] if len(sys.argv) > 1 else 'DAC8820'
LIBFILE = 'DAC882X.lib' if MODEL == 'DAC8820' else f'{MODEL}.lib'

# DAC8820 引脚（从 TLD SUBCKT 行）；引脚数不精确也可，解析阶段碰到模型即触发
PINS = ('nIOUT nR1 nRCOM nVREF nROFS nRFB '
        'nD15 nD14 nD13 nD12 nD11 nD10 nD9 nD8 nD7 nD6 nD5 nD4 nD3 nD2 nD1 nD0 nWR').split()
if MODEL != 'DAC8820':
    PINS = ['n1', 'n2', 'n3']

os.makedirs(TMP, exist_ok=True)
lib_copy = os.path.join(TMP, f'trig_{LIBFILE}')
data = open(os.path.join(SPICELIB, LIBFILE), 'rb').read()
open(lib_copy, 'wb').write(data)
print(f'[i] 加密库副本: {lib_copy} ({len(data):,} B, 头 {data[:20]!r})', flush=True)

cir = os.path.join(TMP, f'trig_{MODEL}.cir')
open(cir, 'w').write(f'* trigger {MODEL} via encrypted .lib\n'
                     f'X1 {" ".join(PINS)} {MODEL}\n'
                     f'.include {lib_copy}\n'
                     f'.end\n')
print(f'[i] 触发网表: {cir}', flush=True)

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(2)

user32 = ctypes.windll.user32
k32 = ctypes.windll.kernel32
WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
BM_CLICK = 0xF5


def class_of(h):
    b = ctypes.create_unicode_buffer(64)
    user32.GetClassNameW(h, b, 64)
    return b.value


HOOK = r"""
'use strict';
const PATTERN = '__PATTERN__';
const IMPORT_PATH = '__IMPORT__';
const MAX_CAPTURES = 24;
let captured = 0;

function containsPattern(bytes, pat) {
  outer: for (let i = 0; i + pat.length <= bytes.length; i++) {
    for (let j = 0; j < pat.length; j++) {
      if (bytes[i + j] !== pat.charCodeAt(j)) continue outer;
    }
    return i;
  }
  return -1;
}

const RtlSizeHeap = new NativeFunction(Module.getGlobalExportByName('RtlSizeHeap'), 'size_t', ['pointer', 'uint32', 'pointer']);
Interceptor.attach(Module.getGlobalExportByName('RtlFreeHeap'), {
  onEnter: function (args) {
    if (captured >= MAX_CAPTURES) return;
    const heap = args[0], flags = args[1].toInt32() >>> 0, base = args[2];
    if (base.isNull()) return;
    let size = 0;
    try { size = Number(RtlSizeHeap(heap, flags, base)); } catch (e) { return; }
    if (size <= 0 || size > 4 << 20) return;
    let buf;
    try { buf = base.readByteArray(size); } catch (e) { return; }
    const bytes = new Uint8Array(buf);
    if (bytes[0] === 0x42 && bytes[1] === 0x4d) return;  // 位图
    const pat = containsPattern(bytes, PATTERN);
    const bySize = size >= 2000 && size <= 65536;
    if (pat < 0 && !bySize) return;
    captured++;
    send({ type: 'capture', source: 'free', size: size, pat: pat }, buf);
  }
});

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

send({ type: 'info', msg: 'libpipe hook ready' });
""".replace('__PATTERN__', MODEL).replace('__IMPORT__', cir.replace('\\', '\\\\'))

device = frida.get_local_device()
pid = device.spawn([TINA])
session = device.attach(pid)
captures = []


gh_keys = []
def on_message(m, d):
    if m.get('type') == 'send':
        p = m['payload']
        t = p.get('type')
        if t == 'hwbp-key':
            print(f"[HWBP-KEY] key={p['key']} rounds={p['rounds']} blk={p['blk']}", flush=True)
            gh_keys.append(p)
            open(os.path.join(HERE, 'TEA_KEY.txt'), 'w').write(f"{p['key']} rounds={p['rounds']}")
        elif t in ('hwbp-err',):
            print('[hwbp-err]', p['msg'], flush=True)
        elif t == 'capture' and d is not None:
            captures.append(d)
            print(f"[capture] {len(d)} B pat={p.get('pat')}", flush=True)
        elif t == 'tea-key':
            print(f"[TEA-KEY] key={p['key']} rounds={p['rounds']} blk={p['blk']}", flush=True)
            open(os.path.join(HERE, 'TEA_KEY.txt'), 'w').write(f"{p['key']} rounds={p['rounds']}")
        elif t == 'tea-err':
            print('[tea-err]', p['msg'], flush=True)
        elif t in ('info', 'import-path', 'import-error'):
            print(f"[{t}]", p.get('msg', p.get('api', '')), flush=True)
    elif m.get('type') == 'error':
        print('[!]', m.get('description'), flush=True)


script = session.create_script(HOOK)
script.on('message', on_message)
script.load()
ch = session.create_script(open(os.path.join(HERE, 'chain_hooks.js'), encoding='utf-8').read())
def ch_msg(m, d):
    if m.get('type') == 'send':
        p = m['payload']
        t = p.get('type')
        if t == 'hit':
            print(f"[CHAIN] {p['rec']}", flush=True)
        elif t in ('armed', 'arm-fail'):
            print(f"[{t}]", p.get('fn'), p.get('msg', ''), flush=True)
ch.on('message', ch_msg)
ch.load()
device.resume(pid)

# 等编辑器（自动点警告/错误框）
editor = None
deadline = time.time() + 180
while time.time() < deadline and not editor:
    time.sleep(1.0)
    found = []

    def cb(h, lp):
        p2 = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(p2))
        if p2.value != pid:
            return True
        cls = class_of(h)
        if cls == 'TSchematicEditor':
            found.append(h)
            return False
        if cls in ('TMessageForm', 'TMessageBoxDlg'):
            buf = ctypes.create_unicode_buffer(64)
            user32.GetWindowTextW(h, buf, 64)

            def bcb(h2, lp2):
                c2 = ctypes.create_unicode_buffer(64)
                user32.GetClassNameW(h2, c2, 64)
                t2 = ctypes.create_unicode_buffer(64)
                user32.GetWindowTextW(h2, t2, 64)
                if c2.value in ('TButton', 'TBitBtn') and (t2.value.startswith('是') or t2.value.startswith('确') or t2.value.startswith('OK')):
                    user32.PostMessageW(h2, BM_CLICK, 0, 0)
                    print(f'[框] {buf.value} -> {t2.value}', flush=True)
                return True
            user32.EnumChildWindows(h, WNDENUMPROC(bcb), 0)
        return True

    user32.EnumWindows(WNDENUMPROC(cb), 0)
    if found:
        editor = found[0]

print('[i] editor:', bool(editor), flush=True)
if editor:
    time.sleep(2)
    # 导入 .cir
    user32.PostMessageW(editor, 0x111, 0x2C, 0)
    netlist = None
    deadline = time.time() + 20
    while time.time() < deadline and not netlist:
        time.sleep(0.5)
        result = []

        def ncb(h, lp):
            if class_of(h) == 'TNetlistEditor':
                result.append(h)
                return False
            return True
        user32.EnumWindows(WNDENUMPROC(ncb), 0)
        if result:
            netlist = result[0]
    print('[i] netlist editor:', bool(netlist), flush=True)
    if netlist:
        time.sleep(2)
        user32.PostMessageW(netlist, 0x111, 0x187, 0)
        print('[i] Compile 已发, 等待硬件断点', flush=True)
        import json as J
        found_keys = {}
        t_end = time.time() + 12
        n = 0
        while time.time() < t_end:
            try:
                hits = gh.exports_sync.hunt()
                n += 1
                for h in hits:
                    kk = h.get('key', '')
                    if kk and kk not in found_keys:
                        found_keys[kk] = h
                        print('[GOLDEN] ' + J.dumps(h), flush=True)
            except Exception as e:
                print('[hunt-err]', e, flush=True)
                break
            time.sleep(0.4)
        print(f'[i] hunt {n} 轮, 密钥 {len(found_keys)} 个', flush=True)
        if found_keys:
            with open(os.path.join(HERE, 'golden_keys.txt'), 'w') as f:
                for kk, h in found_keys.items():
                    f.write(str(h['key']) + ' rounds=' + str(h['rounds']) + ' obj=' + str(h['obj']) + chr(10))
        time.sleep(5)

# 外部转储
PROCESS_VM_READ = 0x0010
PROCESS_QUERY_INFORMATION = 0x0400
handle = k32.OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_INFORMATION, False, pid)
if handle:
    class MBI(ctypes.Structure):
        _fields_ = [('BaseAddress', ctypes.c_void_p), ('AllocationBase', ctypes.c_void_p),
                    ('AllocationProtect', wt.DWORD), ('RegionSize', ctypes.c_size_t),
                    ('State', wt.DWORD), ('Protect', wt.DWORD), ('Type', wt.DWORD)]
    regions = []
    addr = 0x10000
    while addr < 0x7FFF0000:
        mbi = MBI()
        sz = k32.VirtualQueryEx(handle, ctypes.c_void_p(addr), ctypes.byref(mbi), ctypes.sizeof(mbi))
        if sz == 0:
            addr += 0x1000
            continue
        if mbi.State == 0x1000 and mbi.Protect in (0x02, 0x04, 0x20, 0x40, 0x08):
            regions.append((mbi.BaseAddress, mbi.RegionSize))
        addr = (mbi.BaseAddress or addr) + mbi.RegionSize
    blob = bytearray()
    buf = ctypes.create_string_buffer(1 << 22)
    for base, size in regions:
        off = 0
        while off < size:
            n = min(1 << 22, size - off)
            rd = ctypes.c_size_t(0)
            ok = k32.ReadProcessMemory(handle, ctypes.c_void_p(base + off), buf, n, ctypes.byref(rd))
            if ok and rd.value:
                blob.extend(buf.raw[:rd.value])
                off += rd.value
            else:
                blob.extend(b'\x00' * (size - off))
                off = size
    k32.CloseHandle(handle)
    out = os.path.join(HERE, f'libpipe_{MODEL}.bin')
    open(out, 'wb').write(bytes(blob))
    print(f'[dump] {out}: {len(blob):,} B', flush=True)

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)

# 保存含 pattern 的捕获
os.makedirs(os.path.join(HERE, 'libpipe_caps'), exist_ok=True)
for i, c in enumerate(captures):
    open(os.path.join(HERE, 'libpipe_caps', f'{MODEL}_cap{i:02d}_{len(c)}.bin'), 'wb').write(c)
hit = [c for c in captures if MODEL.encode() in c]
print(f'[i] 捕获 {len(captures)} 份, 含 {MODEL} 的 {len(hit)} 份', flush=True)
import json
try:
    allhits = ch.exports_sync.hits()
    print(f'[i] chain hits: {len(allhits)}', flush=True)
    open(os.path.join(HERE, 'chain_hits.json'), 'w').write(json.dumps(allhits))
except Exception as e:
    print('[chain-export-err]', e, flush=True)
