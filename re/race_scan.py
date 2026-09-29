#!/usr/bin/env python
"""SPICELIB 移走状态下: spawn 后立即高频抢扫密文/明文标记。"""
import frida
import time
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
first_ct = {'addr': None, 't': None}


def on_message(message, data):
    if message.get('type') == 'send':
        p = message['payload']
        t = p.get('type')
        if t == 'ct-found':
            dt = time.time() - t0
            if first_ct['addr'] is None:
                first_ct['addr'] = p['addr']
                first_ct['t'] = dt
            print(f"[CT] {p['addr']} prot={p['prot']} t={dt:.2f}s", flush=True)
        elif t == 'pt-found':
            print(f"[PT] {p['addr']} prot={p['prot']} t={time.time() - t0:.2f}s", flush=True)
        elif t == 'access':
            print(f"[ACCESS] {p['op']} from {p['from']} (addr {p['addr']})", flush=True)
        elif t == 'mam':
            print(f"[MAM] page {p['page']}", flush=True)
        elif t in ('mam-err',):
            print(f"[mam-err] {p['msg']}", flush=True)
        elif t == 'info':
            print('[i]', p['msg'], flush=True)
    elif message.get('type') == 'error':
        print('[!]', message.get('description'), flush=True)


script = session.create_script(open(os.path.join(HERE, 'race_scan.js'), encoding='utf-8').read())
script.on('message', on_message)
script.load()
api = script.exports_sync
device.resume(pid)
t0 = time.time()

# 高频抢扫 20 秒
while time.time() - t0 < 20:
    try:
        r = api.scan()
        if r['newCT'] or r['newPT']:
            print(f"[scan] t={time.time() - t0:.2f}s newCT={r['newCT']} newPT={r['newPT']}", flush=True)
    except Exception as e:
        print('[scan-err]', e, flush=True)
        break

st = api.state()
print(f"\n=== 结果: CT {st['ct']} 处, PT {st['pt']} 处, 首个密文 @ {first_ct['addr']} (t={first_ct['t']}) ===", flush=True)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
