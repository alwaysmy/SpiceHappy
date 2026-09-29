// tina_quiet.js —— TINA 静默运行：窗口不上屏、不抢焦点、不破坏库加载（v4）
//
// 机制分层（每层都来自实测证据）：
//
// 【焦点】CreateWindowEx 时给顶层窗口加 WS_EX_NOACTIVATE —— Windows 标准的
//   "永不成为前台"机制。实测有效（拦 API 不够：splash 带 WS_VISIBLE 创建时
//   直接拿前台，根本不走 SetForegroundWindow）。
//
// 【位置】三层钳制，最后一道在消息层：
//   1) win32u!NtUserSetWindowPos（所有 user32 定位调用的汇聚点）
//   2) user32!SetWindowPos / MoveWindow / SetWindowPlacement
//   3) WndProc 的 WM_WINDOWPOSCHANGING：onEnter 拦一次，onLeave（应用自己的
//      处理器跑完之后）再拦一次 —— 这是"最后一票"，能打败应用自身的
//      "把窗口拉回屏幕"逻辑
//
// 【最大化】WndProc 里把 WM_SYSCOMMAND/SC_MAXIMIZE 改成 WM_NULL ——
//   实测 maxi 窗口无视 SetWindowPos（窗口管理器锁死位置），必须先阻止最大化
//
// 【物理不可见】WS_EX_LAYERED + alpha=0 —— 即使以上全部被绕过，像素透明度
//   为零 = 用户看不到任何东西（设计上的兜底，正常路径下不应被依赖）
//
// 【显示语义】splash: SW_HIDE（实测安全）；其他窗口: SW_SHOWNOACTIVATE
//   （保留"已显示"语义，否则破坏 Delphi 异步加载 → 解密缓冲不完整）
'use strict';

const user32 = Process.getModuleByName('user32.dll');
const kernel32 = Process.getModuleByName('kernel32.dll');

const GetClassNameW = new NativeFunction(user32.getExportByName('GetClassNameW'), 'int', ['pointer', 'pointer', 'int']);
const GetWindowThreadProcessId = new NativeFunction(user32.getExportByName('GetWindowThreadProcessId'), 'uint', ['pointer', 'pointer']);
const GetCurrentProcessId = new NativeFunction(kernel32.getExportByName('GetCurrentProcessId'), 'uint', []);
const GetWindowLongW = new NativeFunction(user32.getExportByName('GetWindowLongW'), 'int', ['pointer', 'int']);
const SetWindowLongW = new NativeFunction(user32.getExportByName('SetWindowLongW'), 'int', ['pointer', 'int', 'int']);
const SetLayeredWindowAttributes = new NativeFunction(user32.getExportByName('SetLayeredWindowAttributes'), 'int', ['pointer', 'uint', 'uint', 'uint']);
const SetWindowPosRaw = new NativeFunction(user32.getExportByName('SetWindowPos'), 'int', ['pointer', 'pointer', 'int', 'int', 'int', 'int', 'uint']);
const IsWindowVisibleRaw = new NativeFunction(user32.getExportByName('IsWindowVisible'), 'int', ['pointer']);
const GetWindowRectRaw = new NativeFunction(user32.getExportByName('GetWindowRect'), 'int', ['pointer', 'pointer']);
const EnumWindows = new NativeFunction(user32.getExportByName('EnumWindows'), 'int', ['pointer', 'pointer']);

const MY_PID = GetCurrentProcessId();

const SWP_NOSIZE = 0x1;
const SWP_NOMOVE = 0x2;
const SWP_NOACTIVATE = 0x10;
const WS_CHILD = 0x40000000;
const WS_VISIBLE = 0x10000000;
const WS_EX_NOACTIVATE = 0x08000000;
const WS_EX_LAYERED = 0x00080000;
const WS_EX_TOOLWINDOW = 0x00000080;
const GWL_STYLE = -16;
const GWL_EXSTYLE = -20;
const GWLP_WNDPROC = -4;
const OFFSCREEN = -32000;
const SW_SHOWNOACTIVATE = 4;
const LWA_ALPHA = 0x2;
const WM_SYSCOMMAND = 0x0112;
const SC_MAXIMIZE = 0xF030;
const WM_WINDOWPOSCHANGING = 0x0046;

const stats = {
  noactivate: 0, layeredAlpha0: 0, splashHidden: 0, noactivateShow: 0,
  offscreenCreate: 0, clampedNat: 0, clampedUser32: 0, clampedMove: 0,
  clampedPlacement: 0, focusBlocked: 0, wndProcMaximBlocked: 0,
  wndProcPosClamped: 0, watchdogCatches: 0, watchdogRuns: 0,
};

