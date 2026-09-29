#!/usr/bin/env python
"""运行时走 VMT 拿解密方法地址与字节。"""
import frida
import time
import ctypes
import ctypes.wintypes as wt
import subprocess
import os

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
HERE = os.path.dirname(os.path.abspath(__file__))
TSC = r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tests\fixtures\dac8820.tsc'

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)

device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)


def on_message(message, data):
    if message.get('type') == 'send':
        p = message['payload']
        t = p.get('type')
        if t == 'method':
            print(f"[method] 解密方法 @ {p['addr']}", flush=True)
            if data:
                fn = os.path.join(HERE, 'decrypt_method.bin')
                open(fn, 'wb').write(data)
                print(f"  96B -> {fn}: {data.hex(' ')}", flush=True)
        elif t == 'key-global':
            print(f"[key] 全局密钥 @ {p['addr']}: {data.hex(' ') if data else '无'}", flush=True)
        elif t in ('vmt', 'name', 'intf', 'intf-entry'):
            print(f"[{t}] {p}", flush=True)
        elif t == 'info':
            print('[i]', p['msg'], flush=True)
        elif t == 'error':
            print('[!]', p['msg'], flush=True)
    elif message.get('type') == 'error':
        print('[!]', message.get('description'), flush=True)


script = session.create_script(open(os.path.join(HERE, 'vmt_walk.js'), encoding='utf-8').read())
script.on('message', on_message)
script.load()
script.post('walk')  # 载入后先发一次（进程还没 resume，测 recv 通路）
time.sleep(1)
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
time.sleep(4)
print('[i] 编辑器窗口:', '已出现' if found else '未出现（超时）', flush=True)
# rpc 调用走 VMT
try:
    api = script.exports_sync
    result = api.walk()
    import json
    print(json.dumps(result, indent=2, ensure_ascii=False))
    if result.get('methodBytes'):
        open(os.path.join(HERE, 'decrypt_method.bin'), 'wb').write(bytes.fromhex(result['methodBytes']))
except Exception as e:
    print('[!] rpc 失败:', e, flush=True)
time.sleep(2)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
