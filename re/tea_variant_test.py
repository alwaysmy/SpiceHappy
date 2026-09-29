#!/usr/bin/env python
"""精确变体 TEA 解密测试（按 0x16cfb4 反汇编逐条重建）+ 密钥/轮数/偏移穷举。"""
import struct

raw = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib', 'rb').read()
C = raw[0x15:]
DUMP = open(r'D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/tina_mem_dump.bin', 'rb').read()
KEYBLOB = DUMP[0x16cf3a:0x16cf5a]
DELTA = 0x9E3779B9
M = 0xFFFFFFFF


def tea_dec_block(v0, v1, k, rounds):
    s = (DELTA * rounds) & M
    for _ in range(rounds):
        # v1 -= ((((v0<<4)+k2) ^ v0) + s) ^ ((v0>>5)+k3)
        v1 = (v1 - (((((v0 << 4) & M) + k[2] & M) ^ v0) + s & M) ^ ((v0 >> 5) + k[3])) & M
        # v0 -= ((((v1<<4)+k0) ^ v1) + s) ^ ((v1>>5)+k1)
        v0 = (v0 - (((((v1 << 4) & M) + k[0] & M) ^ v1) + s & M) ^ ((v1 >> 5) + k[1])) & M
        s = (s - DELTA) & M
    return v0, v1


def score(b):
    return sum(1 for x in b if 32 <= x < 127 or x in (9, 10, 13)) / len(b)


keys = {
    'blob[0:16]': KEYBLOB[:16],
    'blob[16:32]': KEYBLOB[16:32],
    'blob[8:24]': KEYBLOB[8:24],
}
best = (0, None)
for kname, k16 in keys.items():
    k = struct.unpack('<4I', k16)
    for rounds in (16, 32, 64):
        for off in (0, 2, 4, 8):
            out = b''
            for o in range(off, off + 64, 8):
                v0, v1 = struct.unpack('<2I', C[o:o + 8])
                v0, v1 = tea_dec_block(v0, v1, k, rounds)
                out += struct.pack('<2I', v0, v1)
            sc = score(out)
            if sc > best[0]:
                best = (sc, (kname, rounds, off, out[:40]))
            if sc > 0.75:
                print(f'★★★ {kname} rounds={rounds} off={off}: score={sc:.2f} {out[:48]!r}')
print(f'\n最佳: score={best[0]:.2f} {best[1]}')
