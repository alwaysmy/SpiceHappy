#!/usr/bin/env python3
"""
tina_quiet.py —— TINA 静默运行看门狗（Python 侧，10ms 轮询修正）
                      ── TINA 启动全过程对用户不可见、不抢焦点

为什么需要它：
  TINA 的窗口创建路径不止 CreateWindowExW/A（Delphi 内部还走 win32u），
  纯 API hook 无法覆盖全部路径（实测 TSchematicEditor 逃逸）。本看门狗从
  "结果"侧兜底：任何出现在屏幕上的可见窗口，立即设为分层全透明（alpha=0）
  并推离屏幕。alpha=0 是 Windows 标准的隐形窗口机制，位置被 TINA 拉回也看不见。

配合 Frida 侧（tina_quiet.js）：
  - WS_EX_NOACTIVATE：窗口永不成为前台（解决抢焦点）
  - ShowWindow 改 SW_SHOWNOACTIVATE + 移出屏幕（大部分窗口的第一道防线）

使用：
  wd = QuietWatchdog(pid)
  wd.start()
  ...
  wd.stop()
  print(wd.summary())
"""
import ctypes
import ctypes.wintypes as wt
import threading
import time

user32 = ctypes.windll.user32
WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)

GWL_STYLE = -16
GWL_EXSTYLE = -20
WS_CHILD = 0x40000000
WS_EX_LAYERED = 0x00080000
WS_EX_NOACTIVATE = 0x08000000
WS_EX_TRANSPARENT = 0x00000020
WS_EX_TOOLWINDOW = 0x00000080
LWA_ALPHA = 0x2
SWP_NOSIZE = 0x1
SWP_NOACTIVATE = 0x10
OFFSCREEN = -32000


class QuietWatchdog:
    def __init__(self, pid, interval_ms=10):
        self.pid = pid
        self.interval = interval_ms / 1000.0
        self._stop = threading.Event()
        self._thread = None
        self.stats = {
            'scans': 0,
            'transparented': 0,   # 设为 alpha=0 的窗口次数
            'pushed_offscreen': 0,
            'first_visible_at': None,   # 首次发现可见窗口的时间（相对启动）
            'was_ever_visible': False,  # 是否曾有窗口"用户可见"（alpha>0 且在屏幕内）
        }
        self._t0 = None
        self._fixed = set()  # 已处理过的 hwnd（避免重复处理，但位置可能要多次推）
        self.log = []

    def _style(self, h):
        try:
            return user32.GetWindowLongW(h, GWL_STYLE) & 0xFFFFFFFF
        except Exception:
            return 0

    def _exstyle(self, h):
        try:
            return user32.GetWindowLongW(h, GWL_EXSTYLE) & 0xFFFFFFFF
        except Exception:
            return 0

    def _alpha(self, h):
        """layered alpha；非 layered 返回 255"""
        if not (self._exstyle(h) & WS_EX_LAYERED):
            return 255
        key = ctypes.c_ulong(0)
        alpha = ctypes.c_ubyte(255)
        flags = ctypes.c_ulong(0)
        if user32.GetLayeredWindowAttributes(h, ctypes.byref(key), ctypes.byref(alpha), ctypes.byref(flags)):
            if flags.value & LWA_ALPHA:
                return alpha.value
        return 255

    def _rect(self, h):
        r = wt.RECT()
        if user32.GetWindowRect(h, ctypes.byref(r)):
            return r.left, r.top, r.right, r.bottom
        return None

    def _make_invisible(self, h, cls):
        """设分层全透明 + 工具窗 + 永不激活（三重保证）"""
        try:
            ex = self._exstyle(h)
            want = ex | WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
            if want != ex:
                user32.SetWindowLongW(h, GWL_EXSTYLE, want)
            user32.SetLayeredWindowAttributes(h, 0, 0, LWA_ALPHA)
            self.stats['transparented'] += 1
        except Exception:
            pass

    def _push_offscreen(self, h):
        try:
            user32.SetWindowPos(h, -1, OFFSCREEN, OFFSCREEN, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE)
            user32.SetWindowPos(h, -2, OFFSCREEN, OFFSCREEN, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE)
            self.stats['pushed_offscreen'] += 1
        except Exception:
            pass

    def _process_window(self, h, cls, title):
        style = self._style(h)
        if style & WS_CHILD:
            return  # 子窗口不管
        if not user32.IsWindowVisible(h):
            return
        rect = self._rect(h)
        if not rect:
            return
        l, t, r, b = rect
        w, hh = r - l, b - t
        if w <= 4 or hh <= 4:
            return  # 零尺寸
        on_screen = l > -25000 and t > -25000
        alpha = self._alpha(h)
        user_can_see = on_screen and alpha > 0
        if user_can_see:
            if self.stats['first_visible_at'] is None:
                self.stats['first_visible_at'] = round(time.time() - self._t0, 3)
                self.log.append(f'first-visible t={self.stats["first_visible_at"]}s {cls}@{l},{t} alpha={alpha}')
            self.stats['was_ever_visible'] = True
            # 立即处理：透明 + 推走
            self._make_invisible(h, cls)
            self._push_offscreen(h)
            self.log.append(f'fixed {cls}@{l},{t} (alpha {alpha}->0)')

    def _loop(self):
        while not self._stop.is_set():
            self.stats['scans'] += 1
            rows = []

            def cb(h, lp):
                p = wt.DWORD()
                user32.GetWindowThreadProcessId(h, ctypes.byref(p))
                if p.value == self.pid:
                    buf = ctypes.create_unicode_buffer(64)
                    user32.GetClassNameW(h, buf, 64)
                    tb = ctypes.create_unicode_buffer(128)
                    user32.GetWindowTextW(h, tb, 128)
                    rows.append((h, buf.value, tb.value))
                return True

            try:
                user32.EnumWindows(WNDENUMPROC(cb), 0)
            except Exception:
                pass
            for (h, cls, title) in rows:
                self._process_window(h, cls, title)
            time.sleep(self.interval)

    def start(self):
        self._t0 = time.time()
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, daemon=True)
        self._thread.start()
        return self

    def stop(self):
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=2)

    def summary(self):
        s = self.stats
        return (f"watchdog: scans={s['scans']} transparented={s['transparented']} "
                f"pushed={s['pushed_offscreen']} was_ever_visible={s['was_ever_visible']} "
                f"first_visible_at={s['first_visible_at']}")
