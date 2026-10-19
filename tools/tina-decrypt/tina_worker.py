#!/usr/bin/env python3
# NOTE: 默认 TINA 解密已纯静态化（src/core/tina/static-decrypt.ts）。
# 本脚本仅作为 tina-decrypt 的 Frida 兜底路径保留，日常解密不需要 TINA/Frida。
"""
SpiceHappy TINA decrypt worker.

Fully headless pipeline per encrypted library:
  1. spawn tina.exe (windows swept off-screen as they appear; no focus stealing)
  2. attach Frida capture hook (RtlFreeHeap + VirtualFree + poll scan)
  3. build a minimal trigger circuit .TSC? — no: we reuse a circuit that
     references the target library via the schematic's own model.
     Simpler universal trigger: load ANY example circuit whose subckt name
     appears in the target library is complex; instead we inject the library
     through TINA's own "wire list" import path is also complex.
     => Practical approach: pattern-targeted capture. TINA decrypts libraries
        used by the loaded circuit. We load the EXAMPLE circuit matching the
        library when known, else we decrypt by loading circuits one by one.

  Actually validated simplest robust flow (v1): one circuit that uses the lib
  -> load -> wait for decrypt (captures dedupe to one) -> extract text.

Usage:
  python tina_worker.py --tsc <file.tsc> --pattern <SubCktName> [--out <dir>] [--timeout 60]
Captures all buffers containing <pattern>; writes normalized .lib files.
"""
import argparse
import ctypes
import ctypes.wintypes as wt
import os
import re
import subprocess
import sys
import time

import frida

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'

HOOK_TEMPLATE = r"""
'use strict';
const TARGET = __PATTERN__;
const MAX_CAPTURES = __MAXCAP__;
const IMPORT_PATH = __IMPORT_PATH__;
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

function tryCapture(base, size, source) {
  if (captured >= MAX_CAPTURES || size <= 0 || size > 128 * 1024 * 1024) return false;
  let buf;
  try { buf = base.readByteArray(size); } catch (e) { return false; }
  if (!buf) return false;
  const bytes = new Uint8Array(buf);
  if (containsPattern(bytes, TARGET) < 0) return false;
  send({ type: 'capture', source: source, addr: base.toString(), size: size }, buf);
  captured++;
  return true;
}

// ---- GetOpenFileNameW/A hook: never show the dialog; inject our path ----
// x86 OPENFILENAMEW: lpstrFile @ +28 (ptr), nMaxFile @ +32 (u32)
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
          send({ type: 'import-path', path: IMPORT_PATH, api: isWide ? 'W' : 'A' });
          return 1; // TRUE: dialog "succeeded" without ever showing
        }
      } catch (e) {
        send({ type: 'import-error', msg: String(e) });
      }
    }
    return 0; // cancel any further dialogs
  }, 'int', ['pointer']);
}

const ofnW = Module.getGlobalExportByName('GetOpenFileNameW');
const ofnA = Module.getGlobalExportByName('GetOpenFileNameA');
if (ofnW && !ofnW.isNull()) Interceptor.replace(ofnW, makeFileDialogHook(true));
if (ofnA && !ofnA.isNull()) Interceptor.replace(ofnA, makeFileDialogHook(false));

const RtlSizeHeap = new NativeFunction(Module.getGlobalExportByName('RtlSizeHeap'), 'size_t', ['pointer', 'uint32', 'pointer']);
Interceptor.attach(Module.getGlobalExportByName('RtlFreeHeap'), {
  onEnter: function (args) {
    if (captured >= MAX_CAPTURES) return;
    const heap = args[0];
    const flags = args[1].toInt32() >>> 0;
    const base = args[2];
    if (base.isNull()) return;
    let size = 0;
    try { size = Number(RtlSizeHeap(heap, flags, base)); } catch (e) { return; }
    if (size <= 0 || size > 128 * 1024 * 1024) return;
    tryCapture(base, size, 'RtlFreeHeap');
  }
});

const VirtualQuery = new NativeFunction(Module.getGlobalExportByName('VirtualQuery'), 'size_t', ['pointer', 'pointer', 'size_t']);
Interceptor.attach(Module.getGlobalExportByName('VirtualFree'), {
  onEnter: function (args) {
    if (captured >= MAX_CAPTURES) return;
    const addr = args[0];
    const freeType = args[2].toInt32();
    if ((freeType & 0x8000) === 0) return;
    const mbi = Memory.alloc(64);
    if (VirtualQuery(addr, mbi, 64) === 0) return;
    let size = Number(mbi.add(12).readULong());
    if (size <= 0 || size > 128 * 1024 * 1024) size = 4 * 1024 * 1024;
    tryCapture(addr, size, 'VirtualFree');
  }
});

recv('scan', function () {
  const hex = TARGET.split('').map(function (c) { return c.charCodeAt(0).toString(16).padStart(2, '0'); }).join(' ');
  const seen = {};
  ['r--', 'rw-'].forEach(function (prot) {
    if (captured >= MAX_CAPTURES) return;
    Process.enumerateRanges(prot).forEach(function (range) {
      if (captured >= MAX_CAPTURES || range.size > 128 * 1024 * 1024) return;
      const key = range.base.toString();
      if (seen[key]) return;
      seen[key] = true;
      try {
        Memory.scan(range.base, range.size, hex, {
          onMatch: function (address) {
            if (captured >= MAX_CAPTURES) return;
            try {
              const buf = address.readByteArray(4 * 1024 * 1024);
              if (!buf) return;
              const bytes = new Uint8Array(buf);
              let end = bytes.length;
              while (end > 256 && bytes[end - 1] === 0) end--;
              send({ type: 'capture', source: 'poll', addr: address.toString(), size: end }, bytes.subarray(0, end).buffer);
              captured++;
            } catch (e) { }
          },
          onComplete: function () { }
        });
      } catch (e) { }
    });
  });
  setTimeout(function () { send({ type: 'scan-done' }); }, 1500);
});
"""

