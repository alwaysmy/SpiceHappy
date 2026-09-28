#!/usr/bin/env python3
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


def class_of(h):
    buf = ctypes.create_unicode_buffer(64)
    user32.GetClassNameW(h, buf, 64)
    return buf.value


def title_of(h):
    buf = ctypes.create_unicode_buffer(128)
    user32.GetWindowTextW(h, buf, 128)
    return buf.value


def make_pattern_hook(pattern, maxcap):
    import json as _json
    return HOOK_TEMPLATE.replace('__PATTERN__', _json.dumps(pattern)).replace('__MAXCAP__', str(maxcap))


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


def wait_for_window(cls_name, tina_pid, timeout_s, hidden):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        sweep_offscreen(tina_pid, hidden)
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


def kill_tina():
    subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)


def main():
    global TINA
    ap = argparse.ArgumentParser()
    ap.add_argument('--tsc', required=True, help='circuit .TSC that uses the target library')
    ap.add_argument('--pattern', required=True, help='unique text inside the decrypted lib (e.g. SUBCKT DAC8820)')
    ap.add_argument('--out', required=True, help='output .lib path')
    ap.add_argument('--timeout', type=float, default=60, help='overall seconds')
    ap.add_argument('--tina', default=TINA, help='path to tina.exe')
    args = ap.parse_args()

    TINA = args.tina

    captures = []
    lock_note = {'n': 0}

    def on_message(message, data):
        if message.get('type') == 'send':
            p = message['payload']
            if p.get('type') == 'capture' and data:
                captures.append((p.get('source'), data))
                print(f'[capture] {len(data)} bytes via {p.get("source")}', flush=True)
        elif message.get('type') == 'error':
            print('[script-error]', message.get('description'), flush=True)

    kill_tina()
    time.sleep(1)

    device = frida.get_local_device()
    pid = device.spawn([TINA, args.tsc])
    session = device.attach(pid)
    device.resume(pid)

    hidden = set()
    try:
        # wait for editor window (sweeping windows off-screen as they appear)
        editor = wait_for_window('TSchematicEditor', pid, 30, hidden)
        if not editor:
            print('[error] TSchematicEditor never appeared', flush=True)
            return 3
        time.sleep(3)  # let TINA finish loading libraries
        # attach capture hook AFTER load (avoid startup interference)
        script = session.create_script(make_pattern_hook(args.pattern, 4))
        script.on('message', on_message)
        script.load()
        script.post('scan')
        deadline = time.time() + args.timeout
        while time.time() < deadline and not captures:
            script.post('scan')
            time.sleep(2)
        if not captures:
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
        kill_tina()

    if not captures:
        print('[error] no captures', flush=True)
        return 2

    # pick the largest capture and extract
    captures.sort(key=lambda c: len(c[1]), reverse=True)
    lib_text = None
    for src, data in captures:
        lib_text = extract_lib_text(data, args.pattern)
        if lib_text:
            break
    if not lib_text:
        print('[error] pattern found but no .SUBCKT/.ENDS structure extractable', flush=True)
        return 4

    normalized = normalize_for_spice(lib_text)
    with open(args.out, 'w', encoding='latin1', newline='\n') as f:
        f.write(normalized)
    print(f'[ok] wrote {args.out}: {len(normalized)} chars', flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())
