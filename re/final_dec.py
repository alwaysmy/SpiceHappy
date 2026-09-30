#!/usr/bin/env python
"""终局解密: LCG 字节流 state=((state^b)*0x08088405+1), out=state>>24
初始 state 未知 → 对首块可打印性暴力 2^32 太大; 先按结构猜:
state 可能 = 文件时间戳 hash / 40B 密钥串 hash / 简单常数。
先测: 全 2^24 高位空间(state>>8 固定低 8 位任意) 不可行——改试候选 state。
"""
import struct

C = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib', 'rb').read()
M = 0xFFFFFFFF


def dec_stream(state, data):
    out = bytearray()
    for b in data:
        state = ((((state ^ b) & M) * 0x0808845 & M)) if False else ((((state ^ b) & M) * 0x08088405 + 1) & M)
        out.append((state >> 24) & 0xFF)
    return bytes(out), state


def printable(bs):
    return sum(1 for x in bs if 32 <= x < 127 or x in (9, 10, 13)) / max(1, len(bs))


# 候选 state: 0 / 1 / 时间戳形态 / 40B 串 hash(简单)
KEY = b'x7/j?$+4(:<@v7!1R^9~k%g86=l\\0"<*>1#^T&{]'
def h32(s):
    h = 0
    for b in s:
        h = ((h ^ b) * 0x08088405 + 1) & M
    return h

cands = {'zero': 0, 'one': 1, 'keyhash': h32(KEY), 'keyhash8': h32(KEY[:8]),
         'time-ish': 0x5F000000, 'filehash': h32(C[:21])}
best = (0, None)
for name, st in cands.items():
    out, _ = dec_stream(st, C[21:53])
    p = printable(out)
    print(f'{name}: state={st:#x} 可打印 {p:.0%} {out[:24]!r}')
    if p > best[0]:
        best = (p, name)
print('best:', best)
