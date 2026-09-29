// Frida: intercept ShowWindow/ShowWindowAsync to log who shows what, optionally force-hide
'use strict';

const MODE = typeof MODE_VAR !== 'undefined' ? MODE_VAR : 'log'; // 'log' | 'hide'

const ShowWindow = Module.getGlobalExportByName('ShowWindow');
const ShowWindowAsync = Module.getGlobalExportByName('ShowWindowAsync');

function classNameOf(hwnd) {
  const buf = Memory.alloc(256);
  const n = new NativeFunction(Module.getGlobalExportByName('GetClassNameW'), 'int', ['pointer', 'pointer', 'int'])(
    hwnd, buf, 256);
  return buf.readUtf16String(n);
}

function titleOf(hwnd) {
  const buf = Memory.alloc(512);
  const n = new NativeFunction(Module.getGlobalExportByName('GetWindowTextW'), 'int', ['pointer', 'pointer', 'int'])(
    hwnd, buf, 512);
  return buf.readUtf16String(n);
}

const shown = {};

['ShowWindow', 'ShowWindowAsync'].forEach(function (name) {
  const ptr = name === 'ShowWindow' ? ShowWindow : ShowWindowAsync;
  Interceptor.attach(ptr, {
    onEnter: function (args) {
      this.hwnd = args[0];
      this.cmd = args[1].toInt32();
      this.cls = classNameOf(this.hwnd);
      this.title = titleOf(this.hwnd);
    },
    onLeave: function (retval) {
      if (this.cmd !== 0 && this.cmd !== 6 && this.cmd !== 5) { // not SW_HIDE(0)/SW_MINIMIZE(6)/SW_SHOWNA(5)...
        const key = this.cls + '|' + this.title;
        if (!shown[key]) {
          shown[key] = true;
          send({ type: 'show', api: name, cls: this.cls, title: this.title, cmd: this.cmd });
        }
      }
    }
  });
});
