#!/usr/bin/env python3
"""
tina_run.py —— 驱动 TINA-TI 打开现成 .TSC、跑分析、导出结果（无头、窗口移出屏幕）。

分工（实测教训）：
  - 窗口查找/命令发送：Python ctypes（稳定，主线程上下文正确）
  - 文件对话框交互：Frida 进程内（跨进程 SetWindowText 对 Delphi 对话框无效）

用法：
  tina_run.py --tsc <file.tsc> --export <out> [--analysis 0xA7] [--export-cmd 0x19]
              [--dialog-title 导出文件] [--export-target editor|result] [--timeout 90]

常用命令 ID（TINA 9.3 实测，详见 docs/tina-automation.md）：
  分析：瞬态 0xAB / AC 0xA7 / DC 0xA2 / 设置 0x9D
  原理图导出：网表Tina 0x18 / 网表PSpice 0x19 / XML 0x1C / 图形 0x1A
  结果图导出：作为文本 0x177 / WAV 0x178 / 位图 0x174 / JPEG 0x175
"""
import argparse
import ctypes
import ctypes.wintypes as wt
import json
import os
import subprocess
import sys
import time

import frida

TINA_DEFAULT = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
user32 = ctypes.windll.user32
WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)


def class_of(h):
    buf = ctypes.create_unicode_buffer(64)
    user32.GetClassNameW(h, buf, 64)
    return buf.value


def title_of(h):
    buf = ctypes.create_unicode_buffer(256)
    user32.GetWindowTextW(h, buf, 256)
    return buf.value


def find_top(pid, cls, title_sub=None):
    result = []

    def cb(h, lp):
        p = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(p))
        if p.value == pid and class_of(h) == cls:
            t = title_of(h)
            if title_sub is None or title_sub in t:
                result.append(h)
                return False
        return True

    user32.EnumWindows(WNDENUMPROC(cb), 0)
    return result[0] if result else None


def find_child(parent, cls, title_sub=None):
    result = []

    def cb(h, lp):
        if class_of(h) == cls:
            t = title_of(h)
            if title_sub is None or title_sub in t:
                result.append(h)
                return False
        return True

    user32.EnumChildWindows(parent, WNDENUMPROC(cb), 0)
    return result[0] if result else None


def sweep_offscreen(pid, hidden):
    def cb(h, lp):
        if not user32.IsWindowVisible(h):
            return True
        p = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(p))
        if p.value != pid:
            return True
        cls = class_of(h)
        if cls.startswith('T') and h not in hidden:
            hidden.add(h)
            user32.SetWindowPos(h, -1, -32000, -32000, 0, 0, 0x1 | 0x10)
            user32.SetWindowPos(h, -2, -32000, -32000, 0, 0, 0x1 | 0x10)
        return True

    user32.EnumWindows(WNDENUMPROC(cb), 0)


def answer_dialog_via_frida(session, edit_hwnd, save_hwnd, out_path):
    js = (open(os.path.join(HERE, 'tina_dialog_answer.js'), encoding='utf-8').read()
          .replace('__EDIT_HWND__', str(int(edit_hwnd)))
          .replace('__SAVE_HWND__', str(int(save_hwnd)))
          .replace('__OUT_PATH__', out_path.replace('\\', '\\\\')))
    script = session.create_script(js)
    msgs = []

    def on_msg(m, d):
        if m.get('type') == 'send':
            msgs.append(m['payload'])
        elif m.get('type') == 'error':
            msgs.append({'type': 'script-error', 'msg': m.get('description')})

    script.on('message', on_msg)
    script.load()
    time.sleep(2)
    return msgs


def dismiss_startup_warning(pid):
    """TINA 启动时的库数据库一致性警告（忽略/否/是）会挡住编辑器，自动点『忽略』。"""
    dlg = find_top(pid, 'TMessageForm')
    if dlg is None:
        return False
    btn = (find_child(dlg, 'TButton', '忽略')
           or find_child(dlg, 'TButton', 'Ignore')
           or find_child(dlg, 'TButton', 'OK'))
    if btn is None:
        return False
    user32.SendMessageW(btn, 0xF5, 0, 0)  # BM_CLICK
    return True