function classNameOf(hwnd) {
  try {
    const buf = Memory.alloc(128);
    const n = GetClassNameW(hwnd, buf, 128);
    return n > 0 ? buf.readUtf16String(n) : '';
  } catch (e) { return ''; }
}
function isOurs(hwnd) {
  try {
    const pidBuf = Memory.alloc(4);
    GetWindowThreadProcessId(hwnd, pidBuf);
    return pidBuf.readU32() === MY_PID;
  } catch (e) { return false; }
}
/** 顶层判定用 WS_CHILD 位（owned 窗口的 GetParent 返回 owner 非 null，不能用 GetParent） */
function isTopLevel(hwnd) {
  try { return (GetWindowLongW(hwnd, GWL_STYLE) & WS_CHILD) === 0; } catch (e) { return false; }
}
function pushOffscreen(hwnd) {
  try {
    SetWindowPosRaw(hwnd, ptr(-1), OFFSCREEN, OFFSCREEN, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE);
    SetWindowPosRaw(hwnd, ptr(-2), OFFSCREEN, OFFSCREEN, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE);
  } catch (e) {}
}
/** 扩展样式：永不激活 + 分层 + 工具窗（无任务栏按钮）+ alpha=0（物理不可见兜底） */
function makePassive(hwnd) {
  try {
    const ex = GetWindowLongW(hwnd, GWL_EXSTYLE) >>> 0;
    const want = ex | WS_EX_NOACTIVATE | WS_EX_LAYERED | WS_EX_TOOLWINDOW;
    if (want !== ex) SetWindowLongW(hwnd, GWL_EXSTYLE, want);
    SetLayeredWindowAttributes(hwnd, 0, 0, LWA_ALPHA);
    stats.layeredAlpha0++;
    if (stats.layeredAlpha0 <= 6) send({ type: 'layered-alpha0', cls: classNameOf(hwnd) });
  } catch (e) {}
}

// ---------- (1) CreateWindowEx：焦点/透明样式 + 可见窗口移出 ----------
const pendingWndProc = []; // 创建后要挂 WndProc 的顶层窗口
for (const name of ['CreateWindowExW', 'CreateWindowExA']) {
  Interceptor.attach(user32.getExportByName(name), {
    onEnter: function (args) {
      // 无条件给所有新窗口加 WS_EX_NOACTIVATE（子窗口加了无害；不激活永不抢焦点）
      const ex = args[0].toInt32() >>> 0;
      if (!(ex & WS_EX_NOACTIVATE)) {
        args[0] = ptr((ex | WS_EX_NOACTIVATE) >>> 0);
        stats.noactivate++;
      }
      this.visible = ((args[3].toInt32() >>> 0) & WS_VISIBLE) !== 0;
    },
    onLeave: function (retval) {
      if (retval.isNull()) return;
      // ⚠️ 顶层判定必须用 WS_CHILD 位，不能用 parent.isNull()：
      // 实测 TSchematicEditor 创建时带 parent（owned 窗口），
      // 用 parent 判断会漏掉它 → 它从未被加保护 → 在屏幕上闪现 350ms 的根因
      const style = GetWindowLongW(retval, GWL_STYLE) >>> 0;
      if (style & WS_CHILD) return;
      makePassive(retval);
      pendingWndProc.push(retval);
      if (this.visible) {
        pushOffscreen(retval);
        stats.offscreenCreate++;
        if (stats.offscreenCreate <= 8) send({ type: 'offscreen-on-create', cls: classNameOf(retval) });
      }
    }
  });
}

// ---------- (2) ShowWindow：splash 隐藏；其他 noactivate + 移出 ----------
for (const name of ['ShowWindow', 'ShowWindowAsync']) {
  Interceptor.attach(user32.getExportByName(name), {
    onEnter: function (args) {
      const cmd = args[1].toInt32();
      if (cmd === 0 || cmd === 6) return;
      if (cmd < 1 || cmd > 11) return;
      const cls = classNameOf(args[0]);
      if (cls === 'TSplashScreen') {
        args[1] = ptr(0);
        stats.splashHidden++;
        if (stats.splashHidden <= 4) send({ type: 'splash-hidden' });
        return;
      }
      if (cmd !== SW_SHOWNOACTIVATE) {
        args[1] = ptr(SW_SHOWNOACTIVATE);
        stats.noactivateShow++;
        if (stats.noactivateShow <= 8) send({ type: 'noactivate-show', api: name, cls: cls, origCmd: cmd });
      }
      // 关键：显示前就设 alpha=0（零延迟隐形，无需等 Python 看门狗轮询）
      makePassive(args[0]);
      pushOffscreen(args[0]);
    }
  });
}

// ---------- (3) 位置钳制：win32u → user32 → 消息层 ----------
let NatUserSetWindowPos = null;
let NatUserSetWindowPlacement = null;
try {
  const win32u = Process.getModuleByName('win32u.dll');
  NatUserSetWindowPos = win32u.getExportByName('NtUserSetWindowPos');
  NatUserSetWindowPlacement = win32u.getExportByName('NtUserSetWindowPlacement');
} catch (e) {}

