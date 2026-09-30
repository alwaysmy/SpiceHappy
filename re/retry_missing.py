#!/usr/bin/env python
"""缺口重试: .tld 明文引脚行 → 精确触发网表 → 解密导出。
用法:
  python retry_missing.py --list          # 列出真实缺口
  python retry_missing.py --run [N]       # 重试全部(或前 N 个)
关键: 之前 --cir 失败根因 = 引脚数不匹配(TINA 解析在触达模型前就报错)。
.tld 是明文且含 'SUBCKT <model> <pins...>' 行 —— 引脚精确可得。
"""
import glob
import os
import re
import sys
import subprocess
import time

SPICELIB = r'C:\Program Files (x86)\DesignSoft\Tina 9 - TI\SPICELIB'
HERE = os.path.dirname(os.path.abspath(__file__))
WORK = os.path.join(HERE, 'decrypted')
TRIG = os.path.join(WORK, '_trig2')
os.makedirs(TRIG, exist_ok=True)


def encrypted_libs():
    out = {}
    for p in glob.glob(os.path.join(SPICELIB, '*.lib')):
        with open(p, 'rb') as f:
            if f.read(21) == b'<Encrypted Library>\n\r':
                out[os.path.basename(p)[:-4].upper()] = p
    return out


def tld_subckts(libname):
    """从 .tld 提取 (model, [pins]) 列表。.tld 是明文。"""
    tld = os.path.join(SPICELIB, libname + '.tld')
    if not os.path.exists(tld):
        return []
    text = open(tld, 'rb').read().decode('latin1')
    out = []
    for line in text.splitlines():
        m = re.match(r'\s*SUBCKT\s+(\S+)\s+(.*)', line, re.I)
        if m:
            model = m.group(1)
            pins = m.group(2).split()
            if pins:
                out.append((model, pins))
    return out


def exported_models():
    return {f[:-4].upper() for f in os.listdir(WORK) if f.endswith('.lib')}


def missing_libs():
    """真实缺口 = 该加密库没有任何模型被导出。"""
    exp = exported_models()
    out = []
    for libname, path in sorted(encrypted_libs().items()):
        subs = tld_subckts(libname)
        if not subs:
            out.append((libname, None, '无tld子电路'))
            continue
        if not any(m.upper() in exp for m, _ in subs):
            # 选第一个未导出模型
            model, pins = next(((m, p) for m, p in subs if m.upper() not in exp), subs[0])
            out.append((libname, (model, pins), ''))
    return out


def make_cir(libname, model, pins, libpath):
    copy = os.path.join(TRIG, f'{libname}.lib')
    if not os.path.exists(copy):
        data = open(libpath, 'rb').read()
        open(copy, 'wb').write(data)
    nodes = ' '.join(f'n{i+1}' for i in range(len(pins)))
    cir = os.path.join(TRIG, f'{libname}.cir')
    open(cir, 'w').write(f'* trig {model} ({len(pins)} pins)\nX1 {nodes} {model}\n.include {copy}\n.end\n')
    return cir


def run(limit=None):
    sys.path.insert(0, HERE)
    import tina_export as te
    gaps = missing_libs()
    todo = [(l, mp) for l, mp, _ in gaps if mp]
    print(f'[retry] 真实缺口 {len(gaps)} 库, 可重试(有引脚) {len(todo)}', flush=True)
    if limit:
        todo = todo[:limit]
    ok = 0
    for i, (libname, (model, pins)) in enumerate(todo):
        out = os.path.join(WORK, f'{model}.lib')
        if os.path.exists(out):
            ok += 1
            continue
        libpath = encrypted_libs()[libname]
        cir = make_cir(libname, model, pins, libpath)
        print(f'[{i+1}/{len(todo)}] {libname} -> {model} ({len(pins)} pins)', flush=True)
        try:
            good, note = te.export_model(model, cir=cir)
        except Exception as e:
            good, note = False, f'exc: {e}'
        print(f'    {"✓" if good else "✗"} {note}', flush=True)
        ok += good
    print(f'[retry] 成功 {ok}/{len(todo)}', flush=True)


if __name__ == '__main__':
    args = sys.argv[1:]
    if args and args[0] == '--list':
        for libname, mp, why in missing_libs():
            print(f'{libname:28} {mp[0] + " (" + str(len(mp[1])) + "p)" if mp else why}')
    elif args and args[0] == '--run':
        n = int(args[1]) if len(args) > 1 else None
        run(n)
    else:
        print(__doc__)
