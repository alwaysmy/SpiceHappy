# 抓解密调用栈（无 hide hook，避免干扰）
import frida, time, subprocess, os
TINA = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe'
TSC = r'C:\Users\dell\AppData\Local\Temp\tina_probe\dac8820.tsc'
HERE = os.path.dirname(os.path.abspath(__file__))

subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
time.sleep(1)
device = frida.get_local_device()
pid = device.spawn([TINA, TSC])
session = device.attach(pid)
script = session.create_script(open(os.path.join(HERE, 'find_decrypt_fn.js'), encoding='utf-8').read())
found = []
def on_msg(m, d):
    if m.get('type') == 'send':
        p = m['payload']
        if p.get('type') == 'decrypt-site':
            print(f"[HIT] size={p['size']}", flush=True)
            for i, fr in enumerate(p['backtrace']):
                print(f"  [{i:2d}] {fr}", flush=True)
            found.append(p)
        else:
            print('[hook]', p, flush=True)
    elif m.get('type') == 'error':
        print('[!]', m.get('description'), flush=True)
script.on('message', on_msg)
script.load()
device.resume(pid)
time.sleep(30)
subprocess.run(['taskkill', '/F', '/IM', 'tina.exe'], capture_output=True)
session.detach()
print(f'[i] {len(found)} hit(s)' if found else '[i] no hits')
