import frida, time, os, json
pid = os.getpid()
session = frida.attach(pid)
script = session.create_script(open(os.path.join(os.path.dirname(__file__), 'frida_api_probe.js')).read())
out = []
script.on('message', lambda m, d: out.append(m))
script.load()
time.sleep(2)
if out and out[0].get('type') == 'send':
    print(json.dumps(out[0]['payload'], indent=1, ensure_ascii=False))
else:
    print(out)
session.detach()