user32 = ctypes.windll.user32

# 解密出的 SPICE 文本是纯 ASCII；TINA 内部的二进制捕获块可打印率明显偏低。
_MIN_TEXT_PRINTABLE_RATIO = 0.99


def _looks_text(data: bytes) -> bool:
    """Leading bytes are not NUL-heavy binary.

    TINA 内部记录/二进制捕获块 NUL 密集，解密出的文本没有 NUL。只用于排除明显
    二进制，不单独当作"这是文本"的判据（8 KB 二进制缓冲也可能只含 3 个 NUL）。
    """
    return data[:4000].count(b"\x00") <= 4


def _printable_ratio(data: bytes) -> float:
    """Fraction of bytes that are printable ASCII (tab/CR/LF included)."""
    if not data:
        return 0.0
    printable = sum(1 for b in data if b in (0x09, 0x0A, 0x0D) or 0x20 <= b <= 0x7E)
    return printable / len(data)


def _has_subckt_structure(text: str) -> bool:
    """Require at least one ``.SUBCKT`` and a matching number of ``.ENDS``.

    TINA 顶层宏写作无点号的 ``SUBCKT``，两种写法都接受（大小写不敏感）。
    提取窗口从 pattern 行（CLI 约定 ``SUBCKT <model>``）开始、止于最后一个
    ``.ENDS`` 行，所以起始数与结束数不等意味着捕获被截断或混入了其它缓冲。
    """
    starts = len(re.findall(r"(?im)^\s*\.?subckt\b", text))
    ends = len(re.findall(r"(?im)^\s*\.?ends\b", text))
    return starts >= 1 and ends == starts


def class_of(h):
    buf = ctypes.create_unicode_buffer(64)
    user32.GetClassNameW(h, buf, 64)
    return buf.value


