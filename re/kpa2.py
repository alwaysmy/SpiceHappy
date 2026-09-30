#!/usr/bin/env python
"""KPA v2 (正确低8位XOR + 16字节验证)"""
import struct

C = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib', 'rb').read()
D = C[21:]
M = 0xFFFFFFFF
K = 0x08088405
KINV = pow(K, -1, 1 << 32)


def step(st, b):
    low8 = ((st & 0xFF) ^ b) & 0xFF
    return ((((st & 0xFFFFFF00) | low8) * K + 1) & M)


def dec_from(s0, data):
    out = bytearray()
    st = s0
    for b in data:
        st = step(st, b)
        out.append((st >> 24) & 0xFF)
    return bytes(out)


def ok(bs):
    return all(32 <= x < 127 or x in (9, 10, 13) for x in bs)


two = [b'* ', b'**', b'(C', b'*.', b'.s', b'.S', b'*-', b'*\t', b'*\n', b'/*', b'# ', b'\r\n', b' *', b'*D', b'*T', b'*P']
found = []
for p in two:
    hi = struct.unpack('>H', p)[0]
    base = hi << 16
    for low in range(1 << 16):
        s1 = base | low
        st = s1
        good = True
        for i in range(1, 12):
            st = step(st, D[i])
            o = st >> 24
            if not (32 <= o < 127 or o in (9, 10, 13)):
                good = False
                break
        if not good:
            continue
        # 反推 s0: s1 = step(s0, D[0]) → s0 = inv(s1) with low8 trick
        pre = ((s1 - 1) & M) * KINV & M   # pre = (s0&0xFFFFFF00)|(low8(s0)^D[0])
        low8 = ((pre & 0xFF) ^ D[0]) & 0xFF
        s0 = ((pre & 0xFFFFFF00) | low8) & M
        if step(s0, D[0]) != s1:
            continue
        full = dec_from(s0, D[:48])
        if ok(full[:16]):
            print(f'★ {p!r} s0={s0:#010x}: {full[:40]!r}')
            found.append(s0)
            if len(found) >= 3:
                break
    if len(found) >= 3:
        break
print('FOUND:', [hex(x) for x in found] if found else 'none')
