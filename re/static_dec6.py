#!/usr/bin/env python
"""v6: 自同步流模型(正确架构)
每块: buffer=上轮keystream → P吸收buffer → 生成新keystream → data^=keystream
密文从不进 P! 初始 buffer = 零(或密钥填充)。
keystream 生成假设: P 态 32B 重复填缓冲 / P 态连缀变体。"""
import struct

CT = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib', 'rb').read()[21:]
DUMP = open(r'D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/tina_unpacked_static.exe', 'rb').read()
IDX = DUMP[0x612b3c:0x612b3c+1024]
CST = DUMP[0x61293c:0x61293c+8192]
M = 0xFFFFFFFF
PI = [0x243f6a88, 0x85a308d3, 0x13198a2e, 0x03707344,
      0xa4093822, 0x299f31d0, 0x082efa98, 0xec4e6c89]
KEY = b'x7/j?$+4(:<@v7!1R^9~k%g86=l\\0"<*>1#^T&{]'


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


def transform(P, D, j):
    """一次调用 = 4段×32轮, 末尾加法回写。返回 (新P, 各段态, j)"""
    s = list(P)
    seg_states = []
    for seg in range(4):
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


def decrypt(ct, key_absorb, ks_mode):
    """ks_mode: 0=末段态重复 / 1=四段连缀 / 2=P_new 重复"""
    P = list(PI)
    j = 0
    if key_absorb:
        kb = struct.unpack('<32I', (KEY + b'\x00' * 88))
        P, _, j = transform(P, kb, j)
    buf = b'\x00' * 128  # 初始缓冲 = 零
    out = b''
    for b in range(len(ct) // 128):
        blk = struct.unpack('<32I', ct[b*128:(b+1)*128])
        # 1. P 吸收 buffer(上一轮 keystream)
        P, segs, j = transform(P, struct.unpack('<32I', buf), j)
        # 2. 生成新 keystream
        if ks_mode == 0:
            buf = struct.pack('<8I', *segs[-1]) * 4
        elif ks_mode == 1:
            buf = b''.join(struct.pack('<8I', *s) for s in segs)
        else:
            buf = struct.pack('<8I', *P) * 4
        # 3. XOR
        out += bytes(x ^ y for x, y in zip(ct[b*128:(b+1)*128], buf))
    return out


crib = b'*' * 77 + b'\x0d\x0d\x0a' + b'* (C) Copyright '
for ka in (0, 1):
    for km in range(3):
        out = decrypt(CT[:256], ka, km)
        pr = sum(1 for x in out if 32 <= x < 127 or x in (9, 10, 13))
        match = out[:96] == crib or sum(1 for a, b in zip(out[:96], crib) if a == b)
        print(f'key_absorb={ka} ks_mode={km}: {pr}/256 可打印, crib匹配={match}/96  {out[:24]!r}')
