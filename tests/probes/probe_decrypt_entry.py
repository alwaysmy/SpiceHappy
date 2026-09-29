# 观察解密入口函数的入参（L-1 验证）
import frida
import time
import subprocess
import os
import json

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\dac8820.tsc'
HERE = os.path.dirname(os.path.abspath(__file__))
OUT = r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tests\probes\decrypt_entry_probe.log'

# 候选：调用栈上持有解密缓冲的帧 + 其直接调用者
TARGETS = [0x171128, 0x5a6b46, 0x597e5d, 0x597a36]

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)

device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
src = (open(os.path.join(HERE, 'probe_decrypt_entry.js'), encoding='utf-8').read()
       .replace('__TARGETS__', json.dumps(TARGETS)))
script = session.create_script(src)

lines = []
counts = {}

def on_msg(m, d):
    if m.get('type') == 'send':
        p = m['payload']
        t = p.get('type')
        counts[t] = counts.get(t, 0) + 1
        if t == 'enter' and counts['enter'] <= 40:
            lines.append(json.dumps(p['info'], ensure_ascii=False))
        elif t in ('hooked', 'hook-failed', 'ready'):
            lines.append(json.dumps(p, ensure_ascii=False))
    elif m.get('type') == 'error':
        lines.append('[script-error] ' + str(m.get('description')))

script.on('message', on_msg)
script.load()
device.resume(pid)

time.sleep(40)

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
session.detach()

with open(OUT, 'w', encoding='utf-8') as f:
    f.write('\n'.join(lines))
print(f'[i] 统计: {counts}')
print(f'[i] 输出: {OUT}')
for l in lines[:16]:
    print('   ', l[:200])
