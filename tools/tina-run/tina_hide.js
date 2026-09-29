// tina_hide.js —— 让 TINA 启动过程对用户"不可见、不抢焦点"
//
// 模式（__HIDE_MODE__ 占位符由调用方替换）：
//   'splash' （默认，推荐）：只隐藏启动闪屏 TSplashScreen；其余窗口由调用方
//            用 SetWindowPos 移到屏幕外(-32000)+SWP_NOACTIVATE。
//            为什么不全藏：实测隐藏 TSchematicEditor 会改变 TINA 的库加载时序
//            （Delphi 的加载流程挂在窗口显示上），导致加密库解密缓冲不完整
//            （只捕到 8192B 的 TLD 索引块，缺 16384B 的完整库文本）。
//   'all'   ：隐藏所有窗口——会破坏需要库加载的流程（解密），仅用于
//            不需要解密的场景（如导出网表）。
//
// 覆盖的显示路径（防止窗口绕过 ShowWindow 直接创建为可见）：
//   ShowWindow / ShowWindowAsync（改写 cmd 为 SW_HIDE）
//   CreateWindowExW/A（剥掉 WS_VISIBLE）
//
// Frida 17 API：模块导出用 Process.getModuleByName(...).getExportByName(...)。
'use strict';

const HIDE_MODE = '__HIDE_MODE__';
const user32 = Process.getModuleByName('user32.dll');
const GetClassNameW = new NativeFunction(user32.getExportByName('GetClassNameW'), 'int', ['pointer', 'pointer', 'int']);

let hidden = 0;

function classNameOf(hwnd) {
  try {
    const buf = Memory.alloc(128);
    const n = GetClassNameW(hwnd, buf, 128);
    return n > 0 ? buf.readUtf16String(n) : '';
  } catch (e) {
    return '';
  }
}

function shouldHide(cls) {
  if (HIDE_MODE === 'all') return true;
  // splash 模式：闪屏必藏；其它窗口由调用方移出屏幕（见文件头说明）
  return cls === 'TSplashScreen';
}

for (const name of ['ShowWindow', 'ShowWindowAsync']) {
  Interceptor.attach(user32.getExportByName(name), {
    onEnter: function (args) {
      const cmd = args[1].toInt32();
      if (cmd >= 1 && cmd <= 11 && cmd !== 6) {
        const cls = classNameOf(args[0]);
        if (shouldHide(cls)) {
          args[1] = ptr(0); // 改写为 SW_HIDE
          hidden++;
          if (hidden <= 10) send({ type: 'hidden', api: name, cls: cls, origCmd: cmd, mode: HIDE_MODE });
        }
      }
    }
  });
}

// 主窗（TApplication）用 CreateWindowEx 的 WS_VISIBLE 直接创建，不经 ShowWindow。
// 仅 'all' 模式剥掉 WS_VISIBLE；'splash' 模式放行（由调用方移出屏幕）。
if (HIDE_MODE === 'all') {
  const WS_VISIBLE = 0x10000000;
  let stripped = 0;
  for (const name of ['CreateWindowExW', 'CreateWindowExA']) {
    Interceptor.attach(user32.getExportByName(name), {
      onEnter: function (args) {
        const style = args[3].toInt32() >>> 0;
        if (style & WS_VISIBLE) {
          args[3] = ptr((style & ~WS_VISIBLE) >>> 0);
          stripped++;
          if (stripped <= 10) send({ type: 'stripped-visible', api: name });
        }
      }
    });
  }
}

send({ type: 'hook-ready', mode: HIDE_MODE });
