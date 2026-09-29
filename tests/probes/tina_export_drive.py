# 用 Frida 在 TINA 进程内驱动导出对话框，然后检查文件是否落盘
import frida
import time
import subprocess
import os

OUT = r'D:\WorkDesigns\3_WorkTools\SpiceHappy\decrypted-tina\tina_export_test.cir'

pid = int(subprocess.run(['powershell', '-NoProfile', '-Command', '(Get-Process tina).Id'],
                         capture_output=True, text=True).stdout.split()[0])
print(f'[i] attaching to tina pid {pid}', flush=True)

session = frida.attach(pid)
script = session.create_script(open(r'D:\WorkDesigns\3_WorkTools\SpiceHappy\tests\probes\tina_drive_export.js', encoding='utf-8').read())

def on_message(message, data):
    if message.get('type') == 'send':
        print('[hook]', message['payload'], flush=True)
    elif message.get('type') == 'error':
        print('[!]', message.get('description'), flush=True)

script.on('message', on_message)
script.load()
time.sleep(4)
session.detach()

if os.path.exists(OUT):
    size = os.path.getsize(OUT)
    print(f'[+] FILE WRITTEN: {OUT} ({size} bytes)', flush=True)
    with open(OUT, 'r', encoding='latin1') as f:
        head = f.read(400)
    print('--- head ---')
    print(head)
else:
    print('[!] file not written; dialog may still be open', flush=True)
    # dump visible windows to see state
    r = subprocess.run(['powershell', '-NoProfile', '-Command',
        "Get-Process tina -ErrorAction SilentlyContinue | ForEach-Object { $_.MainWindowTitle }"],
        capture_output=True, text=True)
    print('tina main title:', r.stdout.strip())
