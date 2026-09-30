#!/usr/bin/env python
"""v5 变体组合搜索: 框架已定, 枚举剩余细节变体, 8 块验证窗对拍。
维度(从反汇编残留歧义):
  A. 加法回写时机: 每段末 / 每调用末(4段后)
  B. keystream 发射: 各段态连缀 / 仅末段态 / P演化前态
  C. 段1 数据索引: D[轮号i] / D[IDX[j]](同其它段)
  D. 密钥块形态: 40B+零填充 / 重复填充
  E. XOR 对象: ct^ks / ct^P_new
组合空间 ~2*3*2*2*2=48, 每个跑 2 块 × 可打印评分, 取最优再全验证。"""
import struct
import itertools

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


def transform(P0, D, j, wb_each_seg, seg1_idx, jstart_shared):
    """返回 (P_new, ks_by_seg[list of 8字], j)"""
    P = list(P0)
    base = list(P0)
    ks = []
    j = jstart_shared
    for seg in range(4):
        s = list(P)
        for i in range(32):
            t = TREES[seg](s)
            t = (rotl(t, 7) + rotl(s[7], 21)) & M
            if seg == 0:
                if seg1_idx == 0:
                    t = (t + D[i]) & M
                else:
                    t = (t + D[IDX[j] & 31]) & M
                    t = (t + struct.unpack_from('<I', CST, (j & 2047) * 4)[0]) & M
                    j += 1
            else:
                t = (t + D[IDX[j] & 31]) & M
                t = (t + struct.unpack_from('<I', CST, (j & 2047) * 4)[0]) & M
                j += 1
            s = [t, s[0], s[1], s[2], s[3], s[4], s[5], s[6]]
        ks.append(list(s))
        if wb_each_seg:
            P = [(P[k] + s[k]) & M for k in range(8)]
        else:
            P = s
    # 回写(每调用末, 若非每段)
    if wb_each_seg:
        Pnew = P
    else:
        Pnew = [(base[k] + P[k]) & M for k in range(8)] if False else [(P0[k] + P[k]) & M for k in range(8)]
    return Pnew, ks, j


def ks_bytes(ks_list, mode):
    if mode == 0:   # 各段态连缀
        return b''.join(struct.pack('<8I', *s) for s in ks_list)
    if mode == 1:   # 仅末段
        return struct.pack('<8I', *ks_list[-1]) * 4
    # mode 2: 段间差分
    out = struct.pack('<8I', *ks_list[0])
    for a, b in zip(ks_list, ks_list[1:]):
        out += struct.pack('<8I', *[(b[k]) for k in range(8)])
    return out


def key_block(form):
    if form == 0:
        raw = KEY + b'\x00' * (128 - len(KEY))
    else:
        raw = (KEY * 4)[:128]
    return struct.unpack('<32I', raw)


def score(out):
    return sum(1 for x in out if 32 <= x < 127 or x in (9, 10, 13)) / max(1, len(out))


best = (0, None)
for A, B, C, D in itertools.product((0, 1), (0, 1, 2), (0, 1), (0, 1)):
    P = list(PI)
    j = 0
    P, _, j = transform(P, key_block(D), j, A == 1, C, j)
    out = b''
    for b in range(2):
        blk = struct.unpack('<32I', CT[b*128:(b+1)*128])
        P, ks, j = transform(P, blk, j, A == 1, C, j)
        ksb = ks_bytes(ks, B)
        out += bytes(x ^ y for x, y in zip(CT[b*128:(b+1)*128], ksb))
    sc = score(out)
    if sc > best[0]:
        best = (sc, (A, B, C, D, out[:24]))
    if sc > 0.9:
        print(f'★ A={A} B={B} C={C} D={D}: {sc:.0%} {out[:32]!r}')
print(f'best: {best[0]:.0%} @ A,B,C,D={best[1][:4] if best[1] else None}')
if best[1]:
    print(repr(best[1][4]))
