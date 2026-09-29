// tina_offscreen.js —— 窗口"创建即移出屏幕"（消除闪现）
//
// 与旧方案的区别：旧方案由 Python 每 0.5s 轮询扫窗口再移，窗口会闪现；
// 本方案在 Frida 里 hook 窗口显示路径，在显示调用发生的同一时刻把窗口移到
// 屏幕外(-32000) + 不激活，用户永远看不到。
//
// 为什么不直接 SW_HIDE：实测全藏窗口会破坏 TINA 的库加载时序（解密缓冲不完整）。
// 所以：窗口照常"显示"（状态一致，不影响 TINA 内部逻辑），但位置在屏幕外。
'use strict';

const user32 = Process.getModuleByName('user32.dll');
const SetWindowPos = new NativeFunction(user32.getExportByName('SetWindowPos'), 'int', ['pointer', 'pointer', 'int', 'int', 'int', 'int', 'uint']);
const GetClassNameW = new NativeFunction(user32.getExportByName('GetClassNameW'), 'int', ['pointer', 'pointer', 'int']);

const SWP_NOSIZE = 0x1;
const SWP_NOACTIVATE = 0x10;
const HWND_TOP = ptr(-1);
const HWND_NOTOPMOST = ptr(-2);

let moved = 0;

function classNameOf(hwnd) {
  try {
    const buf = Memory.alloc(128);
    const n = GetClassNameW(hwnd, buf, 128);
    return n > 0 ? buf.readUtf16String(n) : '';
  } catch (e) {
    return '';
  }
}

/** 移到屏幕外，全程 NOACTIVATE（不抢焦点） */
function pushOffscreen(hwnd) {
  try {
    SetWindowPos(hwnd, HWND_TOP, -32000, -32000, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE);
    SetWindowPos(hwnd, HWND_NOTOPMOST, -32000, -32000, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE);
  } catch (e) {}
}

// 在显示调用发生的同一时刻移出 —— 这是消除闪现的关键
for (const [name, cmdArg] of [['ShowWindow', 1], ['ShowWindowAsync', 1]]) {
  Interceptor.attach(user32.getExportByName(name), {
    onEnter: function (args) {
      const cmd = args[1].toInt32();
      if (cmd >= 1 && cmd <= 11 && cmd !== 6) {
        pushOffscreen(args[0]);
        moved++;
        if (moved <= 12) send({ type: 'offscreen', api: name, cls: classNameOf(args[0]), cmd: cmd });
      }
    }
  });
}

// CreateWindowEx 创建时就带 WS_VISIBLE 的（主窗）：创建后立即移出
// （不剥 WS_VISIBLE —— 剥掉会改变 TINA 内部对窗口状态的判断）
const WS_VISIBLE = 0x10000000;
for (const name of ['CreateWindowExW', 'CreateWindowExA']) {
  Interceptor.attach(user32.getExportByName(name), {
    onEnter: function (args) {
      this.wantVisible = (args[3].toInt32() >>> 0) & WS_VISIBLE ? true : false;
    },
    onLeave: function (retval) {
      if (this.wantVisible && !retval.isNull()) {
        pushOffscreen(retval);
        moved++;
        if (moved <= 12) send({ type: 'offscreen-on-create', cls: classNameOf(retval) });
      }
    }
  });
}

// SetWindowPos(SWP_SHOWWINDOW) 显示路径
const SWP_SHOWWINDOW = 0x40;
Interceptor.attach(user32.getExportByName('SetWindowPos'), {
  onEnter: function (args) {
    const flags = args[6].toInt32() >>> 0;
    if (flags & SWP_SHOWWINDOW) {
      // 保留原意图但把位置改成屏幕外
      args[1] = HWND_TOP;
      args[2] = ptr(-32000);
      args[3] = ptr(-32000);
      args[6] = ptr((flags | SWP_NOSIZE | SWP_NOACTIVATE) >>> 0);
      moved++;
      if (moved <= 12) send({ type: 'offscreen-setpos', cls: classNameOf(args[0]) });
    }
  }
});

send({ type: 'hook-ready', note: 'windows are pushed offscreen at display time (no flicker)' });
