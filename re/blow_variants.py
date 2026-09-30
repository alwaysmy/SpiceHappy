#!/usr/bin/env python
"""密钥变体批量测试: 对 DAC882X 首块 ECB 找可打印命中"""
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

S = b'x7/j?$+4(:<@v7!1R^9~k%g86=l\\0"<*>1#^T&{]'
C = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib', 'rb').read()[21:]
BLOCKS = C[:64]


def score(key):
    if not (1 <= len(key) <= 56):
        return -1, b''
    try:
        dec = Cipher(algorithms.Blowfish(key), modes.ECB()).decryptor()
        out = dec.update(BLOCKS) + dec.finalize()
    except Exception:
        return -1, b''
    pr = sum(1 for x in out if 32 <= x < 127 or x in (9, 10, 13))
    return pr, out


variants = {
    'raw40': S,
    'first16': S[:16],
    'first8': S[:8],
    'first32': S[:32],
    'first24': S[:24],
    'last16': S[-16:],
    'rev': S[::-1],
    'lower': S.lower(),
    'upper': S.upper(),
}
for x in range(1, 128):
    variants[f'xor{x}'] = bytes(b ^ x for b in S)
for n in range(8, 40, 8):
    variants[f'first{n}'] = S[:n]

best = (0, None, None)
for name, k in variants.items():
    pr, out = score(k)
    if pr > best[0]:
        best = (pr, name, out)
    if pr >= 56:
        print(f'★★★ {name}: {pr}/64 {out[:32]!r}')
print(f'best: {best[0]}/64 by {best[1]}')
