#!/usr/bin/env python
"""OPA2835 多块拼接导出: 同一进程内多次触发, 收集全部含正文的缓冲, 按内容拼接。
模型体 >16KB, TINA 分块释放 —— 单次捕获只有一段。
策略: 一次运行内让 hook 多次捕获(现有), 但对每次捕获都保存; 离线按 SUBCKT/ENDS 结构拼接互补段。"""
import frida, time, ctypes, subprocess, os, re
import ctypes.wintypes as wt

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\flip_test.tsc'  # dac8820.tsc 副本(证明稳定)
# OPA2835 的触发 TSC —— 从 model_map 找
import json
m = json.load(open(r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tools\tina-decrypt\model_map.json', encoding='utf-8'))
ent = m.get('OPA2835')
tsc_rel = (ent.get('lib') if isinstance(ent, dict) else ent)
TSC = os.path.join(r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI', tsc_rel)
print('[i] TSC:', TSC, os.path.exists(TSC))

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL = 'OPA2835'

HOOK = r"""
'use strict';
const TARGET = 'SUBCKT OPA2835';
let captured = 0;
const MAX = 40;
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
    if (captured >= MAX) return;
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
// 主动扫描兜底: recv scan → 扫 rw 区
const seen = {};
recv('scan', function () {
  const pat = TARGET.split('').map(c => c.charCodeAt(0).toString(16).padStart(2, '0')).join(' ');
  for (const r of Process.enumerateRanges('rw-')) {
    if (r.size > 256 * 1024 * 1024) continue;
    let ms = [];
    try { ms = Memory.scanSync(r.base, r.size, pat); } catch (e) { continue; }
    for (const m of ms) {
      const k = m.address.toString();
      if (seen[k]) continue;
      seen[k] = true;
      try {
        const b = m.address.readByteArray(32768);
        const nb = new Uint8Array(b);
        if (contains(nb, TARGET) >= 0) { captured++; send({ type: 'capture', n: captured, size: 32768, addr: k }, b); }
      } catch (e) {}
    }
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
    if m.get('type') == 'send':
        p = m['payload']
        if p.get('type') == 'capture' and d:
            caps.append(d)
            print(f'  [cap{p["n"]}] {len(d)}B', flush=True)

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
        if p2.value == pid and class_of(h) == 'TSchematicEditor':
            found.append(h); return False
        return True
    user32.EnumWindows(WNDENUMPROC(cb), 0)
    if found: editor = found[0]
print('[i] editor:', bool(editor), flush=True)

# 多次触发: 仿真 nudge 循环
for round_i in range(4):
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
    except Exception as e:
        print('  [nudge-err]', e, flush=True)
    time.sleep(4)
    try: script.post('scan')
    except Exception: pass
    time.sleep(3)

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
print(f'[i] 总捕获 {len(caps)} 段', flush=True)

# 离线拼接: 取最长段为主干, 找其它段的独有后缀延伸
os.makedirs(os.path.join(HERE, 'chunks'), exist_ok=True)
texts = []
for i, c in enumerate(caps):
    t = c.decode('latin1')
    idx = t.find(f'SUBCKT {MODEL}')
    if idx >= 0:
        s = t.rfind('\n', 0, idx) + 1
        texts.append(t[s:])
    open(os.path.join(HERE, 'chunks', f'op{i}_{len(c)}.txt'), 'w', encoding='latin1').write(t)

if not texts:
    print('[!] 无正文段'); raise SystemExit(1)

# 主干 = ENDS 最多者; 延伸 = 其它段中主干末尾 40B 前缀匹配的段
def tail_key(s): return s[-40:]
main = max(texts, key=lambda t: len(re.findall(r'\.ENDS', t, re.I)))
improved = True
while improved:
    improved = False
    for t in texts:
        if t is main: continue
        k = tail_key(main)
        j = t.find(k)
        if j >= 0 and len(t) > j + len(k):
            ext = t[j + len(k):]
            if len(ext) > 20:
                main = main + ext
                improved = True
                print(f'  [拼接] +{len(ext)}B', flush=True)

# 清理: 截到最后完整行 + 去 NUL
main = main.replace('\x00', '')
last_ends = [mm.end() for mm in re.finditer(r'\.ENDS[^\r\n]*', main, re.I)]
if last_ends:
    e = last_ends[-1]
    while e < len(main) and main[e] != '\n': e += 1
    main = main[:e + 1]
out = os.path.join(HERE, 'decrypted', f'{MODEL}.lib')
open(out, 'w', encoding='latin1').write(main)
d = main.encode('latin1')
print(f'[out] {out}: {len(d)}B SUBCKT={d.count(b"SUBCKT")} ENDS={d.count(b".ENDS")} NUL={d.count(bytes([0]))}')
