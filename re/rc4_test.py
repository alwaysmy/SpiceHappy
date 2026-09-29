#!/usr/bin/env python
"""RC4 假设检验：用候选密钥对 DAC882X.lib 做 RC4 解密，看是否出现 SPICE 文本。"""
import os

LIB = r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib'
raw = open(LIB, 'rb').read()
C = raw[0x15:]


def rc4_stream(key: bytes, n: int):
    S = list(range(256))
    j = 0
    for i in range(256):
        j = (j + S[i] + key[i % len(key)]) & 0xFF
        S[i], S[j] = S[j], S[i]
    out = bytearray()
    i = j = 0
    for _ in range(n):
        i = (i + 1) & 0xFF
        j = (j + S[i]) & 0xFF
        S[i], S[j] = S[j], S[i]
        out.append(S[(S[i] + S[j]) & 0xFF])
    return bytes(out)


def score(b: bytes) -> int:
    """可打印 ASCII 占比。"""
    return sum(1 for x in b if 32 <= x < 127 or x in (9, 10, 13)) / len(b)


tld = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.tld', 'rb').read()
pin_line = tld.split(b'\r\n')[1] if b'\r\n' in tld else b''

keys = {
    'tld_pin_line': pin_line,
    'tld_full': tld,
    'header21': raw[:0x15],
    'ct8': C[:8],
    'ct16': C[:16],
    'name DAC8820': b'DAC8820',
    'name DAC882X': b'DAC882X',
    'filename': b'DAC882X.lib',
    'zeros8': b'\x00' * 8,
}

for name, key in keys.items():
    if not key:
        continue
    ks = rc4_stream(key, min(len(C), 96))
    pt = bytes(a ^ b for a, b in zip(C[:96], ks))
    s = score(pt)
    mark = ' ★★★' if s > 0.9 else (' ★' if s > 0.6 else '')
    print(f'{name:16} (len {len(key):3}): score={s:.2f} {pt[:48]!r}{mark}')
