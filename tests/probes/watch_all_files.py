# Run DAC8820 load with ALL SPICELIB file-open logging (spawn-time hook)
import frida
import time
import subprocess

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\dac8820.tsc'

def on_message(message, data):
    if message.get('type') == 'send':
        p = message['payload']
        if p.get('type') == 'open':
            print(f"[open-{p['api']}] {p['path']} (handle {p.get('handle')})", flush=True)
        else:
            print('[hook]', p, flush=True)
    elif message.get('type') == 'error':
        print('[!]', message.get('description'), flush=True)

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)

device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
script = session.create_script(open(r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tests\probes\watch_all_files.js', encoding='utf-8').read())
script.on('message', on_message)
script.load()
device.resume(pid)
print('[i] spawned with full file logging, 40s', flush=True)
time.sleep(40)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
print('[i] done', flush=True)