def title_of(h):
    buf = ctypes.create_unicode_buffer(128)
    user32.GetWindowTextW(h, buf, 128)
    return buf.value


def make_pattern_hook(pattern, maxcap, import_path=''):
    import json as _json
    return (HOOK_TEMPLATE
            .replace('__PATTERN__', _json.dumps(pattern))
            .replace('__MAXCAP__', str(maxcap))
            .replace('__IMPORT_PATH__', _json.dumps(import_path)))


def sweep_offscreen(tina_pid, hidden):
    """Move any visible TINA window off-screen (no focus steal, no user disruption)."""
    moved = []

    def cb(h, lp):
        if not user32.IsWindowVisible(h):
            return True
        pid = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(pid))
        if pid.value != tina_pid:
            return True
        cls = class_of(h)
        if cls.startswith('T') and h not in hidden:
            hidden.add(h)
            user32.SetWindowPos(h, -1, -32000, -32000, 0, 0, 0x1 | 0x10)  # SWP_NOSIZE|NOACTIVATE, TOPMOST
            user32.SetWindowPos(h, -2, -32000, -32000, 0, 0, 0x1 | 0x10)  # NOTOPMOST
            moved.append(cls)
        return True

    WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
    user32.EnumWindows(WNDENUMPROC(cb), 0)
    return moved


def find_first_button(parent, label_sub=None):
    result = []

    def cb(h, lp):
        if class_of(h) in ('TButton', 'TBitBtn'):
            t = title_of(h)
            if label_sub is None or label_sub in t:
                result.append(h)
                return False
        return True

    WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
    user32.EnumChildWindows(parent, WNDENUMPROC(cb), 0)
    return result[0] if result else None


def dismiss_startup_warning(tina_pid):
    """TINA 的『库数据库不一致』警告会挡住编辑器；自动点『忽略』。"""
    found = []

    def cb(h, lp):
        pid = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(pid))
        if pid.value == tina_pid and class_of(h) == 'TMessageForm' and user32.IsWindowVisible(h):
            found.append(h)
            return False
        return True

    WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
    user32.EnumWindows(WNDENUMPROC(cb), 0)
    if not found:
        return False
    btn = find_first_button(found[0], '忽略') or find_first_button(found[0], 'OK')
    if btn is None:
        return False
    user32.SendMessageW(btn, 0xF5, 0, 0)  # BM_CLICK
    return True


def wait_for_window(cls_name, tina_pid, timeout_s, hidden):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        sweep_offscreen(tina_pid, hidden)
        dismiss_startup_warning(tina_pid)
        result = []

        def cb(h, lp):
            if class_of(h) == cls_name:
                result.append(h)
                return False
            return True

        WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
        user32.EnumWindows(WNDENUMPROC(cb), 0)
        if result:
            return result[0]
        time.sleep(0.5)
    return None


def extract_lib_text(raw: bytes, pattern: str) -> str | None:
    """Extract the full decrypted library text from a captured buffer."""
    text = raw.decode('latin1')
    # locate first line containing the pattern, then find .SUBCKT..ENDS blocks
    idx = text.find(pattern)
    if idx < 0:
        return None
    # back up to start of that line
    start = text.rfind('\n', 0, idx) + 1
    # find last .ENDS line end after start
    last_end = -1
    for m in re.finditer(r'\.ENDS[^\r\n]*', text[start:]):
        e = m.end()
        # extend to end of line
        while start + e < len(text) and text[start + e] != '\n':
            e += 1
        last_end = max(last_end, e + 1)
    if last_end < 0:
        return None
    return text[start:start + last_end]


