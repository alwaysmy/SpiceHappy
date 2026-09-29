// TINA export-dialog drive v2 (fix NativeCallback arg counts)
'use strict';

const OUT_PATH = 'D:\\WorkDesigns\\3_WorkTools\\SpiceHappy\\decrypted-tina\\tina_export_test.cir';

const EnumWindowsP = Module.getGlobalExportByName('EnumWindows');
const EnumChildWindowsP = Module.getGlobalExportByName('EnumChildWindows');
const GetClassNameW = new NativeFunction(Module.getGlobalExportByName('GetClassNameW'), 'int', ['pointer', 'pointer', 'int']);
const GetWindowTextW = new NativeFunction(Module.getGlobalExportByName('GetWindowTextW'), 'int', ['pointer', 'pointer', 'int']);
const SetWindowTextW = new NativeFunction(Module.getGlobalExportByName('SetWindowTextW'), 'int', ['pointer', 'pointer']);
const SendMessageW = new NativeFunction(Module.getGlobalExportByName('SendMessageW'), 'pointer', ['pointer', 'uint', 'pointer', 'pointer']);

function classOf(h) {
  const buf = Memory.alloc(128);
  const n = GetClassNameW(h, buf, 128);
  return n > 0 ? buf.readUtf16String(n) : '';
}
function titleOf(h) {
  const buf = Memory.alloc(256);
  const n = GetWindowTextW(h, buf, 256);
  return n > 0 ? buf.readUtf16String(n) : '';
}

const results = { dialog: null, edit: null, saveBtn: null };

// EnumChildWindows callback: (HWND, LPARAM) -> BOOL  => (pointer, pointer) -> int
const childCb = new NativeCallback(function (h, lp) {
  void lp;
  const cls = classOf(h);
  if (cls === 'Edit' && !results.edit) results.edit = h;
  if (cls === 'Button' && /保存/.test(titleOf(h)) && !results.saveBtn) results.saveBtn = h;
  return 1;
}, 'int', ['pointer', 'pointer']);

const topCb = new NativeCallback(function (h, lp) {
  void lp;
  if (classOf(h) === '#32770' && /导出/.test(titleOf(h))) {
    results.dialog = h;
    const enumChild = new NativeFunction(EnumChildWindowsP, 'int', ['pointer', 'pointer', 'pointer']);
    enumChild(h, childCb, ptr(0));
    return 0;
  }
  return 1;
}, 'int', ['pointer', 'pointer']);

const enumWindows = new NativeFunction(EnumWindowsP, 'int', ['pointer', 'pointer']);
enumWindows(topCb, ptr(0));

send({
  type: 'scan',
  dialog: results.dialog ? results.dialog.toString() : null,
  edit: results.edit ? results.edit.toString() : null,
  save: results.saveBtn ? results.saveBtn.toString() : null,
});

if (results.dialog && results.edit && results.saveBtn) {
  const wide = Memory.allocUtf16String(OUT_PATH);
  const r1 = SetWindowTextW(results.edit, wide);
  send({ type: 'settext', ret: r1 });
  SendMessageW(results.saveBtn, 0xF5, ptr(0), ptr(0));
  send({ type: 'clicked' });
} else {
  send({ type: 'incomplete' });
}
