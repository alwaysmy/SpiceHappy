#!/usr/bin/env python
"""v8: pt_b = ct_b ^ ct_{b-1} ^ G(ct_b) 已实证。
识别 G: 修正HAVAL v3(3 pass, 96步) 无密钥摘要变体矩阵。
目标: 块1/块2 的精确 G 对(无IV歧义)。"""
import struct
import itertools

DUMP = open(r'D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/tina_unpacked_static.exe', 'rb').read()
IDX = DUMP[0x612b3c:0x612b3c + 1024]          # 字节表, 每步1字节
CST = DUMP[0x61293c:0x61293c + 8192]
M = 0xFFFFFFFF
PI = [0x243f6a88, 0x85a308d3, 0x13198a2e, 0x03707344,
      0xa4093822, 0x299f31d0, 0x082efa98, 0xec4e6c89]

PAIRS = [
    (bytes.fromhex('2cfe90b5a81999a6'), bytes.fromhex('272a69bbc7a0b123')),
    (bytes.fromhex('f5a4c752dcd3a156'), bytes.fromhex('bc7a318806a75984')),
]


def rotl(x, n):
    return ((x << n) | (x >> (32 - n))) & M


def F1(s):
    return (((s[6] ^ s[1]) & s[2]) ^ (s[4] & s[5]) ^ (s[3] & s[0]) ^ s[6]) & M


def F2(s):
    t = ((~s[0]) & M) & s[4]
    t ^= s[2] & s[1]
    t ^= s[6]
    t ^= s[5]
    t &= s[3]
    t ^= (s[4] ^ s[2]) & s[1]
    t ^= s[2] & s[0]
    return t & M


def F3(s):
    t = s[3] & s[1]
    t ^= s[2]
    t ^= s[5]
    t &= s[4]
    t ^= s[0] & s[1]
    t ^= s[3] & s[6]
    t ^= s[5]
    return t & M


def F4(s):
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


def F5(s):
    return F1(s)  # 占位——v5 第5棵树未转译; v3 用不到


FS = [F1, F2, F3, F4, F5]


def compress(P0, D, npass, use_idx_from=0):
    """一次128B压缩。D=32dwords。pass1顺序吃D[i]; pass2+ IDX[j]字节+CST。"""
    s = list(P0)
    j = 0
    for p in range(npass):
        for i in range(32):
            t = FS[p](s)
            t = (rotl(t, 7) + rotl(s[7], 21)) & M
            if p == 0:
                t = (t + D[i]) & M
            else:
                t = (t + D[IDX[j]]) & M
                t = (t + struct.unpack_from('<I', CST, j * 4)[0]) & M
                j += 1
            s = [t, s[0], s[1], s[2], s[3], s[4], s[5], s[6]]
    return [(P0[k] + s[k]) & M for k in range(8)], s


def make_blocks(x, seed=None):
    """yield (tag, 128B block) 各填充变体"""
    b = bytearray(128)
    b[:8] = x
    yield ('raw8+0', bytes(b))
    b2 = bytearray(b)
    b2[8] = 1
    yield ('bit1', bytes(b2))
    for ver in (3, 4, 5):
        for digb in (64, 128):
            b3 = bytearray(b2)
            struct.pack_into('<Q', b3, 120, 64)   # 8B message -> 64 bits
            b3[118] = ((digb & 3) << 6) | (ver << 3) | 1
            b3[119] = (digb >> 2) & 0xff
            yield (f'pad_ver{ver}_d{digb}', bytes(b3))
    b4 = bytearray(b)
    b4[8] = 0x80
    yield ('md80', bytes(b4))
    if seed:
        b5 = bytearray(128)
        b5[:8] = seed
        b5[8:16] = x
        yield ('seed+x+0', bytes(b5))
        b6 = bytearray(b5)
        b6[16] = 1
        for ver in (3,):
            struct.pack_into('<Q', b6, 120, 128)
            b6[118] = ((64 & 3) << 6) | (ver << 3) | 1
            b6[119] = 16
            yield ('seed+x pad', bytes(b6))


def extract(P, s_last):
    """yield (tag, 8B) 提取变体"""
    yield ('P01', struct.pack('<2I', P[0], P[1]))
    yield ('P01be', struct.pack('>2I', P[0], P[1]))
    yield ('P67', struct.pack('<2I', P[6], P[7]))
    yield ('P76', struct.pack('<2I', P[7], P[6]))
    yield ('s01', struct.pack('<2I', s_last[0], s_last[1]))
    # 16B摘要折叠(HAVAL-128 fold)后取 P0P1
    P7, P6, P5, P4 = P[7], P[6], P[5], P[4]
    t1 = (P7 & 0xff) | (P6 & 0xff000000) | (P5 & 0xff0000) | (P4 & 0xff00)
    t2 = (P7 & 0xff00) | (P6 & 0xff) | (P5 & 0xff000000) | (P4 & 0xff0000)
    t3 = (P7 & 0xff0000) | (P6 & 0xff00) | (P5 & 0xff) | (P4 & 0xff000000)
    t4 = (P7 & 0xff000000) | (P6 & 0xff0000) | (P5 & 0xff00) | (P4 & 0xff)

    def ror(v, n):
        return ((v >> n) | (v << (32 - n))) & M
    Q = list(P)
    Q[0] = (Q[0] + ror(t1, 8)) & M
    Q[1] = (Q[1] + ror(t2, 16)) & M
    Q[2] = (Q[2] + ror(t3, 24)) & M
    Q[3] = (Q[3] + t4) & M
    yield ('fold01', struct.pack('<2I', Q[0], Q[1]))
    yield ('fold01be', struct.pack('>2I', Q[0], Q[1]))
    yield ('fold23', struct.pack('<2I', Q[2], Q[3]))


def run():
    seed = bytes.fromhex('53f4d15e3cc941e6')  # ct[0:8] 种子假设
    for x, g in PAIRS:
        found = False
        for btag, blk in make_blocks(x, seed):
            D = list(struct.unpack('<32I', blk))
            for npass in (3, 4):
                P, sl = compress(PI, D, npass)
                for etag, cand in extract(P, sl):
                    if cand == g:
                        print(f'★ 命中! x={x.hex()} pad={btag} pass={npass} ext={etag}')
                        found = True
        if not found:
            print(f'x={x.hex()}: 未命中')


run()