def _extract_candidate(raw: bytes, pattern: str) -> str | None:
    """Extract the decrypted library text from *raw* and validate it.

    校验作用在**提取候选**上而不是原始捕获：捕获可能是"二进制头 + 内嵌文本"的
    混合缓冲，按原始缓冲丢弃会误杀可用文本（8 KB 二进制缓冲也可能通过 NUL 密度
    检查）。返回通过校验的文本，失败返回 ``None``。
    """
    cand = extract_lib_text(raw, pattern)
    if not cand:
        return None
    data = cand.encode('latin1', 'replace')
    if not _looks_text(data) or _printable_ratio(data) < _MIN_TEXT_PRINTABLE_RATIO:
        return None
    if not _has_subckt_structure(cand):
        return None
    return cand


def normalize_for_spice(lib_text: str) -> str:
    """Apply the known TINA->generic SPICE normalizations (M3 compat, subset)."""
    out_lines = []
    lines = lib_text.split('\r\n') if '\r\n' in lib_text else lib_text.split('\n')
    for line in lines:
        # 1) top-level SUBCKT without dot (TINA macro style)
        if re.match(r'^SUBCKT\s', line):
            line = '.' + line
        out_lines.append(line)
    text = '\n'.join(out_lines)
    # 2) merge .SUBCKT continuation lines (+ pin lists)
    merged = []
    i = 0
    while i < len(merged_placeholder if False else out_lines):
        line = out_lines[i]
        if re.match(r'^\.SUBCKT\s', line, re.I):
            full = line
            while i + 1 < len(out_lines) and re.match(r'^\s*\+', out_lines[i + 1]):
                i += 1
                full += ' ' + re.sub(r'^\s*\+\s*', '', out_lines[i])
            merged.append(full)
        else:
            merged.append(line)
        i += 1
    # 3) IF(cond,a,b) -> cond ? a : b  (ngspice ternary)
    def if_repl(m):
        inner = m.group(1)
        depth = 0
        for k, ch in enumerate(inner):
            if ch == '(':
                depth += 1
            elif ch == ')':
                depth -= 1
                if depth == 0:
                    head = inner[:k]
                    rest = inner[k + 1:]
                    parts = split_top(rest)
                    if len(parts) == 2:
                        return f'({head}) ? {parts[0]} : {parts[1]}'
                    return m.group(0)
        return m.group(0)

    def split_top(s):
        parts, depth, cur = [], 0, ''
        for ch in s:
            if ch == ',' and depth == 0:
                parts.append(cur)
                cur = ''
                continue
            if ch == '(':
                depth += 1
            elif ch == ')':
                depth -= 1
            cur += ch
        parts.append(cur)
        return [p.strip() for p in parts]

    def translate_ifs(s):
        """Rewrite PSpice IF(cond,a,b) to ngspice ternary (cond) ? a : b.

        Handles nested parens, nested IFs, and 'IF (' with whitespace.
        """
        result = []
        i = 0
        lower = s.lower()
        while i < len(s):
            hit = lower.find('if', i)
            if hit < 0:
                result.append(s[i:])
                break
            # word boundary
            if hit > 0 and (s[hit - 1].isalnum() or s[hit - 1] == '_'):
                result.append(s[i:hit + 2])
                i = hit + 2
                continue
            # skip whitespace after 'if' and require '('
            k = hit + 2
            while k < len(s) and s[k] in ' \t\r\n':
                k += 1
            if k >= len(s) or s[k] != '(':
                result.append(s[i:hit + 2])
                i = hit + 2
                continue
            result.append(s[i:hit])
            # scan balanced parens starting at s[k] == '('
            j = k
            depth = 0
            end = -1
            while j < len(s):
                if s[j] == '(':
                    depth += 1
                elif s[j] == ')':
                    depth -= 1
                    if depth == 0:
                        end = j
                        break
                j += 1
            if end < 0:
                result.append(s[hit:k + 1])
                i = k + 1
                continue
            inner = s[k + 1:end]
            parts = split_top(inner)
            if len(parts) != 3:
                result.append(s[hit:end + 1])
                i = end + 1
                continue
            cond = translate_ifs(parts[0])
            a = translate_ifs(parts[1])
            b = translate_ifs(parts[2])
            result.append(f'({cond}) ? {a} : {b}')
            i = end + 1
        return ''.join(result)

    text = '\n'.join(merged)
    text = translate_ifs(text)
    return text


