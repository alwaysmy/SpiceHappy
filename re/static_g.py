#!/usr/bin/env python
"""static_g.py —— G 模型核心库(第三十二轮定稿)
【已实证的最终模型】(flip×6 + oracle 自证, 见 BATTLELOG 三十二轮):
    pt_b = ct_b ^ ct_{b-1} ^ G(ct_b)     IV=0, 8B 块
    G: 64bit→64bit, 块内雪崩, 位置无关, 跨文件通用, 确定性
【oracle 实测点】(oracle_tail.py 可造新点, ~90s/个):
    G(0000000000000000) = 7455d14e72cf5821
    G(ffffffffffffffff) = 3979fa134745dbe6
    G(0102030405060708) = 37848bb38b650bb4
    G(2cfe90b5a81999a6) = 272a69bbc7a0b123   (DAC 块1, 地面真值)
    G(f5a4c752dcd3a156) = bc7a318806a75984   (DAC 块2)
未解: G 的构造(见 BATTLELOG 剩余路线)。
本模块提供: 精确转录的 v3/v4/v5 Haval 调度器(树+IDX/CST), compress(),
以及 ground-truth 对提取工具。"""
import struct

DUMP = open(r'D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/tina_unpacked_static.exe', 'rb').read()
IDX = DUMP[0x612b3c:0x612b3c + 1024]        # 字节表: pass2+ 每步取 D[IDX[j]]
CST = DUMP[0x61293c:0x61293c + 8192]        # = Blowfish P[8..17]+S盒 复用为常量流
M = 0xFFFFFFFF
PI = [0x243f6a88, 0x85a308d3, 0x13198a2e, 0x03707344,
      0xa4093822, 0x299f31d0, 0x082efa98, 0xec4e6c89]
BLOB = list(struct.unpack('<8I', DUMP[0x15b326:0x15b326 + 32]))  # 静态keystream暂存区(确定性)

ORACLE = {
    bytes.fromhex('0000000000000000'): bytes.fromhex('7455d14e72cf5821'),
    bytes.fromhex('ffffffffffffffff'): bytes.fromhex('3979fa134745dbe6'),
    bytes.fromhex('0102030405060708'): bytes.fromhex('37848bb38b650bb4'),
    bytes.fromhex('2cfe90b5a81999a6'): bytes.fromhex('272a69bbc7a0b123'),
    bytes.fromhex('f5a4c752dcd3a156'): bytes.fromhex('bc7a318806a75984'),
}


def rotl(x, n):
    return ((x << n) | (x >> (32 - n))) & M


def N(x):
    return (~x) & M


# ===== v3 调度器 0x1666d0 精确树 =====
def v3f1(s):  # (s3^s4)&s2 ^ s6&s0 ^ s5&s1 ^ s4
    return (((s[3] ^ s[4]) & s[2]) ^ (s[6] & s[0]) ^ (s[5] & s[1]) ^ s[4]) & M


def v3f2(s):
    t = N(s[0]) & s[3]
    t ^= s[1] & s[2]
    t ^= s[4]
    t ^= s[6]
    t &= s[5]
    t ^= (s[3] ^ s[2]) & s[1]
    t ^= s[2] & s[0]
    t ^= s[6]
    return t & M


def v3f3(s):
    t = s[5] & s[4]
    t ^= s[6]
    t ^= s[0]
    t &= s[3]
    t ^= s[5] & s[2]
    t ^= s[1] & s[4]
    t ^= s[0]
    return t & M


# ===== v4 调度器 0x166960 精确树 =====
def v4f1(s):  # (s0^s1)&s3 ^ s6&s5 ^ s4&s2 ^ s0
    return (((s[0] ^ s[1]) & s[3]) ^ (s[6] & s[5]) ^ (s[4] & s[2]) ^ s[0]) & M


def v4f2(s):
    t = (N(s[0]) & s[6]) ^ (s[5] & s[2]) ^ s[3] ^ s[4]
    t &= s[1]
    t ^= (s[5] ^ s[6]) & s[2]
    t ^= s[0] & s[5]
    t ^= s[4]
    return t & M


def v4f3(s):
    t = ((s[0] & s[2]) ^ s[1] ^ s[5])
    t &= s[6]
    t ^= s[3] & s[2]
    t ^= s[0] & s[4]
    t ^= s[5]
    return t & M


def v4f4(s):
    t = (N(s[2]) & s[4]) ^ (N(s[6]) & s[5]) ^ s[1] ^ s[6] ^ s[3]
    t &= s[0]
    u = ((s[1] & s[2]) ^ s[4] ^ s[6]) & s[5]
    t ^= u
    t ^= s[6] & s[2]
    t ^= s[3]
    return t & M


# ===== v5 调度器 0x166c9c 树(前4 pass; 第5棵未转录) =====
def v5f1(s):
    return (((s[6] ^ s[1]) & s[2]) ^ (s[4] & s[5]) ^ (s[3] & s[0]) ^ s[6]) & M


def v5f2(s):
    t = N(s[0]) & s[4]
    t ^= s[2] & s[1]
    t ^= s[6]
    t ^= s[5]
    t &= s[3]
    t ^= (s[4] ^ s[2]) & s[1]
    t ^= s[2] & s[0]
    return t & M


def v5f3(s):
    t = s[3] & s[1]
    t ^= s[2]
    t ^= s[5]
    t &= s[4]
    t ^= s[0] & s[1]
    t ^= s[3] & s[6]
    t ^= s[5]
    return t & M


def v5f4(s):
    t = N(s[0]) & s[5]
    t ^= N(s[1]) & s[2]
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


VERS = {'v3': [v3f1, v3f2, v3f3], 'v4': [v4f1, v4f2, v4f3, v4f4],
        'v5_4p': [v5f1, v5f2, v5f3, v5f4]}


def compress(P0, D, trees):
    """一次 128B 块压缩(精确仿 0x1666d0/0x166960): pass1 顺序吃 D[i],
    pass2+ 吃 D[IDX[j]]+CST[j]; 每步 t=rol(F,7)+rol(s7,21)+数据; 末尾 P0+s 加法回写。"""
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


def decrypt_with_G(ct, Gfun):
    """模型解密: pt_b = ct_b ^ ct_{b-1} ^ Gfun(ct_b)"""
    out = bytearray()
    prev = b'\x00' * 8
    for b in range(len(ct) // 8):
        blk = ct[b * 8:(b + 1) * 8]
        ks = bytes(a ^ c for a, c in zip(Gfun(blk), prev))
        out += bytes(a ^ c for a, c in zip(blk, ks))
        prev = blk
    return bytes(out)


def extract_pairs(ct_file, ks_file):
    """从地面真值提取 (x, G(x)) 对(块≥1 无 IV 歧义)"""
    ct = ct_file[21:] if ct_file[:6] == b'<Encry' else ct_file
    ks = open(ks_file, 'rb').read()
    pairs = []
    for b in range(1, len(ct) // 8):
        x = ct[b * 8:(b + 1) * 8]
        prev = ct[(b - 1) * 8:b * 8]
        G = bytes(a ^ c for a, c in zip(ks[b * 8:(b + 1) * 8], prev))
        pairs.append((x, G))
    return pairs


if __name__ == '__main__':
    ct = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib', 'rb').read()[21:]
    pairs = extract_pairs(ct, r'D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/ks_ground.bin')
    print(f'DAC882X G 对: {len(pairs)} 个; 前2:', [(x.hex(), g.hex()) for x, g in pairs[:2]])
