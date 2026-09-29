#!/usr/bin/env python
"""自愈 hook + .cir 导入触发解密：验证 hook 能否存活并命中，Stalker 抓虚调目标。"""
import frida
import time
import ctypes
import ctypes.wintypes as wt
import subprocess
import os

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
# 触发电路: 生产管线验证过的最小触发网表（TL431 用例），此处需要含 DAC8820 的 .cir
# 先用现有 TSC 装载路径验证 hook 存活 + 命中（.cir 触发下一步再做）
TSC = r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tests\fixtures\dac8820.tsc'

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)

device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
rearms = {'n': 0}


def on_message(message, data):
    if message.get('type') == 'send':
        p = message['payload']
        t = p.get('type')
        if t == 'hit':
            print(f"[hit] {p['rec']['name']} (tina+{p['rec']['rva']:x}) eax={p['rec']['eax']} edx={p['rec']['edx']} ecx={p['rec']['ecx']}", flush=True)
        elif t == 'rearm':
            rearms['n'] += 1
            if rearms['n'] <= 8 or p['ok']:
                print(f"[rearm] tina+{p['rva']:x} ok={p['ok']}", flush=True)
        elif t == 'factory-result':
            print(f"[factory] obj={p['obj']} vtable={p['vtable']} method={p['method']}", flush=True)
        elif t == 'factory-err':
            print('[factory-err]', p['msg'], flush=True)
        elif t == 'stalk-calls':
            print(f"[stalk] {p['n']} calls", flush=True)
            for c in p['list'][:40]:
                print('   ', c, flush=True)
        elif t == 'info':
            print('[i]', p['msg'], flush=True)
    elif message.get('type') == 'error':
        print('[!]', message.get('description'), flush=True)


script = session.create_script(open(os.path.join(HERE, 'selfheal_hooks.js'), encoding='utf-8').read())
script.on('message', on_message)
script.load()
device.resume(pid)


def class_of(h):
    buf = ctypes.create_unicode_buffer(64)
    ctypes.windll.user32.GetClassNameW(h, buf, 64)
    return buf.value


user32 = ctypes.windll.user32
deadline = time.time() + 50
while time.time() < deadline:
    time.sleep(0.5)
    found = []

    def cb(h, lp):
        p2 = wt.DWORD()
        user32.GetWindowThreadProcessId(h, ctypes.byref(p2))
        if p2.value == pid and class_of(h) == 'TSchematicEditor':
            found.append(h)
            return False
        return True
    WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
    user32.EnumWindows(WNDENUMPROC(cb), 0)
    if found:
        break
time.sleep(6)
api = script.exports_sync
print(f"[i] 会话结束: 累计重挂 {rearms['n']} 次, hook 命中 {len(api.hits())} 次", flush=True)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