def kill_tina(pid):
    """只结束本次 spawn 的 TINA 进程树，不触碰用户自己打开的 TINA。"""
    subprocess.run(['taskkill', '/F', '/T', '/PID', str(pid)], capture_output=True)


def main():
    global TINA
    ap = argparse.ArgumentParser()
    ap.add_argument('--tsc', help='circuit .TSC that uses the target library (direct open)')
    ap.add_argument('--cir', help='generated trigger .CIR netlist (opened via File>Import PSpice netlist, WM_COMMAND 0x2C)')
    ap.add_argument('--pattern', required=True, help='unique text inside the decrypted lib (e.g. SUBCKT DAC8820)')
    ap.add_argument('--out', required=True, help='output .lib path')
    ap.add_argument('--timeout', type=float, default=60, help='overall seconds')
    ap.add_argument('--tina', default=TINA, help='path to tina.exe')
    args = ap.parse_args()
    if not args.tsc and not args.cir:
        ap.error('either --tsc or --cir is required')

    TINA = args.tina

    captures = []
    lock_note = {'n': 0}

    def on_message(message, data):
        if message.get('type') == 'send':
            p = message['payload']
            if p.get('type') == 'capture' and data:
                captures.append((p.get('source'), data))
                print(f'[capture] {len(data)} bytes via {p.get("source")}', flush=True)
                # raw dump for byte-level comparison against static decryption
                rawdir = os.environ.get('TINA_RAW_CAP_DIR', r'C:\Users\dell\AppData\Local\Temp\tina_probe\raw_caps')
                os.makedirs(rawdir, exist_ok=True)
                with open(os.path.join(rawdir, f'cap_{len(captures):02d}_{p.get("source")}_{len(data)}.bin'), 'wb') as fh:
                    fh.write(data)
            elif p.get('type') == 'import-path':
                print(f'[import] dialog answered invisibly with {p.get("path")} (api {p.get("api")})', flush=True)
            elif p.get('type') == 'import-error':
                print(f'[import-error] {p.get("msg")}', flush=True)
        elif message.get('type') == 'error':
            print('[script-error]', message.get('description'), flush=True)

    # 不杀用户已经打开的 TINA；只清理本次 spawn 的 PID（见 finally）。
    device = frida.get_local_device()
    spawn_args = [TINA, args.tsc] if args.tsc else [TINA]
    pid = device.spawn(spawn_args)
    session = device.attach(pid)

    hidden = set()
    script = None
    hide_script = None
    try:
        # 0) 装载可见性 hook（splash 模式）：闪屏从不显示；编辑器等窗口由下方
        #    sweep_offscreen 移到屏幕外（SWP_NOACTIVATE 不抢焦点）。
        #    注意：不要在此处全藏窗口——实测会破坏 TINA 的库加载时序（解密缓冲不完整）。
        quiet_js_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'tina-run', 'tina_quiet.js')
        if os.path.exists(quiet_js_path):
            quiet_script = session.create_script(open(quiet_js_path, encoding='utf-8').read())
            quiet_script.on('message', lambda m, d: None)  # 诊断日志默认静默
            quiet_script.load()
        device.resume(pid)

        # Python 侧看门狗（保险层；主防线是 Frida hook 的零延迟 alpha=0）
        try:
            import sys as _sys
            _sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'tina-run'))
            from tina_quiet import QuietWatchdog
            watchdog = QuietWatchdog(pid, interval_ms=3).start()
        except Exception:
            watchdog = None

        # attach hooks EARLY: file-dialog hook must be in place before we send
        # the import command; capture hook active from the start is harmless.
        script = session.create_script(make_pattern_hook(args.pattern, 16, args.cir or ''))
        script.on('message', on_message)
        script.load()

        # wait for editor window (sweeping windows off-screen as they appear)
        editor = wait_for_window('TSchematicEditor', pid, 30, hidden)
        if not editor:
            print('[error] TSchematicEditor never appeared', flush=True)
            return 3
        time.sleep(3)  # let TINA finish loading libraries

        if args.cir:
            # generated trigger netlist: File > Import > PSpice netlist (0x2C).
            # The GetOpenFileNameW/A hook answers the dialog invisibly with our path.
            print('[i] sending import command for', args.cir, flush=True)
            user32.PostMessageW(editor, 0x111, 0x2C, 0)
            # wait for the netlist editor, then Compile (0x187) — compilation
            # parses .include and decrypts the referenced library
            netlist = wait_for_window('TNetlistEditor', pid, 15, hidden)
            if not netlist:
                print('[error] TNetlistEditor never appeared', flush=True)
                return 3
            time.sleep(2)
            print('[i] netlist editor up; sending Compile (0x187)', flush=True)
            user32.PostMessageW(netlist, 0x111, 0x187, 0)
        else:
            # .TSC trigger: circuit already references the lib at load time;
            # nudge with one transient sim if needed later.
            pass

        deadline = time.time() + args.timeout
        # 等到出现"完整"捕获或超时：TINA 的内部读取可能先产生中间分块缓冲
        # （实测偶发只抓到 8192B 半截块），必须等到能提取出完整库文本的捕获。
        # 判据作用在"提取候选"上：捕获可能是二进制头 + 内嵌文本的混合缓冲。
        def has_complete_capture():
            return any(_extract_candidate(data, args.pattern) for _src, data in captures)

        while time.time() < deadline and not has_complete_capture():
            script.post('scan')
            time.sleep(2)
            # 定期给 worker 增加捕获配额：TINA 会回收/重分配同一缓冲区
            if len(captures) >= 3 and not has_complete_capture():
                try:
                    script.post('scan')
                except Exception:
                    pass
        if not captures and args.tsc:
            # last resort: drive one transient sim to force decrypt
            user32.PostMessageW(editor, 0x111, 0xAB, 0)
            time.sleep(3)
            dlg = wait_for_window('TTranAnalDlg', pid, 5, hidden)
            if dlg:
                bt = ctypes.create_unicode_buffer(64)
                bc = ctypes.create_unicode_buffer(64)
                ok = []

                def ccb(h, lp):
                    user32.GetClassNameW(h, bc, 64)
                    if bc.value == 'TBitBtn':
                        user32.GetWindowTextW(h, bt, 64)
                        if '\u786e\u5b9a' in bt.value:
                            ok.append(h)
                            return False
                    return True

                WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
                user32.EnumChildWindows(dlg, WNDENUMPROC(ccb), 0)
                if ok:
                    user32.PostMessageW(ok[0], 0xF5, 0, 0)
                time.sleep(15)
                script.post('scan')
                time.sleep(3)
    finally:
        try:
            if 'watchdog' in dir() and watchdog is not None:
                watchdog.stop()
        except Exception:
            pass
        kill_tina(pid)

    if not captures:
        print('[error] no captures', flush=True)
        return 2

    # 从最大的捕获开始选：候选必须通过文本性 + .SUBCKT 结构校验才采用。
    # 校验作用在提取候选上，二进制/半截缓冲自然落到后面的候选。
    lib_text = None
    for _src, data in sorted(captures, key=lambda c: len(c[1]), reverse=True):
        lib_text = _extract_candidate(data, args.pattern)
        if lib_text:
            break
    if not lib_text:
        print('[error] no capture yields text with .SUBCKT/.ENDS structure', flush=True)
        return 4

    normalized = normalize_for_spice(lib_text)
    with open(args.out, 'w', encoding='latin1', newline='\n') as f:
        f.write(normalized)
    print(f'[ok] wrote {args.out}: {len(normalized)} chars', flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())
