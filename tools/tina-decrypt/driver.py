# Frida driver: attach to tina.exe, load hook, poll-scan, save captures
import frida
import sys
import time
import threading

PID = int(sys.argv[1])
DURATION = float(sys.argv[2]) if len(sys.argv) > 2 else 90.0
OUT = r'C:\Users\dell\AppData\Local\Temp\tina_probe\frida_captures'
import os
os.makedirs(OUT, exist_ok=True)

captures = 0
lock = threading.Lock()

def on_message(message, data):
    global captures
    if message.get('type') == 'send':
        payload = message.get('payload', {})
        if payload.get('type') == 'capture':
            with lock:
                captures += 1
                n = captures
            size = payload.get('size', 0)
            src = payload.get('source', '?')
            addr = payload.get('addr', '?')
            path = os.path.join(OUT, f'capture_{n}_{src}_{size}.bin')
            with open(path, 'wb') as f:
                f.write(data)
            print(f'[+] capture {n}: {size} bytes from {src} @ {addr} -> {path}', flush=True)
        elif payload.get('type') == 'scan-done':
            print(f'[i] scan pass complete', flush=True)
    elif message.get('type') == 'error':
        print('[!] script error:', message.get('description'), flush=True)

session = frida.attach(PID)
script = session.create_script(open(r'C:\Users\dell\AppData\Local\Temp\tina_probe\hook.js', 'r', encoding='utf-8').read())
script.on('message', on_message)
script.load()
print(f'[i] hooked pid {PID}, polling for {DURATION}s', flush=True)

deadline = time.time() + DURATION
while time.time() < deadline:
    try:
        script.post('scan')
    except Exception as e:
        print('[!] post failed:', e, flush=True)
        break
    time.sleep(1.0)
    if captures >= 6:
        break

print(f'[i] done, {captures} captures', flush=True)
session.detach()
