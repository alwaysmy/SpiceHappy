#!/usr/bin/env python
"""静态解密 v2: 精确槽位映射 + 四树逐行转译。
槽位映射(sched_full.txt 入口 0x166cbc-0x166d11 精读):
  edx=P0 ebx=P1 [esp8]=P2 [esp c]=P3 [esp10]=P4 eax=P5 [esp14]=P6 [esp18]=P7
"""
import struct

CT = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib', 'rb').read()[21:]
DUMP = open(r'D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/tina_unpacked_static.exe', 'rb').read()
IDX = DUMP[0x612b3c:0x612b3c+1024]
CST = DUMP[0x61293c:0x61293c+8192]
M = 0xFFFFFFFF
PI = [0x243f6a88, 0x85a308d3, 0x13198a2e, 0x03707344,
      0xa4093822, 0x299f31d0, 0x082efa98, 0xec4e6c89]


def rotl(x, n):
    return ((x << n) | (x >> (32 - n))) & M


def seg1(s):
    # 0x166d1b-0x166d38 精读
    t = (s[6] ^ s[1]) & s[2]
    t ^= s[4] & s[5]
    t ^= s[3] & s[0]
    t ^= s[6]
    return t & M


def seg2(s):
    # 0x166d9d-0x166dc9: ecx=(~P0&P5)^(P3&P1)^P6^(P2&P4); ^((P5^P3)&P1); ^(P3&P0)^P2
    t = ((~s[0]) & M) & s[5]
    t ^= s[3] & s[1]
    t ^= s[6]
    t ^= s[2] & s[4]
    t ^= (s[5] ^ s[3]) & s[1]
    t ^= s[3] & s[0]
    t ^= s[2]
    return t & M


def seg3(s):
    # 0x166e42-0x166e62: ecx=(P3&P1)^P2^(P4&P5); ^((P0&P1)... 精读行:
    # ecx=[esp+c](P3); and ebx(P1); xor [esp+8](P2); xor eax(P5); and [esp+10](P4)
    # esi=edx(P0); and ebx(P1); xor ecx;  esi=[esp+c](P3); and [esp+14](P6); xor ecx; xor eax(P5)
    t = s[3] & s[1]
    t ^= s[2]
    t ^= s[5] & s[4]
    t ^= s[0] & s[1]
    t ^= s[3] & s[6]
    t ^= s[5]
    return t & M


def seg4(s):
    # 0x166f86-0x166fb2: ecx=(P3&P5&P6)^(~P0)^(P3&P5... 精读:
    # ecx=[esp+c](P3); and [esp+10](P4); and [esp+14](P6); xor ~eax(P5)...
    # esi=~eax(P5); and [esp+8](P2); xor ecx; xor [esp+10](P4); xor ebx(P1); and [esp+c](P3)
    # esi=[esp+10](P4); and edx(P0); xor eax(P5)?? ... 行 167-186 完整:
    t = s[3] & s[4] & s[6]
    t ^= (~s[5]) & M & s[2]
    t ^= s[4]
    t ^= s[1] & s[3]
    t ^= s[4] & s[0]
    t ^= s[5] ^ s[1]
    t ^= s[0] & s[2]
    t ^= s[1] & s[6]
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
            t = (t + struct.unpack_from('<I', CST, (j & 511) * 4)[0]) & M
            j += 1
        # 移位(0x166d60-0x166d88): [esp18]<=[esp14]; [esp14]<=[esp10]... 
        # 精读: [esp+0x18]=P6 旧值; [esp+0x14]=eax(P5旧); eax=[esp+0x10](P4);
        # [esp+0x10]=[esp+0xc](P3); [esp+0xc]=[esp+8](P2); [esp+8]=ebx(P1); ebx=edx(P0); edx=t
        s = [t, s[0], s[1], s[2], s[3], s[4], s[5], s[6]]
    return s, j


P = list(PI)
j = 0
blk = struct.unpack('<32I', CT[:128])
outs = []
for seg in range(4):
    P, j = transform(P, blk, seg, j)
    outs.append(struct.pack('<8I', *P))
outA = b''.join(outs)
pr = sum(1 for x in outA if 32 <= x < 127 or x in (9, 10, 13))
print(f'假设A(各段后P连缀): 可打印 {pr}/{len(outA)}')
print(outA[:40].hex(' '))
# 假设B: 状态与下一块密文 XOR
if len(CT) >= 256:
    print('假设B 首块(P终态^密文[128:160]):', bytes(a ^ b for a, b in zip(outA[-32:], CT[128:160]))[:24])
