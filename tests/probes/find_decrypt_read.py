# Drive DAC8820 load while monitoring ciphertext page access
import frida
import time
import ctypes
import ctypes.wintypes as wt
import subprocess

TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\dac8820.tsc'

def class_of(h):
    buf = ctypes.create_unicode_buffer(64)
    ctypes.windll.user32.GetClassNameW(h, buf, 64)
    return buf.value

def on_message(message, data):
    if message.get('type') == 'send':
        print('[hook]', message['payload'], flush=True)
    elif message.get('type') == 'error':
        print('[!]', message.get('description'), flush=True)

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)

device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
script = session.create_script(open(r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tests\probes\find_decrypt_read.js', encoding='utf-8').read())
script.on('message', on_message)
script.load()
device.resume(pid)
print('[i] spawned with ciphertext monitor', flush=True)
time.sleep(30)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
print('[i] done', flush=True)
