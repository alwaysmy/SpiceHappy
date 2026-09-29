# Frida spawn-mode: launch tina.exe suspended-instrumented, log ShowWindow calls
import frida
import sys
import time

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\dac8820.tsc'
DURATION = 20.0

def on_message(message, data):
    if message.get('type') == 'send':
        p = message['payload']
        if p.get('type') == 'show':
            print(f"[show] {p['api']:16s} cmd={p['cmd']:<4d} class=[{p['cls']}] title=[{p['title']}]", flush=True)
    elif message.get('type') == 'error':
        print('[!] ', message.get('description'), flush=True)

device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
script = session.create_script(open(r'C:\Users\dell\AppData\Local\Temp\tina_probe\showlog.js', encoding='utf-8').read())
script.on('message', on_message)
script.load()
device.resume(pid)
print(f'[i] spawned pid {pid}, watching {DURATION}s', flush=True)
time.sleep(DURATION)
session.detach()
print('[i] done', flush=True)
