#!/usr/bin/env python
"""v9: 精确转录 v3(0x1666d0) 与 v5(0x166c9c) 调度器, 全变体矩阵对拍 G。"""
import struct

DUMP = open(r'D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/tina_unpacked_static.exe', 'rb').read()
IDX = DUMP[0x612b3c:0x612b3c + 1024]
CST = DUMP[0x61293c:0x61293c + 8192]
M = 0xFFFFFFFF
PI = [0x243f6a88, 0x85a308d3, 0x13198a2e, 0x03707344,
      0xa4093822, 0x299f31d0, 0x082efa98, 0xec4e6c89]

PAIRS = [
    (bytes.fromhex('2cfe90b5a81999a6'), bytes.fromhex('272a69bbc7a0b123')),
    (bytes.fromhex('f5a4c752dcd3a156'), bytes.fromhex('bc7a318806a75984')),
    (bytes.fromhex('44809943870cda93'), bytes.fromhex('6ea0cd13d43ae8a1')),  # TPS 块0(IV=0假设)
]


def rotl(x, n):
    return ((x << n) | (x >> (32 - n))) & M


# ---- v3 树 (0x1666d0 精确转录; 槽位 s0..s7 = P0..P7) ----
def v3_f1(s):
    return (((s[3] ^ s[4]) & s[2]) ^ (s[6] & s[0]) ^ (s[5] & s[1]) ^ s[4]) & M


def v3_f2(s):
    t = ((~s[0]) & M) & s[3]
    t ^= s[1] & s[2]
    t ^= s[4]
    t ^= s[6]
    t &= s[5]
    t ^= (s[3] ^ s[2]) & s[1]
    t ^= s[2] & s[0]
    t ^= s[6]
    return t & M


def v3_f3(s):
    t = s[5] & s[4]
    t ^= s[6]
    t ^= s[0]
    t &= s[3]
    t ^= s[5] & s[2]
    t ^= s[1] & s[4]
    t ^= s[0]
    return t & M


# ---- v5 树 (0x166c9c 精确转录, 槽位映射: edx=P0,ebx=P1,[esp8]=P2,[espC]=P3,
#      [esp10]=P4,eax=P5,[esp14]=P6,[esp18]=P7 → 统一重命名后) ----
def v5_f1(s):  # ecx=(P6^P1)&P2 ^ P4&P5 ^ P3&P0 ^ P6
    return (((s[6] ^ s[1]) & s[2]) ^ (s[4] & s[5]) ^ (s[3] & s[0]) ^ s[6]) & M


def v5_f2(s):
    t = ((~s[0]) & M) & s[4]
    t ^= s[2] & s[1]
    t ^= s[6]
    t ^= s[5]
    t &= s[3]
    t ^= (s[4] ^ s[2]) & s[1]
    t ^= s[2] & s[0]
    return t & M


def v5_f3(s):
    t = s[3] & s[1]
    t ^= s[2]
    t ^= s[5]
    t &= s[4]
    t ^= s[0] & s[1]
    t ^= s[3] & s[6]
    t ^= s[5]
    return t & M


def v5_f4(s):
    t = ((~s[0]) & M) & s[5]
    t ^= ((~s[1]) & M) & s[2]
    t ^= s[4]
    t ^= s[1]
    t ^= s[6]
    t &= s[3]
    u = (s[4] & s[0]) ^ s[5] ^ s[1]
    u &= s[2]
    t ^= u
    t ^= s[1] & s[0]
    t ^= s[6]
    return t & M


def compress(P0, D, trees):
    s = list(P0)
    j = 0
    for p, F in enumerate(trees):
        for i in range(32):
            t = F(s)
            t = (rotl(t, 7) + rotl(s[7], 21)) & M
            if p == 0:
                t = (t + D[i]) & M
            else:
                t = (t + D[IDX[j]]) & M
                t = (t + struct.unpack_from('<I', CST, j * 4)[0]) & M
                j += 1
            s = [t, s[0], s[1], s[2], s[3], s[4], s[5], s[6]]
    return [(P0[k] + s[k]) & M for k in range(8)]


VERSIONS = {
    'v3': [v3_f1, v3_f2, v3_f3],
    'v5': [v5_f1, v5_f2, v5_f3, v5_f4],
}


def make_blocks(x):
    b = bytearray(128)
    b[:8] = x
    yield ('raw8', bytes(b))
    b2 = bytearray(b)
    b2[8] = 1
    yield ('bit1', bytes(b2))
    for ver in (3, 4, 5):
        b3 = bytearray(b2)
        struct.pack_into('<Q', b3, 120, 64)
        b3[118] = (3 << 3) | 1          # digbits&3=0
        b3[119] = (128 >> 2) & 0xff     # digbits=128 → 32? (128>>2=32)
        yield (f'pad_v{ver}_d128', bytes(b3))
        b4 = bytearray(b3)
        b4[119] = (64 >> 2) & 0xff      # digbits=64 → 16
        yield (f'pad_v{ver}_d64', bytes(b4))
    b5 = bytearray(b)
    b5[8] = 0x80
    yield ('md80', bytes(b5))


def ror(v, n):
    return ((v >> n) | (v << (32 - n))) & M


def extract(P):
    yield ('P01', struct.pack('<2I', P[0], P[1]))
    yield ('P01be', struct.pack('>2I', P[0], P[1]))
    yield ('P67', struct.pack('<2I', P[6], P[7]))
    yield ('P76', struct.pack('<2I', P[7], P[6]))
    yield ('P45', struct.pack('<2I', P[4], P[5]))
    yield ('P23', struct.pack('<2I', P[2], P[3]))
    P7, P6, P5, P4 = P[7], P[6], P[5], P[4]
    t1 = (P7 & 0xff) | (P6 & 0xff000000) | (P5 & 0xff0000) | (P4 & 0xff00)
    t2 = (P7 & 0xff00) | (P6 & 0xff) | (P5 & 0xff000000) | (P4 & 0xff0000)
    t3 = (P7 & 0xff0000) | (P6 & 0xff00) | (P5 & 0xff) | (P4 & 0xff000000)
    t4 = (P7 & 0xff000000) | (P6 & 0xff0000) | (P5 & 0xff00) | (P4 & 0xff)
    Q = list(P)
    Q[0] = (Q[0] + ror(t1, 8)) & M
    Q[1] = (Q[1] + ror(t2, 16)) & M
    Q[2] = (Q[2] + ror(t3, 24)) & M
    Q[3] = (Q[3] + t4) & M
    yield ('fold01', struct.pack('<2I', Q[0], Q[1]))
    yield ('fold01be', struct.pack('>2I', Q[0], Q[1]))
    yield ('fold23', struct.pack('<2I', Q[2], Q[3]))
    yield ('diag1', struct.pack('<I', t1) + struct.pack('<I', t2))
    yield ('diag1r', struct.pack('<I', ror(t1, 8)) + struct.pack('<I', ror(t2, 16)))


def run():
    for x, g in PAIRS:
        hits = []
        for btag, blk in make_blocks(x):
            D = list(struct.unpack('<32I', blk))
            for vname, trees in VERSIONS.items():
                P = compress(PI, D, trees)
                for etag, cand in extract(P):
                    if cand == g:
                        hits.append((btag, vname, etag))
        print(f'x={x.hex()}: {hits if hits else "未命中"}')


run()
