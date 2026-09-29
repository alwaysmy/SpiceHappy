#!/usr/bin/env python3
"""
verify_user_perspective.py —— 用户视角最终验证（两条路径）

对每条生产路径，用独立的观察线程（10ms）记录：
  - 是否有窗口"用户可见"（可见 + 尺寸>0 + 屏内 + alpha>0）
  - 是否有窗口抢走前台焦点

判定：两者都必须为 0 次。
"""
import ctypes
import ctypes.wintypes as wt
import os
import subprocess
import sys
import threading
import time

user32 = ctypes.windll.user32
WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
GWL_EXSTYLE = -20
WS_EX_LAYERED = 0x00080000
LWA_ALPHA = 0x2


class Observer:
    def __init__(self):
        self.on_screen = []
        self.focus = []
        self._running = False
        self._thread = None

    def _alpha(self, h):
        ex = user32.GetWindowLongW(h, GWL_EXSTYLE) & 0xFFFFFFFF
        if not (ex & WS_EX_LAYERED):
            return 255
        key = ctypes.c_ulong(0)
        a = ctypes.c_ubyte(255)
        f = ctypes.c_ulong(0)
        if user32.GetLayeredWindowAttributes(h, ctypes.byref(key), ctypes.byref(a), ctypes.byref(f)):
            if f.value & LWA_ALPHA:
                return a.value
        return 255

    def _loop(self, pid):
        t0 = time.time()
        while self._running:
            rows = []

            def cb(h, lp):
                p = wt.DWORD()
                user32.GetWindowThreadProcessId(h, ctypes.byref(p))
                if p.value == pid:
                    buf = ctypes.create_unicode_buffer(64)
                    user32.GetClassNameW(h, buf, 64)
                    rows.append((h, buf.value))
                return True

            user32.EnumWindows(WNDENUMPROC(cb), 0)
            for (h, cls) in rows:
                if not user32.IsWindowVisible(h):
                    continue
                r = wt.RECT()
                if not user32.GetWindowRect(h, ctypes.byref(r)):
                    continue
                if r.right - r.left <= 4 or r.bottom - r.top <= 4:
                    continue
                on_screen = r.left > -25000 and r.top > -25000
                a = self._alpha(h)
                if on_screen and a > 0:
                    self.on_screen.append((round(time.time() - t0, 3), f'{cls}@({r.left},{r.top}) alpha={a}'))
            fg = user32.GetForegroundWindow()
            if fg:
                p = wt.DWORD()
                user32.GetWindowThreadProcessId(fg, ctypes.byref(p))
                if p.value == pid:
                    self.focus.append(round(time.time() - t0, 3))
            time.sleep(0.01)

    def start(self, pid):
        self._running = True
        self._thread = threading.Thread(target=self._loop, args=(pid,), daemon=True)
        self._thread.start()

    def stop(self):
        self._running = False
        if self._thread:
            self._thread.join(timeout=2)

    def find_tina_pid(self):
        out = subprocess.run(['powershell', '-NoProfile', '-Command',
                              '(Get-Process tina -ErrorAction SilentlyContinue | Select-Object -First 1).Id'],
                             capture_output=True, text=True).stdout.strip()
        return int(out) if out.isdigit() else None


def run_case(name, cmd):
    print(f'\n=== {name} ===', flush=True)
    subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
    time.sleep(1)

    base = r'D:\WorkDesigns\3_WorkTools\SpiceHappy'
    proc = subprocess.Popen(cmd, cwd=base, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)

    obs = Observer()
    # 等 TINA 出现后再开始观察（避免把启动前的空窗算进去）
    pid = None
    for _ in range(30):
        time.sleep(0.3)
        pid = obs.find_tina_pid()
        if pid:
            break
    if not pid:
        print('  [!] TINA never started', flush=True)
        proc.wait(timeout=120)
        return False

    obs.start(pid)
    out, _ = proc.communicate(timeout=180)
    obs.stop()
    subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)

    ok = proc.returncode == 0
    print(f'  命令退出码: {proc.returncode}  {"OK" if ok else "FAIL"}')
    vis = len(obs.on_screen)
    foc = len(obs.focus)
    print(f'  用户可见窗口采样: {vis}  {"✓" if vis == 0 else "✗"}')
    if vis:
        for t, w in obs.on_screen[:4]:
            print(f'     t={t}s {w}')
    print(f'  焦点被抢采样:     {foc}  {"✓" if foc == 0 else "✗"}')
    for line in out.strip().split('\n')[-3:]:
        print(f'  | {line}')

    passed = ok and vis == 0 and foc == 0
    print(f'  → {"✅ PASS" if passed else "❌ FAIL"}')
    return passed


def main():
    base = r'D:\WorkDesigns\3_WorkTools\SpiceHappy'
    py = os.path.join(base, '.venv-frida', 'Scripts', 'python.exe')

    cases = [
        ('解密路径 (tina-decrypt DAC8820)',
         ['npx.cmd', 'tsx', 'src/cli/index.ts', 'tina-decrypt', 'DAC8820']),
        ('导出路径 (tina-run → 网表)',
         [py, r'tools\tina-run\tina_run.py', '--tsc', r'C:\Users\dell\AppData\Local\Temp\tina_probe\dac8820.tsc',
          '--export', r'D:\WorkDesigns\3_WorkTools\SpiceHappy\decrypted-tina\vp_export.cir',
          '--analysis', 'none', '--quiet']),
    ]
    results = []
    for name, cmd in cases:
        results.append((name, run_case(name, cmd)))

    print('\n' + '=' * 60)
    print('用户视角验证汇总:')
    for name, ok in results:
        print(f'  {"✅" if ok else "❌"} {name}')
    allok = all(ok for _, ok in results)
    print(f'\n总体: {"✅ 两条路径均无可见窗口、无焦点抢占" if allok else "❌ 存在失败项"}')
    return 0 if allok else 1


if __name__ == '__main__':
    sys.exit(main())
