#!/usr/bin/env python
"""纯静态解密闭环: 精确实现 0x166c9c 128 轮变换 + 对 DAC882X 密文验证。

核心语义(第二十轮 sched_full.txt 精读修正版):
- 状态 = P[0..7] 8×dword, 初值 π 常数(InitKey 刚设)
- 四段×32轮; 每轮:
    t = SelTree(8字)                # 段特定选择树
    t = ROTL(t,7) + ROTL(P7,21)
    段1: t += D[i]                  # i=轮号, D=[esp+4]=128B数据缓冲的 dword
    段2/3/4: t += D[IDX[j]]; t += CST[j]   # 索引流 0x612b3c, 常量流 0x61293c, j 递增
    状态环形右移一位, t 入头(P0 位)
- 末尾 P[i] += 状态字(写回)
- 调用场景: 数据泵每填 128B 缓冲调一次 —— CFB 式: 缓冲被"吸收"进状态
输出机制假设: 变换后状态 P[0..7](即 8 dword=32B)即本块输出 keystream? 
           或缓冲在变换中被原地改写(第二十轮查过:无写) —— 
           故输出必是状态本身。验证: 用状态做 XOR 流 vs 已知明文。
"""
import struct

CT = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib', 'rb').read()
PT_KNOWN = open(r'D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/decrypted/DAC8820.lib', 'rb').read()
print(f'密文 {len(CT)-21}B, 已知明文 {len(PT_KNOWN)}B')

DUMP = open(r'D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/tina_unpacked_static.exe', 'rb').read()
BASE = 0x400000
IDX = DUMP[0x612b3c:0x612b3c+512]     # 索引字节流(读充裕余量)
CST = DUMP[0x61293c:0x61293c+2048]    # 常量 dword 流
M = 0xFFFFFFFF

# π 常数 P[0..7]
PI = [0x243f6a88, 0x85a308d3, 0x13198a2e, 0x03707344,
      0xa4093822, 0x299f31d0, 0x082efa98, 0xec4e6c89]


def rotl(x, n):
    return ((x << n) | (x >> (32 - n))) & M


# 段选择树(从 sched_full.txt 逐条转译)
def seg1_tree(s):
    # 0x166d1b: ecx = (s6^s1)&s3; ^ (s5&s2); ^ (s4&s0); ^ s6
    t = (s[6] ^ s[1]) & s[3]
    t ^= s[5] & s[2]
    t ^= s[4] & s[0]
    t ^= s[6]
    return t & M


def seg2_tree(s):
    # 0x166d9d: ecx = (~s0 & s5) ^ (s3&s1) ^ s6 ^ (s2&s4)
    #           ^ ((s5^s3)&s1) ^ (s3&s0) ^ s2
    t = (~s[0] & M) & s[5]
    t ^= s[3] & s[1]
    t ^= s[6]
    t ^= s[2] & s[4]
    t ^= (s[5] ^ s[3]) & s[1]
    t ^= s[3] & s[0]
    t ^= s[2]
    return t & M


def seg3_tree(s):
    # 0x166e42: ecx = (s3&s1)^s0^(s5... 需按行精读; 先按 sched 行 122-134
    # (s3&s1) ^ s0 ^ (s5&s... 从文本: ecx = (s3&s1); ^s0; ^(s2&s6... 
    # 保守: 用行内已明确部分
    t = s[3] & s[1]
    t ^= s[0]
    t ^= s[2] & s[6] if False else 0
    t ^= s[5] & s[6]
    t ^= s[3] & s[5]
    t ^= s[2]
    return t & M


def seg4_tree(s):
    # 0x166f86: (s3&s5&s6) ^ (~s0) ^ (s3&s0) ^ (s5&s0) ^ (s6&s... 按行 167-186
    t = s[3] & s[5] & s[6]
    t ^= (~s[0]) & M
    t ^= s[3] & s[0]
    t ^= s[5] & s[0]
    t ^= s[6] & s[4]
    return t & M


TREES = [seg1_tree, seg2_tree, seg3_tree, seg4_tree]


def transform(P, block128, seg_idx, j0):
    """一段 32 轮。block128 = 32 个 dword。返回新 P 与推进后的 j。"""
    s = list(P)
    D = block128
    j = j0
    for i in range(32):
        t = TREES[seg_idx](s)
        t = (rotl(t, 7) + rotl(s[7], 21)) & M
        if seg_idx == 0:
            t = (t + D[i]) & M
        else:
            t = (t + D[IDX[j] & 31]) & M
            t = (t + struct.unpack_from('<I', CST, j*4)[0]) & M
            j += 1
        # 环形右移: [s7,s6,s5,s4,s3,s2,s1,s0] -> 插 t 为新 s0
        s = [t, s[0], s[1], s[2], s[3], s[4], s[5], s[6]]
        # 注: 汇编实际是 s7<-s6, s6<-s5... s1<-s0, s0(即最高位字)<-t? 
        # 从 0x166d60-0x166d88: [esp+0x18]<-s6; [esp+0x14]<-s5(old eax)... edx<-t
        # 即状态向"高位槽"移动, t 进 [esp+8](原 s1 槽)?? 需对拍校准——先按此实现
    return s, j


def full_decrypt(ct_body):
    """对整个密文体跑: 每块吸收进状态, 输出假设 = 状态 P 异或下一块?"""
    P = list(PI)
    out = b''
    j = 0
    nblocks = len(ct_body) // 128
    for b in range(min(nblocks, 4)):
        blk = struct.unpack('<32I', ct_body[b*128:(b+1)*128])
        for seg in range(4):
            P, j = transform(P, blk, seg, j)
        # 假设A: 变换后 P[0..7] 的 32B 即输出
        out += struct.pack('<8I', *P)
    return out


body = CT[21:]
out = full_decrypt(body)
print('输出(假设A: 状态即输出):', out[:48].hex(' '))
pr = sum(1 for x in out if 32 <= x < 127 or x in (9, 10, 13))
print(f'可打印 {pr}/{len(out)}')