def resolve_exported(out_abs):
    """TINA 会按导出类型给文件名追加扩展名（网表导出 → .CIR），这里做兜底解析。"""
    if os.path.exists(out_abs):
        return out_abs
    for ext in ('.CIR', '.cir', '.NET', '.net', '.TXT', '.txt'):
        cand = out_abs + ext
        if os.path.exists(cand):
            return cand
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--tsc', required=True)
    ap.add_argument('--export', required=True)
    ap.add_argument('--analysis', default='0xA7', help='分析命令 ID（默认 AC 0xA7；none 跳过）')
    ap.add_argument('--export-cmd', default='0x19', help='导出命令 ID（默认 PSpice 网表 0x19）')
    ap.add_argument('--export-target', default='editor', choices=['editor', 'result'])
    ap.add_argument('--dialog-title', default='导出', help='文件对话框标题片段')
    ap.add_argument('--timeout', type=float, default=90)
    ap.add_argument('--tina', default=TINA_DEFAULT)
    ap.add_argument('--keep-open', action='store_true')
    ap.add_argument('--quiet', action='store_true', help='不打印 hook 过程日志')
    ap.add_argument('--trace-js', default=None,
                    help='附加 Frida 脚本（引擎探针，如 tina_sparse_trace.js）')
    args = ap.parse_args()

    def cid(s):
        return None if s.lower() == 'none' else (int(s, 16) if s.lower().startswith('0x') else int(s))

    # 运行前先确认依赖的 JS 注入脚本存在，避免半途失败留下进程。
    for name in ('tina_hide.js', 'tina_dialog_answer.js'):
        if not os.path.exists(os.path.join(HERE, name)):
            print(f'[error] missing helper: {os.path.join(HERE, name)}', flush=True)
            return 3

    # 不杀用户已经打开的 TINA；只清理本次 spawn 的 PID（见下方结束清理）。
    device = frida.get_local_device()
    pid = device.spawn([args.tina, args.tsc])
    session = device.attach(pid)

    # 导出路径的窗口策略（与解密不同）：
    #   解密只需"读内存"，可以 alpha=0 全隐形；
    #   导出要**点击对话框**，layered(alpha=0) 窗口会干扰输入处理 → 不能全隐形。
    #   所以导出用 tina_hide.js：只做 WS_EX_NOACTIVATE（不抢焦点）+ 移出屏幕。
    quiet_src = open(os.path.join(HERE, 'tina_hide.js'), encoding='utf-8').read().replace('__HIDE_MODE__', 'splash')
    quiet_script = session.create_script(quiet_src)
    quiet_msgs = []

    def on_quiet(m, d):
        if m.get('type') == 'send':
            quiet_msgs.append(m['payload'])
            if not args.quiet and m.get('payload', {}).get('type') not in ('heartbeat',):
                print('[quiet]', m['payload'], flush=True)
        elif m.get('type') == 'error':
            print('[quiet!]', m.get('description'), flush=True)

    quiet_script.on('message', on_quiet)
    quiet_script.load()

    # 可选：引擎探针（Phase 3 M2）。在 resume 之前挂载，脚本内部自行等待模块加载。
    if args.trace_js:
        trace_src = open(args.trace_js, encoding='utf-8').read()
        trace_script = session.create_script(trace_src)

        def on_trace(m, d):
            if m.get('type') == 'send':
                print('[trace]', json.dumps(m['payload'], ensure_ascii=False), flush=True)
            elif m.get('type') == 'error':
                print('[trace!]', m.get('description'), flush=True)

        trace_script.on('message', on_trace)
        trace_script.load()

    device.resume(pid)

    # Python 侧看门狗（保险层）
    watchdog = None
    try:
        sys.path.insert(0, HERE)
        from tina_quiet import QuietWatchdog
        watchdog = QuietWatchdog(pid, interval_ms=3).start()
    except Exception as e:
        print('[warn] watchdog unavailable:', e, flush=True)

    hidden = set()
    out_abs = os.path.abspath(args.export)
    deadline = time.time() + args.timeout
    editor = None
    analysis_done = False
    export_sent = False
    dialog_answered = False
    result_cmd = cid(args.export_cmd)
    analysis_cmd = cid(args.analysis)

    while time.time() < deadline:
        sweep_offscreen(pid, hidden)
        if resolve_exported(out_abs):
            break
        if editor is None:
            if dismiss_startup_warning(pid):
                time.sleep(1)
            editor = find_top(pid, 'TSchematicEditor')
            if editor is None:
                time.sleep(0.3)
                continue
            time.sleep(3)  # 等库加载完
        # 1) 分析
        if analysis_cmd is not None and not analysis_done:
            user32.PostMessageW(editor, 0x111, analysis_cmd, 0)
            time.sleep(3)
            dlg = None
            for cls in ('TTranAnalDlg', 'TACAnalDlg', 'TAnalysisDlg', 'TACTransferDlg'):
                dlg = find_top(pid, cls)
                if dlg:
                    break
            if dlg:
                ok = find_child(dlg, 'TBitBtn', '确定') or find_child(dlg, 'Button', 'OK')
                if ok:
                    # PostMessage + 轮询：SendMessage 跨进程在模态对话框上可能挂死。
                    user32.PostMessageW(ok, 0xF5, 0, 0)
                    time.sleep(0.5)
            analysis_done = True
            time.sleep(5)
        # 2) 导出
        if not export_sent:
            target = editor
            if args.export_target == 'result':
                tdf = find_top(pid, 'TDFWindow')
                if tdf is None:
                    time.sleep(0.5)
                    continue
                target = tdf
            user32.PostMessageW(target, 0x111, result_cmd, 0)
            export_sent = True
            time.sleep(2)
        # 3) 答对话框（Frida 进程内）
        if export_sent and not dialog_answered:
            # 标题按语言可能不同；先按标题片段找，找不到再退回第一个 #32770。
            dlg = find_top(pid, '#32770', args.dialog_title) or find_top(pid, '#32770')
            if dlg:
                edit = find_child(dlg, 'Edit')
                save = find_child(dlg, 'Button', '保存') or find_child(dlg, 'Button', 'Save')
                if edit and save:
                    msgs = answer_dialog_via_frida(session, edit, save, out_abs)
                    for m in msgs:
                        print('[frida]', m, flush=True)
                    dialog_answered = True
                    time.sleep(2)
        time.sleep(0.4)

    if watchdog is not None:
        watchdog.stop()
    session.detach()
    if not args.keep_open:
        # 只结束本次 spawn 的进程树，不触碰用户自己打开的 TINA。
        subprocess.run(['taskkill', '/F', '/T', '/PID', str(pid)], capture_output=True)

    exported = resolve_exported(out_abs)
    if exported:
        print(f'[OK] exported: {exported} ({os.path.getsize(exported)} bytes)')
        return 0
    print(f'[FAIL] nothing written to {out_abs}')
    return 2


if __name__ == '__main__':
    sys.exit(main())
