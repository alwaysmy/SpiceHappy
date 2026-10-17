#!/usr/bin/env python
"""SpiceHappy 解密导出器 v1 —— tina-export
=============================================
[已弃用，2026-10-17] 加密库解密已改为纯静态：见 re/tina_static_decrypt.py
（标准 Blowfish-CBC，无需 TINA/Frida；388/388 库验证通过）。
本脚本仅保留为历史兜底方案，不再作为默认解密路径。

用途: 把 TINA-TI 加密模型库(.lib)解密导出为明文 SPICE 库。
原理: TINA 装载引用目标模型的电路时在内存解密全文；
     RtlFreeHeap 钩子(ntdll 层,不触发 ASProtect)在缓冲释放瞬间整块截获。
用法:
  python tina_export.py DAC8820            # 单库(按型号, 用示例 TSC 触发)
  python tina_export.py --cir TL431_AVG    # 单库(.cir 触发, 无示例 TSC 时)
  python tina_export.py --all              # 全量(model_map + cir 生成)
依赖: frida venv(.venv-frida), TINA-TI 9.3 安装
输出: decrypted/<MODEL>.lib
"""
import frida
import time
import ctypes
import ctypes.wintypes
import subprocess
import os
import sys
import json
import re

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
SPICELIB = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\SPICELIB'
HERE = os.path.dirname(os.path.abspath(__file__))
WORK = os.path.join(HERE, 'decrypted')
MODEL_MAP = r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tools\tina-decrypt\model_map.json'
os.makedirs(WORK, exist_ok=True)

HOOK_TEMPLATE = r"""
'use strict';
const TARGET = 'SUBCKT __PATTERN__';
let captured = 0;
const MAX = 16;

function contains(bytes, pat) {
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
    if (captured >= MAX) return;
    const heap = args[0], flags = args[1].toInt32() >>> 0, base = args[2];
    if (base.isNull()) return;
    let size = 0;
    try { size = Number(RtlSizeHeap(heap, flags, base)); } catch (e) { return; }
    if (size <= 0 || size > 4 << 20) return;
    let buf;
    try { buf = base.readByteArray(size); } catch (e) { return; }
    if (!buf) return;
    const nb = new Uint8Array(buf);
    if (nb[0] === 0x4F && nb[1] === 0x42 && nb[2] === 0x53 && nb[3] === 0x53) return; // OBSS=TSC文件
    if (contains(nb, TARGET) < 0) return;
    captured++;
    send({ type: 'capture', size: size }, buf);
  }
});

// .cir 路径: 隐形应答导入对话框
const IMPORT_PATH = '__IMPORT__';
if (IMPORT_PATH.length > 0) {
  let done = false;
  function mk(w) {
    return new NativeCallback(function (ofn) {
      if (!done && !ofn.isNull()) {
        try {
          const f = ofn.add(28).readPointer();
          const n = ofn.add(32).readU32();
          if (!f.isNull() && IMPORT_PATH.length * 2 + 2 <= n) {
            if (w) f.writeUtf16String(IMPORT_PATH); else f.writeAnsiString(IMPORT_PATH);
            done = true;
            send({ type: 'import-ok' });
            return 1;
          }
        } catch (e) {}
      }
      return 0;
    }, 'int', ['pointer']);
  }
  try {
    Interceptor.replace(Module.getGlobalExportByName('GetOpenFileNameW'), mk(true));
    Interceptor.replace(Module.getGlobalExportByName('GetOpenFileNameA'), mk(false));
  } catch (e) {}
}
send({ type: 'ready' });
"""


def class_of(h):
    b = ctypes.create_unicode_buffer(64)
    ctypes.windll.user32.GetClassNameW(h, b, 64)
    return b.value


def wait_window(cls, pid, timeout):
    user32 = ctypes.windll.user32
    WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.wintypes.HWND, ctypes.wintypes.LPARAM)
    deadline = time.time() + timeout
    while time.time() < deadline:
        time.sleep(0.5)
        found = []

        def cb(h, lp):
            p2 = ctypes.wintypes.DWORD()
            user32.GetWindowThreadProcessId(h, ctypes.byref(p2))
            if p2.value == pid and class_of(h) == cls:
                found.append(h)
                return False
            return True
        user32.EnumWindows(WNDENUMPROC(cb), 0)
        if found:
            return found[0]
    return None


def extract_lib_text(buf: bytes, model: str) -> bytes | None:
    """从捕获缓冲提取完整库正文: 从 SUBCKT/记录头到 .ENDS 结束。"""
    text = buf.decode('latin1')
    base = re.sub(r'_(TRANS|AVG|SS|DC|AC|TRAN|NOISE)$', '', model)
    idx = text.find(f'SUBCKT {base}')
    if idx < 0:
        idx = text.find(f'SUBCKT {model}')
    if idx < 0:
        return None
    # 向前找本行行首(或记录头)
    start = text.rfind('\n', 0, idx) + 1
    # 终点: 最后一个 .ENDS 行尾
    ends = [m.end() for m in re.finditer(r'\.ENDS[^\r\n]*', text[start:], re.I)]
    if not ends:
        return None
    e = ends[-1]
    while start + e < len(text) and text[start + e] != '\n':
        e += 1
    return text[start:start + e + 1].encode('latin1')


