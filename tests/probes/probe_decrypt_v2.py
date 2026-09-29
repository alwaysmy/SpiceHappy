# 延迟装载验证：resume 后等自解码完成再 hook（或确认代码位置不同）
import frida
import time
import subprocess
import os
import json

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\dac8820.tsc'
HERE = os.path.dirname(os.path.abspath(__file__))
TARGETS = [0x171128, 0x5a6b46, 0x597e5d]

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)

device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
src = (open(os.path.join(HERE, 'probe_decrypt_v2.js'), encoding='utf-8').read()
       .replace('__TARGETS__', json.dumps(TARGETS)))
script = session.create_script(src)

logs = []

def on_msg(m, d):
    if m.get('type') == 'send':
        logs.append(m['payload'])
        t = m['payload'].get('type')
        if t in ('enter', 'bytes-at-install', 'hook-failed'):
            print('[hook]', json.dumps(m['payload'], ensure_ascii=False)[:260], flush=True)
    elif m.get('type') == 'error':
        print('[!]', m.get('description'), flush=True)

script.on('message', on_msg)
script.load()

# 关键：先 resume，等进程完成自解码（给 6 秒），再装 hook
device.resume(pid)
print('[i] resumed; waiting 6s for unpacker to settle...', flush=True)
time.sleep(6)

# 校验：此刻的字节 vs 早前 dump 的镜像（若不同说明代码位置/解包时机有差异）
for rva in TARGETS:
    r = script.exports_sync.peek(rva)
    print('[peek]', json.dumps(r)[:160], flush=True)

script.exports_sync.install(TARGETS)
print('[i] hooks installed late; observing 30s...', flush=True)
time.sleep(30)

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
session.detach()
enters = [l for l in logs if l.get('type') == 'enter']
print(f'[i] enter 事件: {len(enters)}')
for e in enters[:10]:
    print('   ', json.dumps(e, ensure_ascii=False)[:220])