function clampXy(tag, args, xi, yi, corner) {
  const x = args[xi].toInt32();
  const y = args[yi].toInt32();
  if (x > -30000 || y > -30000) {
    args[xi] = ptr(OFFSCREEN);
    args[yi] = ptr(OFFSCREEN);
    stats[corner]++;
    if (stats[corner] <= 10) send({ type: tag, cls: classNameOf(args[0]), from: '(' + x + ',' + y + ')' });
  }
}

if (NatUserSetWindowPos) {
  Interceptor.attach(NatUserSetWindowPos, {
    onEnter: function (args) {
      if (!isOurs(args[0]) || !isTopLevel(args[0])) return;
      const flags = args[6].toInt32() >>> 0;
      if (flags & SWP_NOMOVE) return;
      clampXy('clamp-natuser', args, 2, 3, 'clampedNat');
    }
  });
}
Interceptor.attach(user32.getExportByName('SetWindowPos'), {
  onEnter: function (args) {
    if (!isOurs(args[0]) || !isTopLevel(args[0])) return;
    const flags = args[6].toInt32() >>> 0;
    if (flags & SWP_NOMOVE) return;
    clampXy('clamp-user32', args, 2, 3, 'clampedUser32');
  }
});
Interceptor.attach(user32.getExportByName('MoveWindow'), {
  onEnter: function (args) {
    if (!isOurs(args[0]) || !isTopLevel(args[0])) return;
    clampXy('clamp-move', args, 1, 2, 'clampedMove');
  }
});
function clampPlacement(args, tag) {
  const hwnd = args[0];
  if (!isOurs(hwnd) || !isTopLevel(hwnd)) return;
  try {
    const wpl = args[1];
    if (wpl.add(8).readU32() === 0) return;
    wpl.add(8).writeU32(SW_SHOWNOACTIVATE);
    const left = wpl.add(28).readInt32();
    const top = wpl.add(32).readInt32();
    const right = wpl.add(36).readInt32();
    const bottom = wpl.add(40).readInt32();
    const w = right - left;
    const h = bottom - top;
    wpl.add(28).writeInt32(OFFSCREEN);
    wpl.add(32).writeInt32(OFFSCREEN);
    wpl.add(36).writeInt32(OFFSCREEN + (w > 0 ? w : 800));
    wpl.add(40).writeInt32(OFFSCREEN + (h > 0 ? h : 600));
    stats.clampedPlacement++;
    if (stats.clampedPlacement <= 8) send({ type: tag, cls: classNameOf(hwnd), from: '(' + left + ',' + top + ')' });
  } catch (e) {}
}
Interceptor.attach(user32.getExportByName('SetWindowPlacement'), {
  onEnter: function (args) { clampPlacement(args, 'clamp-placement'); }
});
if (NatUserSetWindowPlacement) {
  Interceptor.attach(NatUserSetWindowPlacement, {
    onEnter: function (args) { clampPlacement(args, 'clamp-placement-nat'); }
  });
}

// ---------- (4) 焦点 API 兜底 ----------
for (const name of ['SetForegroundWindow', 'BringWindowToTop', 'SetActiveWindow']) {
  const p = user32.getExportByName(name);
  if (!p) continue;
  const orig = new NativeFunction(p, 'int', ['pointer']);
  Interceptor.replace(p, new NativeCallback(function (hwnd) {
    if (isOurs(hwnd)) {
      stats.focusBlocked++;
      if (stats.focusBlocked <= 6) send({ type: 'focus-blocked', api: name, cls: classNameOf(hwnd) });
      return 0;
    }
    return orig(hwnd);
  }, 'int', ['pointer']));
}
try {
  const p = user32.getExportByName('SwitchToThisWindow');
  const orig = new NativeFunction(p, 'void', ['pointer', 'int']);
  Interceptor.replace(p, new NativeCallback(function (hwnd, altTab) {
    if (isOurs(hwnd)) { stats.focusBlocked++; return; }
    orig(hwnd, altTab);
  }, 'void', ['pointer', 'int']));
} catch (e) {}

// ---------- (5) WndProc 消息层：挡最大化 + 最终位置钳制 ----------
const hookedProcs = {};
let wndProcHookCount = 0;