def export_model(model: str, tsc=None, cir=None, timeout=90) -> tuple[bool, str]:
    base = re.sub(r"_(TRANS|AVG|SS|DC|AC|TRAN|NOISE)$", "", model)
    """跑一次 TINA 捕获。返回 (成功, 输出路径或原因)。"""
    subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
    time.sleep(1.5)
    import_path = cir.replace('\\', '\\\\') if cir else ''
    hook = (HOOK_TEMPLATE
            .replace('__PATTERN__', base)
            .replace('__IMPORT__', import_path))
    device = frida.get_local_device()
    spawn_args = [TINA, tsc] if tsc else [TINA]
    pid = device.spawn(spawn_args)
    session = device.attach(pid)
    captures = []

    def on_message(m, d):
        if m.get('type') == 'send':
            p = m['payload']
            if p.get('type') == 'capture' and d is not None:
                captures.append(d)
            elif p.get('type') == 'import-ok':
                print(f'    [导入] 隐形应答 OK', flush=True)
        elif m.get('type') == 'error':
            print('    [hook-err]', m.get('description'), flush=True)

    script = session.create_script(hook)
    script.on('message', on_message)
    script.load()
    device.resume(pid)

    editor = wait_window('TSchematicEditor', pid, timeout)
    if not editor:
        try: session.detach()
        except Exception: pass
        subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
        return False, 'editor 超时'
    time.sleep(3)
    if cir:
        user32 = ctypes.windll.user32
        user32.PostMessageW(editor, 0x111, 0x2C, 0)
        net = wait_window('TNetlistEditor', pid, 15)
        if net:
            time.sleep(2)
            user32.PostMessageW(net, 0x111, 0x187, 0)
            print('    [Compile] 已发', flush=True)
    # 等捕获; 若 8s 无捕获则发瞬态仿真强制解密正文(0xAB + 确定按钮)
    deadline = time.time() + 25
    nudged = False
    while time.time() < deadline:
        if any(base.encode() in c for c in captures):
            break
        if not nudged and time.time() > deadline - 17:
            nudged = True
            try:
                user32 = ctypes.windll.user32
                BM_CLICK = 0xF5
                user32.PostMessageW(editor, 0x111, 0xAB, 0)
                time.sleep(2)
                # 找 TTranAnalDlg 的确定按钮
                dlg = wait_window('TTranAnalDlg', pid, 6)
                if dlg:
                    WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.wintypes.HWND, ctypes.wintypes.LPARAM)
                    ok = []
                    def bcb(h, lp):
                        c2 = ctypes.create_unicode_buffer(64)
                        user32.GetClassNameW(h, c2, 64)
                        t2 = ctypes.create_unicode_buffer(64)
                        user32.GetWindowTextW(h, t2, 64)
                        if c2.value == 'TBitBtn' and '确定' in t2.value:
                            ok.append(h)
                            return False
                        return True
                    user32.EnumChildWindows(dlg, WNDENUMPROC(bcb), 0)
                    if ok:
                        user32.PostMessageW(ok[0], BM_CLICK, 0, 0)
                        print('    [仿真] 已启动', flush=True)
            except Exception as e:
                print('    [nudge-err]', e, flush=True)
        time.sleep(2)
    subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
    try: session.detach()
    except Exception: pass

    best = None
    for c in sorted(captures, key=lambda x: (b'.ENDS' in x.upper(), len(x)), reverse=True):
        if base.encode() in c:
            best = c
            break
    if not best:
        return False, f'无捕获({len(captures)} 缓冲)'
    lib = extract_lib_text(best, model)
    if not lib:
        open(os.path.join(WORK, f'_{model}.raw'), 'wb').write(best)
        return False, f'捕获 {len(best)}B 提取失败(raw 已存)'
    out = os.path.join(WORK, f'{model}.lib')
    open(out, 'wb').write(lib)
    return True, f'{out} ({len(lib):,}B, 缓冲{len(best)}B)'


def load_map():
    m = json.load(open(MODEL_MAP, encoding='utf-8'))
    items = []
    for model, ent in m.items():
        tsc = ent.get('lib') if isinstance(ent, dict) else ent
        if tsc:
            tsc_abs = os.path.join(r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI', tsc)
            if os.path.exists(tsc_abs):
                items.append((model.upper(), tsc_abs))
    return items


def main():
    args = sys.argv[1:]
    if not args:
        print(__doc__)
        return
    if args[0] == '--all':
        items = load_map()
        print(f'[all] {len(items)} 个模型待导出', flush=True)
        ok = fail = 0
        for i, (model, tsc) in enumerate(items):
            out = os.path.join(WORK, f'{model}.lib')
            if os.path.exists(out):
                ok += 1
                continue
            print(f'[{i+1}/{len(items)}] {model}', flush=True)
            good, note = export_model(model, tsc=tsc)
            print(f'    {"✓" if good else "✗"} {note}', flush=True)
            ok += good
            fail += not good
        print(f'[all] 成功 {ok} / 失败 {fail}', flush=True)
    elif args[0] == '--cir':
        model = args[1].upper()
        libfile = args[2] if len(args) > 2 else f'{SPICELIB}\\{model}.lib'
        tmp = os.path.join(WORK, '_trig')
        os.makedirs(tmp, exist_ok=True)
        copy = os.path.join(tmp, f'{model}.lib')
        open(copy, 'wb').write(open(libfile, 'rb').read())
        cir = os.path.join(tmp, f'{model}.cir')
        open(cir, 'w').write(f'* trig\nX1 na nb nc nd ne nf {model}\n.include {copy}\n.end\n')
        good, note = export_model(model, cir=cir)
        print(('✓ ' if good else '✗ ') + note)
    else:
        model = args[0].upper()
        items = dict(load_map())
        tsc = items.get(model)
        if not tsc:
            print(f'{model} 无示例 TSC, 用 --cir {model}')
            return
        good, note = export_model(model, tsc=tsc)
        print(('✓ ' if good else '✗ ') + note)


if __name__ == '__main__':
    main()
