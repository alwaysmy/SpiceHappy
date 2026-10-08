#!/usr/bin/env python
"""v7: 模型已定 pt_b = ct_b ^ ct_{b-1} ^ G(ct_b)。
识别 G: 修正HAVAL(8B块) 摘要变体扫描。
验证对: (x_0, G(x_0)) = DAC 首块。"""
import struct
import itertools

DUMP = open(r'D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/tina_unpacked_static.exe', 'rb').read()
IDX = DUMP[0x612b3c:0x612b3c + 1024]
CST = DUMP[0x61293c:0x61293c + 8192]
M = 0xFFFFFFFF
PI = [0x243f6a88, 0x85a308d3, 0x13198a2e, 0x03707344,
      0xa4093822, 0x299f31d0, 0x082efa98, 0xec4e6c89]

X0 = bytes.fromhex('53f4d15e3cc941e6')
G0 = bytes.fromhex('79d4951f7ff179d4')
X1 = bytes.fromhex('2cfe90b5a81999a6')
G1 = bytes.fromhex('272a69bbc7a0b123')


def rotl(x, n):
    return ((x << n) | (x >> (32 - n))) & M


def seg1(s):
    t = (s[6] ^ s[1]) & s[2]
    t ^= s[4] & s[5]
    t ^= s[3] & s[0]
    t ^= s[6]
    return t & M


def seg2(s):
    t = ((~s[0]) & M) & s[4]
    t ^= s[2] & s[1]
    t ^= s[6]
    t ^= s[5]
    t &= s[3]
    t ^= (s[4] ^ s[2]) & s[1]
    t ^= s[2] & s[0]
    return t & M


def seg3(s):
    t = s[3] & s[1]
    t ^= s[2]
    t ^= s[5]
    t &= s[4]
    t ^= s[0] & s[1]
    t ^= s[3] & s[6]
    t ^= s[5]
    return t & M


def seg4(s):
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


TREES = [seg1, seg2, seg3, seg4]


def transform(P, D, j, nseg=4):
    s = list(P)
    seg_states = []
    for seg in range(nseg):
        for i in range(32):
            t = TREES[seg](s)
            t = (rotl(t, 7) + rotl(s[7], 21)) & M
            if seg == 0:
                t = (t + D[i]) & M
            else:
                t = (t + D[IDX[j] & 31]) & M
                t = (t + struct.unpack_from('<I', CST, (j & 2047) * 4)[0]) & M
                j += 1
            s = [t, s[0], s[1], s[2], s[3], s[4], s[5], s[6]]
        seg_states.append(list(s))
    Pnew = [(P[k] + s[k]) & M for k in range(8)]
    return Pnew, seg_states, j


def make_block(x, pad_mode, version=4):
    """构造 128B 压缩块。pad_mode: 0=裸x+零 1=HAVAL式填充 2=x+0x80式"""
    buf = bytearray(128)
    buf[:8] = x
    if pad_mode == 1:
        buf[8] = 1
        # 尾部: bitlen=64 @120..127 LE; trailer@118: ((digbits&3)<<6)|(ver<<3)|1, @119: (digbits>>2)&0xff
        struct.pack_into('<Q', buf, 120, 64)
        for digbits in (64, 128):
            buf[118] = ((digbits & 3) << 6) | (version << 3) | 1
            buf[119] = (digbits >> 2) & 0xff
            yield bytes(buf)
        return
    elif pad_mode == 2:
        buf[8] = 0x80
    yield bytes(buf)


def digest_candidates(P, segs):
    """从压缩后状态提取 8B 候选"""
    out = {}
    out['P0P1'] = struct.pack('<2I', P[0], P[1])
    out['P6P7'] = struct.pack('<2I', P[6], P[7])
    out['P7P6'] = struct.pack('<2I', P[7], P[6])
    # 对角线(仿 0x5671fe: P7.b0|P4.b1|P5.b2|P6.b3)
    d1 = (P[7] & 0xff) | (P[4] & 0xff00) | (P[5] & 0xff0000) | (P[6] & 0xff000000)
    d2 = (P[3] & 0xff) | (P[0] & 0xff00) | (P[1] & 0xff0000) | (P[2] & 0xff000000)
    out['diag'] = struct.pack('<2I', d1, d2)
    out['diag_r'] = struct.pack('>2I', d1, d2)
    # 末段态
    s = segs[-1]
    out['s0s1'] = struct.pack('<2I', s[0], s[1])
    out['s7s0'] = struct.pack('<2I', s[7], s[0])
    out['P0P1_be'] = struct.pack('>2I', P[0], P[1])
    return out


def test(x, g, j0=0):
    hits = []
    for pad_mode in (0, 2, 1):
        gen = make_block(x, pad_mode)
        for bi, blk in enumerate(gen):
            for nseg in (4,):
                D = struct.unpack('<32I', blk)
                P, segs, j = transform(PI, list(D), j0, nseg)
                for name, cand in digest_candidates(P, segs).items():
                    if cand == g:
                        hits.append((pad_mode, bi, nseg, name))
    return hits


print('X0 命中:', test(X0, G0))
print('X1 命中:', test(X1, G1))
# 无命中时打印最接近的(供诊断): 打印 X0 的各候选
for pad_mode in (0, 2, 1):
    for bi, blk in enumerate(make_block(X0, pad_mode)):
        D = struct.unpack('<32I', blk)
        P, segs, j = transform(PI, list(D), 0, 4)
        cands = digest_candidates(P, segs)
        print(f'pad{pad_mode}.{bi}: ' + ' '.join(f'{k}={v.hex()}' for k, v in cands.items()))
