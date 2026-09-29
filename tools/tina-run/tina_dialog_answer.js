// tina_dialog_answer.js —— 只做一件事：回答文件对话框（在 TINA 进程内）
// 窗口查找、命令发送都由 Python 侧用 ctypes 完成（稳定）；
// 这里只解决"跨进程 SetWindowText 对 Delphi IFileDialog 无效"的问题。
//
// 参数（由 Python 注入）：
//   __EDIT_HWND__  文件名编辑框 HWND（十进制字符串）
//   __SAVE_HWND__  保存按钮 HWND
//   __OUT_PATH__   目标路径
'use strict';

const EDIT_HWND = ptr(parseInt('__EDIT_HWND__', 10));
const SAVE_HWND = ptr(parseInt('__SAVE_HWND__', 10));
const OUT_PATH = '__OUT_PATH__';

const SetWindowTextW = new NativeFunction(Module.getGlobalExportByName('SetWindowTextW'), 'int', ['pointer', 'pointer']);
const SendMessageW = new NativeFunction(Module.getGlobalExportByName('SendMessageW'), 'pointer', ['pointer', 'uint', 'pointer', 'pointer']);
const PostMessageW = new NativeFunction(Module.getGlobalExportByName('PostMessageW'), 'int', ['pointer', 'uint', 'pointer', 'pointer']);

setTimeout(function () {
  try {
    const r = SetWindowTextW(EDIT_HWND, Memory.allocUtf16String(OUT_PATH));
    send({ type: 'settext', ret: r });
    // 同步点击（进程内点击对 Delphi 有效）
    SendMessageW(SAVE_HWND, 0xF5, ptr(0), ptr(0));
    send({ type: 'clicked' });
  } catch (e) {
    send({ type: 'error', msg: String(e) });
  }
}, 300);
