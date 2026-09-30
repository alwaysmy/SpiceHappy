#!/usr/bin/env python
"""Blowfish 假设终验: KEY=40B 字符串, ECB 解密 DAC882X.lib"""
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

KEY = b'x7/j?$+4(:<@v7!1R^9~k%g86=l\\0"<*>1#^T&{]'
print('key:', len(KEY), KEY)

C = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib', 'rb').read()[21:]
dec = Cipher(algorithms.Blowfish(KEY), modes.ECB()).decryptor()
out = dec.update(C[:64]) + dec.finalize()
print(repr(out))
pr = sum(1 for x in out if 32 <= x < 127 or x in (9, 10, 13))
print(f'可打印: {pr}/64')
