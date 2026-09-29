// Frida: allow splash to show (it self-closes), then hide ONLY subsequent windows
// by rewriting their cmd to SW_SHOWMINNOACTIVE(7)? No — use SW_HIDE(0) for all
// windows EXCEPT TSplashScreen. Editor exists but never visible.
'use strict';

const GetClassNameW = new NativeFunction(Module.getGlobalExportByName('GetClassNameW'), 'int', ['pointer', 'pointer', 'int']);

function classNameOf(hwnd) {
  const buf = Memory.alloc(256);
  const n = GetClassNameW(hwnd, buf, 256);
  return buf.readUtf16String(n);
}

let hiddenClasses = {};

['ShowWindow', 'ShowWindowAsync'].forEach(function (name) {
  const orig = new NativeFunction(Module.getGlobalExportByName(name), 'int', ['pointer', 'int']);
  const replacement = new NativeCallback(function (hwnd, cmd) {
    const cls = classNameOf(hwnd);
    if (cls === 'TSplashScreen') {
      return orig(hwnd, cmd); // let splash show normally (self-closes)
    }
    if (cmd !== 0) {
      if (!hiddenClasses[cls]) {
        hiddenClasses[cls] = true;
        send({ type: 'hidden', cls: cls, origCmd: cmd });
      }
      return orig(hwnd, 0); // force-hide everything else
    }
    return orig(hwnd, cmd);
  }, 'int', ['pointer', 'int']);
  Interceptor.replace(Module.getGlobalExportByName(name), replacement);
});
