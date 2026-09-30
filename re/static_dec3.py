#!/usr/bin/env python
"""静态解密 v3: 四树逐行零误差转译(含中途 AND 掩码语义)。"""
import struct

CT = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib', 'rb').read()[21:]
DUMP = open(r'D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/tina_unpacked_static.exe', 'rb').read()
IDX = DUMP[0x612b3c:0x612b3c+1024]
CST = DUMP[0x61293c:0x61293c+8192]
M = 0xFFFFFFFF
PI = [0x243f6a88, 0x85a308d3, 0x13198a2e, 0x03707344,
      0xa4093822, 0x299f31d0, 0x082efa98, 0xec4e6c89]
# s[0..7] = P0..P7


def rotl(x, n):
    return ((x << n) | (x >> (32 - n))) & M


def seg1(s):
    # 0x166d1b-0x166d38 逐行
    t = (s[6] ^ s[1]) & s[2]
    t ^= s[4] & s[5]
    t ^= s[3] & s[0]
    t ^= s[6]
    return t & M


def seg2(s):
    # 0x166d9d-0x166dc9 逐行(含两次掩码)
    t = ((~s[0]) & M) & s[4]
    t ^= s[2] & s[1]
    t ^= s[6]
    t ^= s[5]
    t &= s[3]                     # 0x166db3 掩码
    u = (s[4] ^ s[2]) & s[1]      # 0x166db7-dbf
    t ^= u
    t ^= s[2] & s[0]
    return t & M


def seg3(s):
    # 0x166e42-0x166e62 逐行(含 0x166e4e 掩码)
    t = s[3] & s[1]
    t ^= s[2]
    t ^= s[5]
    t &= s[4]                     # 0x166e4e 掩码
    t ^= s[0] & s[1]
    t ^= s[3] & s[6]
    t ^= s[5]
    return t & M


def seg4(s):
    # 0x166ed9-0x166f0d 逐行(含两次掩码)
    t = ((~s[0]) & M) & s[5]
    t ^= ((~s[1]) & M) & s[2]
    t ^= s[4]
    t ^= s[1]
    t ^= s[6]
    t &= s[3]                     # 0x166ef3 掩码
    u = (s[4] & s[0]) ^ s[5] ^ s[1]
    u &= s[2]                     # 0x166f01 掩码
    t ^= u
    t ^= s[1] & s[0]
    t ^= s[6]
    return t & M


TREES = [seg1, seg2, seg3, seg4]


def transform(P, D, seg, j):
    s = list(P)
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
    return s, j


# 场景1: P=π, 直接吸收密文块(未含密钥吸收步)
P = list(PI)
j = 0
blk = struct.unpack('<32I', CT[:128])
states = []
for seg in range(4):
    P, j = transform(P, blk, seg, j)
    states.append(list(P))
outA = b''.join(struct.pack('<8I', *s) for s in states)
pr = sum(1 for x in outA if 32 <= x < 127 or x in (9, 10, 13))
print(f'v3 假设A: 可打印 {pr}/128')
best = max(range(4), key=lambda k: sum(1 for x in struct.pack('<8I', *states[k]) if 32 <= x < 127))
print(f'最佳段输出: seg{best} {struct.pack("<8I", *states[best])[:24]!r}')

# 场景2: 先吸收密钥块(40B key padded 128)再吸收密文
KEY = b'x7/j?$+4(:<@v7!1R^9~k%g86=l\\0"<*>1#^T&{]'
kblk = KEY + b'\x00' * (128 - len(KEY))
P = list(PI)
j = 0
kb = struct.unpack('<32I', kblk)
for seg in range(4):
    P, j = transform(P, kb, seg, j)
cb = struct.unpack('<32I', CT[:128])
for seg in range(4):
    P, j = transform(P, cb, seg, j)
outB = struct.pack('<8I', *P)
pr = sum(1 for x in outB if 32 <= x < 127 or x in (9, 10, 13))
print(f'v3 假设B(先密钥后密文, 末状态): 可打印 {pr}/32  {outB!r}')