function attachWndProc(hwnd, cls) {
  try {
    const proc = GetWindowLongW(hwnd, GWLP_WNDPROC);
    if (!proc) return;
    const key = String(proc);
    if (hookedProcs[key]) return;
    hookedProcs[key] = true;
    const procPtr = ptr(proc);
    Interceptor.attach(procPtr, {
      onEnter: function (args) {
        const h = args[0];
        const msg = args[1].toInt32() & 0xffff;
        this.isOursTop = isOurs(h) && isTopLevel(h);
        if (!this.isOursTop) return;
        if (msg === WM_SYSCOMMAND) {
          const sc = args[2].toInt32() & 0xfff0;
          if (sc === SC_MAXIMIZE) {
            args[1] = ptr(0); // 改成 WM_NULL，阻止最大化
            stats.wndProcMaximBlocked++;
            if (stats.wndProcMaximBlocked <= 6) send({ type: 'blocked-maximize', cls: classNameOf(h) });
          }
        } else if (msg === WM_WINDOWPOSCHANGING) {
          this.wpPtr = args[3];
          try {
            const flags = this.wpPtr.add(24).readU32();
            if (!(flags & SWP_NOMOVE)) {
              const x = this.wpPtr.add(8).readInt32();
              const y = this.wpPtr.add(12).readInt32();
              if (x > -30000 || y > -30000) {
                this.wpPtr.add(8).writeInt32(OFFSCREEN);
                this.wpPtr.add(12).writeInt32(OFFSCREEN);
                stats.wndProcPosClamped++;
                if (stats.wndProcPosClamped <= 10) send({ type: 'poschanging-clamp-enter', cls: classNameOf(h), from: '(' + x + ',' + y + ')' });
              }
            }
          } catch (e) {}
        }
      },
      onLeave: function () {
        // 最后一票：应用自己的处理器可能把位置改回屏幕内，这里再钳一次
        if (!this.wpPtr) return;
        try {
          const x = this.wpPtr.add(8).readInt32();
          const y = this.wpPtr.add(12).readInt32();
          if (x > -30000 || y > -30000) {
            this.wpPtr.add(8).writeInt32(OFFSCREEN);
            this.wpPtr.add(12).writeInt32(OFFSCREEN);
            stats.wndProcPosClamped++;
            if (stats.wndProcPosClamped <= 10) send({ type: 'poschanging-clamp-leave', cls: 'post-handler' });
          }
        } catch (e) {}
        this.wpPtr = null;
      }
    });
    wndProcHookCount++;
    if (wndProcHookCount <= 8) send({ type: 'wndproc-hooked', cls: cls, proc: procPtr.toString() });
  } catch (e) {
    send({ type: 'wndproc-hook-failed', cls: cls, err: String(e).slice(0, 80) });
  }
}
// 周期性地给新出现的顶层窗口挂 WndProc（窗口可能在钩子安装后才创建）
setInterval(function () {
  try {
    const cbs = new NativeCallback(function (h) {
      if (isOurs(h) && isTopLevel(h)) attachWndProc(h, classNameOf(h));
      return 1;
    }, 'int', ['pointer', 'pointer']);
    EnumWindows(cbs, ptr(0));
  } catch (e) {}
}, 500);

// ---------- (6) 看门狗：20ms 兜底（含最大化检测） ----------
const IsZoomed = new NativeFunction(user32.getExportByName('IsZoomed'), 'int', ['pointer']);
const ShowWindowRaw = new NativeFunction(user32.getExportByName('ShowWindow'), 'int', ['pointer', 'int']);
const watchdogCb = new NativeCallback(function (hwnd) {
  try {
    if (!isOurs(hwnd) || !isTopLevel(hwnd)) return 1;
    if (!IsWindowVisibleRaw(hwnd)) return 1;
    const rect = Memory.alloc(16);
    if (!GetWindowRectRaw(hwnd, rect)) return 1;
    const left = rect.readInt32();
    const top = rect.add(4).readInt32();
    const zoomed = IsZoomed(hwnd) !== 0;
    if (left > -30000 || top > -30000 || zoomed) {
      if (zoomed) ShowWindowRaw(hwnd, 9 /* SW_RESTORE */);
      pushOffscreen(hwnd);
      stats.watchdogCatches++;
      if (stats.watchdogCatches <= 12) {
        send({ type: 'watchdog-catch', cls: classNameOf(hwnd), from: '(' + left + ',' + top + ')', zoomed: zoomed });
      }
    }
  } catch (e) {}
  return 1;
}, 'int', ['pointer', 'pointer']);
setInterval(function () {
  try {
    stats.watchdogRuns++;
    EnumWindows(watchdogCb, ptr(0));
  } catch (e) {}
}, 20);

// 心跳：证明看门狗在跑（每 3 秒）
setInterval(function () {
  send({ type: 'heartbeat', runs: stats.watchdogRuns, catches: stats.watchdogCatches, wndprocs: wndProcHookCount });
}, 3000);

send({ type: 'quiet-ready', pid: MY_PID, layers: { win32uPos: !!NatUserSetWindowPos, win32uPlacement: !!NatUserSetWindowPlacement, wndproc: true, watchdog: '20ms' } });
