// Frida: force-hide all TINA windows by rewriting ShowWindow cmd to SW_HIDE
'use strict';

const GetClassNameW = new NativeFunction(Module.getGlobalExportByName('GetClassNameW'), 'int', ['pointer', 'pointer', 'int']);
const GetWindowTextW = new NativeFunction(Module.getGlobalExportByName('GetWindowTextW'), 'int', ['pointer', 'pointer', 'int']);

function classNameOf(hwnd) {
  const buf = Memory.alloc(256);
  const n = GetClassNameW(hwnd, buf, 256);
  return buf.readUtf16String(n);
}
function titleOf(hwnd) {
  const buf = Memory.alloc(512);
  const n = GetWindowTextW(hwnd, buf, 512);
  return buf.readUtf16String(n);
}

// allowlist of classes we keep visible (none by default; splash always hidden)
let hideCount = 0;

['ShowWindow', 'ShowWindowAsync'].forEach(function (name) {
  Interceptor.attach(Module.getGlobalExportByName(name), {
    onEnter: function (args) {
      this.hwnd = args[0];
      this.cmd = args[1].toInt32();
    },
    onLeave: function () {
      if (this.cmd === 0) return; // already SW_HIDE
      const cls = classNameOf(this.hwnd);
      // hide everything (headless); log once per class
      args0_rewrite(this.hwnd, cls);
    }
  });
});

function args0_rewrite(hwnd, cls) {
  // rewrite is not possible in onLeave for ShowWindow (already executed);
  // we use onEnter replacement instead via attach below.
}

// Real rewrite: replace ShowWindow entirely
['ShowWindow', 'ShowWindowAsync'].forEach(function (name) {
  const orig = new NativeFunction(Module.getGlobalExportByName(name), 'int', ['pointer', 'int']);
  const replacement = new NativeCallback(function (hwnd, cmd) {
    const cls = classNameOf(hwnd);
    hideCount++;
    if (hideCount <= 12) {
      send({ type: 'hidden', api: name, cls: cls, origCmd: cmd });
    }
    // call original with SW_HIDE (0) — window created but never shown
    return orig(hwnd, 0);
  }, 'int', ['pointer', 'int']);
  Interceptor.replace(Module.getGlobalExportByName(name), replacement);
});
