# verify_quiet.py —— 严格验证 TINA 静默运行（三源交叉，硬门禁）
#
# 监控源：
#   A) 30ms 轮询：所有 TINA 窗口的 rect+visible（抓"出现在屏幕上"）
#   B) 30ms 轮询：GetForegroundWindow（抓"抢焦点"）
#   C) Frida 日志：所有显示/焦点调用的拦截记录
#
# 门禁（全部必须通过）：
#   G1 零次 on-screen 窗口（rect 落在屏幕坐标域内）
#   G2 零次焦点被 TINA 抢走
#   G3 解密产物完整（含 .ENDS，≥ 8KB）
#   G4 无残留进程
import ctypes
import ctypes.wintypes as wt
import json
import os
import subprocess
import sys
import threading
import time

sys.path.insert(0, r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tools\tina-decrypt')
sys.path.insert(0, r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tools\tina-run')
import frida
from tina_quiet import QuietWatchdog

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\dac8820.tsc'
QUIET_JS = r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tools\tina-run\tina_quiet.js'
OUT_DIR = r'D:\WorkDesigns\3_WorkTools\SpiceHappy\decrypted-tina'
OUT_LIB = os.path.join(OUT_DIR, 'DAC8820.lib')
WORKER = r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tools\tina-decrypt\tina_worker.py'
FRIDA_PY = r'D:\WorkDesigns\3_WorkTools\SpiceHappy\.venv-frida\Scripts\python.exe'

user32 = ctypes.windll.user32
WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)

# ---------------- 监控 ----------------
class Monitor:
    def __init__(self):
        self.pid = None
        self.on_screen_samples = []   # (t, [class@rect])
        self.focus_samples = []       # (t, foreground_title)
        self.transparent_samples = []  # (t, cls@pos) 位置在屏幕内但 alpha=0
        self.running = False
        self.thread = None

    def _class_of(self, h):
        buf = ctypes.create_unicode_buffer(64)
        user32.GetClassNameW(h, buf, 64)
        return buf.value

    def _title_of(self, h):
        buf = ctypes.create_unicode_buffer(128)
        user32.GetWindowTextW(h, buf, 128)
        return buf.value

    def _windows_of_pid(self):
        rows = []

        def cb(h, lp):
            p = wt.DWORD()
            user32.GetWindowThreadProcessId(h, ctypes.byref(p))
            if p.value == self.pid:
                r = wt.RECT()
                user32.GetWindowRect(h, ctypes.byref(r))
                rows.append((h, self._class_of(h), self._title_of(h), r.left, r.top, r.right, r.bottom, user32.IsWindowVisible(h)))
            return True

        user32.EnumWindows(WNDENUMPROC(cb), 0)
        return rows

    def _alpha_of(self, h):
        """返回窗口的 layered alpha（0..255）；非 layered 返回 255（不透明）"""
        GWL_EXSTYLE = -20
        WS_EX_LAYERED = 0x00080000
        LWA_ALPHA = 0x2
        try:
            ex = user32.GetWindowLongW(h, GWL_EXSTYLE) & 0xFFFFFFFF
            if not (ex & WS_EX_LAYERED):
                return 255
            key = ctypes.c_ulong(0)
            alpha = ctypes.c_ubyte(255)
            flags = ctypes.c_ulong(0)
            if user32.GetLayeredWindowAttributes(h, ctypes.byref(key), ctypes.byref(alpha), ctypes.byref(flags)):
                if flags.value & LWA_ALPHA:
                    return alpha.value
            return 255
        except Exception:
            return 255

    def _loop(self):
        t0 = time.time()
        while self.running:
            rows = self._windows_of_pid()
            # G1: "用户能看到" = 可见 + 尺寸>4px + 位置在屏幕内 + alpha>0
            # （alpha=0 的 layered 窗口是 Windows 标准隐形窗口，用户看不到）
            on_screen = []
            for (h, cls, title, l, t, r, b, vis) in rows:
                w_px, h_px = r - l, b - t
                if not (vis and w_px > 4 and h_px > 4):
                    continue
                on_screen_pos = l > -25000 and t > -25000
                alpha = self._alpha_of(h)
                if on_screen_pos and alpha > 0:
                    on_screen.append(f'{cls}[{title}]@({l},{t},{r},{b}) alpha={alpha}')
                elif on_screen_pos and alpha == 0:
                    # 位置在屏幕内但全透明 —— 单独记录（技术存在但用户不可见）
                    self.transparent_samples.append((round(time.time() - t0, 3), f'{cls}@{l},{t}'))
            if on_screen:
                self.on_screen_samples.append((round(time.time() - t0, 3), on_screen))
            # G2: 焦点
            fg = user32.GetForegroundWindow()
            if fg:
                p = wt.DWORD()
                user32.GetWindowThreadProcessId(fg, ctypes.byref(p))
                if p.value == self.pid:
                    self.focus_samples.append((round(time.time() - t0, 3), self._title_of(fg) or self._class_of(fg)))
            time.sleep(0.01)

    def start(self, pid):
        self.pid = pid
        self.running = True
        self.thread = threading.Thread(target=self._loop, daemon=True)
        self.thread.start()

    def stop(self):
        self.running = False
        if self.thread:
            self.thread.join(timeout=2)


# ---------------- 主流程 ----------------
def main():
    # 清理旧进程与产物
    subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
    time.sleep(1)
    if os.path.exists(OUT_LIB):
        os.remove(OUT_LIB)

    monitor = Monitor()
    frida_log = []

    device = frida.get_local_device()
    pid = device.spawn([TINA, TSC])
    session = device.attach(pid)
    quiet = session.create_script(open(QUIET_JS, encoding='utf-8').read())

    def on_msg(m, d):
        if m.get('type') == 'send':
            frida_log.append(m['payload'])
        elif m.get('type') == 'error':
            frida_log.append({'type': 'script-error', 'msg': m.get('description')})

    quiet.on('message', on_msg)
    quiet.load()
    device.resume(pid)
    watchdog = QuietWatchdog(pid, interval_ms=3).start()   # 生产代码：8ms 修正
    monitor.start(pid)                                      # 独立观察者（只观察不修正）
    print(f'[i] spawned pid={pid}, watchdog 3ms + independent monitor 10ms', flush=True)

    # 解密工作：复用 worker 的捕获逻辑（这里简化为等待 + 内存扫描由 worker 完成）
    # 直接跑 CLI 路径：让 worker 自己 spawn 会另起进程 → 所以这里手动做 capture
    # 简化：等待编辑器出现完成加载，然后用单独脚本扫描捕获
    deadline = time.time() + 40
    captured = None
    scan_script = None

    CAPTURE = r'''
    'use strict';
    const ntdll = Process.getModuleByName('ntdll.dll');
    const RtlSizeHeap = new NativeFunction(ntdll.getExportByName('RtlSizeHeap'), 'size_t', ['pointer','uint32','pointer']);
    let cap = 0;
    Interceptor.attach(ntdll.getExportByName('RtlFreeHeap'), {
      onEnter: function (args) {
        if (cap >= 4) return;
        let size = 0;
        try { size = Number(RtlSizeHeap(args[0], args[1].toInt32()>>>0, args[2])); } catch (e) { return; }
        if (size < 8192 || size > 262144) return;
        try {
          const buf = args[2].readByteArray(size);
          const bytes = new Uint8Array(buf);
          const pat = 'SUBCKT DAC8820';
          outer: for (let i = 0; i + pat.length <= bytes.length; i++) {
            for (let j = 0; j < pat.length; j++) if (bytes[i+j] !== pat.charCodeAt(j)) continue outer;
            const text = String.fromCharCode.apply(null, bytes);
            send({ type: 'cap', size: size, hasEnds: text.indexOf('.ENDS') !== -1 }, buf);
            cap++;
            return;
          }
        } catch (e) {}
      }
    });
    '''
    scan = session.create_script(CAPTURE)

    def on_cap(m, d):
        nonlocal captured
        if m.get('type') == 'send' and m.get('payload', {}).get('type') == 'cap':
            p = m['payload']
            frida_log.append({'type': 'capture', 'size': p['size'], 'hasEnds': p['hasEnds']})
            if p['hasEnds'] and d:
                text = bytes(d).decode('latin1')
                i = text.find('SUBCKT DAC8820')
                txt = text[i:]
                # 截到最后一个 .ENDS
                last = txt.upper().rfind('.ENDS')
                if last >= 0:
                    eol = txt.find('\n', last)
                    cand = txt[:eol + 1 if eol >= 0 else last + 5]
                    print(f'[+] captured: {len(cand)} chars', flush=True)
                    if captured is None or len(cand) > len(captured):
                        captured = cand

    scan.on('message', on_cap)
    scan.load()

    while time.time() < deadline and not captured:
        time.sleep(0.5)

    monitor.stop()
    watchdog.stop()
    print('[i] ' + watchdog.summary(), flush=True)
    try:
        quiet.unload()
        scan.unload()
        session.detach()
    except Exception:
        pass
    subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
    time.sleep(0.5)

    # 写产物
    wrote = False
    if captured:
        os.makedirs(OUT_DIR, exist_ok=True)
        with open(OUT_LIB, 'w', encoding='latin1', newline='\n') as f:
            f.write(captured)
        wrote = True

    # ---------------- 门禁评估 ----------------
    print('\n===== 验证结果 =====')
    g1 = len(monitor.on_screen_samples) == 0
    g2 = len(monitor.focus_samples) == 0
    g3 = wrote and os.path.getsize(OUT_LIB) >= 8000 and 'ENDS' in open(OUT_LIB, encoding='latin1').read().upper()
    leftover = subprocess.run(['powershell', '-NoProfile', '-Command',
                               '@(Get-Process tina -ErrorAction SilentlyContinue).Count'],
                              capture_output=True, text=True).stdout.strip()
    g4 = leftover == '0'

    print(f'G1 零 on-screen 窗口:    {"PASS" if g1 else "FAIL"}  (采样命中 {len(monitor.on_screen_samples)} 次)')
    if not g1:
        for t, w in monitor.on_screen_samples[:5]:
            print(f'     t={t}s {w}')
    print(f'     附: 屏幕内但 alpha=0 的窗口采样 {len(monitor.transparent_samples)} 次（用户不可见，技术存在）')
    print(f'G2 零焦点抢占:          {"PASS" if g2 else "FAIL"}  (采样命中 {len(monitor.focus_samples)} 次)')
    if not g2:
        for t, f in monitor.focus_samples[:5]:
            print(f'     t={t}s foreground={f}')
    print(f'G3 解密产物完整:        {"PASS" if g3 else "FAIL"}  ({os.path.getsize(OUT_LIB) if wrote else 0} bytes)')
    print(f'G4 无残留进程:          {"PASS" if g4 else "FAIL"}  (残留 {leftover})')

    hook_events = frida_log
    # 按事件类型分组统计（不设白名单——任何被过滤掉的日志都会掩盖真相）
    by_type = {}
    for e in hook_events:
        t = e.get('type', 'unknown')
        by_type.setdefault(t, []).append(e)
    print(f'\nFrida 全部事件（{len(hook_events)} 条，按类型）:')
    for t, items in by_type.items():
        print(f'  [{t}] x{len(items)}')
        for e in items[:3]:
            print('     ', json.dumps(e, ensure_ascii=False)[:160])
    # 事件时间线（前 30 条，看顺序）
    print('\n事件时间线（前 30 条）:')
    for e in hook_events[:30]:
        print('   ', json.dumps(e, ensure_ascii=False)[:150])

    # on-screen 窗口出现的时间区间（判断是"一直可见"还是"闪现后又消失"）
    if monitor.on_screen_samples:
        first_t = monitor.on_screen_samples[0][0]
        last_t = monitor.on_screen_samples[-1][0]
        print(f'\non-screen 时间区间: t={first_t}s .. t={last_t}s（共 {len(monitor.on_screen_samples)} 次采样命中）')

    allpass = g1 and g2 and g3 and g4
    print(f'\n总体: {"✅ 全部门禁通过" if allpass else "❌ 存在失败门禁"}')
    return 0 if allpass else 1


if __name__ == '__main__':
    sys.exit(main())
