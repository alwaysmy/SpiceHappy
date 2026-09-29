// tina_run.js —— 在 TINA 进程内完成：跑分析 + 导出结果/网表
//
// 关键实现要点（实测教训）：
//  - 文件对话框的驱动必须在 TINA 进程内执行（跨进程 SendMessage 对 Delphi 无效）
//  - 所有窗口操作要放到 setTimeout 里延迟执行：script.load() 尚未返回时不能同步
//    阻塞在 SendMessageW 上（TINA 模态循环会拖死 Frida 的加载线程 → TransportError）
'use strict';

const CONFIG = __TINA_CFG__;

const EnumWindowsP = Module.getGlobalExportByName('EnumWindows');
const EnumChildWindowsP = Module.getGlobalExportByName('EnumChildWindows');
const GetClassNameW = new NativeFunction(Module.getGlobalExportByName('GetClassNameW'), 'int', ['pointer', 'pointer', 'int']);
const GetWindowTextW = new NativeFunction(Module.getGlobalExportByName('GetWindowTextW'), 'int', ['pointer', 'pointer', 'int']);
const SetWindowTextW = new NativeFunction(Module.getGlobalExportByName('SetWindowTextW'), 'int', ['pointer', 'pointer']);
const SendMessageW = new NativeFunction(Module.getGlobalExportByName('SendMessageW'), 'pointer', ['pointer', 'uint', 'pointer', 'pointer']);
const PostMessageW = new NativeFunction(Module.getGlobalExportByName('PostMessageW'), 'int', ['pointer', 'uint', 'pointer', 'pointer']);
const EnumChildWindows = new NativeFunction(EnumChildWindowsP, 'int', ['pointer', 'pointer', 'pointer']);
const EnumWindows = new NativeFunction(EnumWindowsP, 'int', ['pointer', 'pointer']);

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
function findTop(cls, titleRe) {
  let found = null;
  const cb = new NativeCallback(function (h, lp) {
    void lp;
    if (classOf(h) === cls && (!titleRe || titleRe.test(titleOf(h)))) { found = h; return 0; }
    return 1;
  }, 'int', ['pointer', 'pointer']);
  EnumWindows(cb, ptr(0));
  return found;
}
function findChild(parent, cls, titleRe) {
  let found = null;
  const cb = new NativeCallback(function (h, lp) {
    void lp;
    if (classOf(h) === cls && (!titleRe || titleRe.test(titleOf(h)))) { found = h; return 0; }
    return 1;
  }, 'int', ['pointer', 'pointer']);
  EnumChildWindows(parent, cb, ptr(0));
  return found;
}
function answerFileDialog(titleRe, outPath) {
  const dlg = findTop('#32770', titleRe);
  if (!dlg) return { ok: false, why: 'dialog not found' };
  const edit = findChild(dlg, 'Edit', null);
  const save = findChild(dlg, 'Button', /保存|Save/);
  if (!edit || !save) return { ok: false, why: `edit=${!!edit} save=${!!save}` };
  SetWindowTextW(edit, Memory.allocUtf16String(outPath));
  SendMessageW(save, 0xF5, ptr(0), ptr(0));
  return { ok: true };
}

// ---- 主流程：全部在 setTimeout 链里跑，保证 script.load() 先返回 ----
const steps = [];
if (CONFIG.analysis) {
  steps.push(function () {
    const editor = findTop('TSchematicEditor', null);
    if (!editor) { send({ type: 'error', msg: 'no TSchematicEditor' }); return; }
    send({ type: 'editor', hwnd: editor.toString(), title: titleOf(editor) });
    // PostMessage 异步，不阻塞本线程
    PostMessageW(editor, 0x111, ptr(CONFIG.analysis), ptr(0));
    send({ type: 'analysis-sent', cmd: CONFIG.analysis });
  });
  steps.push(function () {
    // 若弹分析参数对话框，点确定
    const dlg = findTop('TTranAnalDlg', null) || findTop('TACAnalDlg', null);
    if (dlg) {
      const ok = findChild(dlg, 'TBitBtn', /\u786e\u5b9a/);
      if (ok) { SendMessageW(ok, 0xF5, ptr(0), ptr(0)); send({ type: 'analysis-ok' }); }
    }
  });
}
for (const step of CONFIG.exports || []) {
  steps.push(function () {
    let target = findTop('TSchematicEditor', null);
    if (step.target === 'result') {
      const tdf = findTop('TDFWindow', null);
      if (!tdf) { send({ type: 'warn', msg: 'no TDFWindow' }); return; }
      target = tdf;
    }
    if (!target) { send({ type: 'error', msg: 'no target window for export' }); return; }
    PostMessageW(target, 0x111, ptr(step.cmd), ptr(0));
    send({ type: 'export-sent', cmd: step.cmd });
  });
  steps.push(function () {
    const r = answerFileDialog(new RegExp(step.dialogTitle), step.out);
    send({ type: 'export-result', out: step.out, result: r });
  });
}
steps.push(function () { send({ type: 'done' }); });

let i = 0;
const DELAY = CONFIG.stepDelayMs || 2500;
(function next() {
  if (i >= steps.length) return;
  const fn = steps[i++];
  try { fn(); } catch (e) { send({ type: 'step-error', msg: String(e) }); }
  setTimeout(next, DELAY);
})();
