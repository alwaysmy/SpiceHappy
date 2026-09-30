#!/usr/bin/env python
"""已知明文 CFB 链验证: P=pt_base 核心, C=文件体。滑动对齐 × state 链一致性。
模型: t_i = LCG((s_{i-1}&M24)|((s_{i-1}&FF)^P[i])); C[i]=t_i>>24; s_i=t_i
"""
import struct

CT = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib', 'rb').read()[0x15:]
PT = open('pt_base.bin', 'rb').read()
# 找明文核心文本起点 '* DAC8820'
core = 0
print('明文核心 @', core)
P = b'SUBCKT DAC8820'
K = 0x08088405
KINV = pow(K, -1, 1 << 32)
M = 0xFFFFFFFF
M24 = 0xFFFFFF00


def chain_check(P, C, off):
    """C[off:] 对应 P[:], 返回匹配长度"""
    if off + len(P) > len(C):
        P = P[:len(C) - off]
    if len(P) < 8:
        return 0
    # t0 候选: C[off] 高 8 位 → 2^24; 但用 P[0],P[1] 双字节快速筛:
    # t1 = LCG(x); x = (s&M24)|((s&FF)^P[0]); C[off+1] = t1>>24
    # 先全 2^24 枚举 s (从 t0 反推 x→s 低 8 位不确定: x_low8 = s_low8^P[0], s_low8 任意)
    # s = (x&M24) | anything(低 8 位) → 256 个 s 每 x
    # 直接枚举 s 全 2^32? 用逐步: 枚举 x 高 24 来自 t0... 太繁
    # 更简单: 枚举 s0 全 2^32 分块? 不——用 P[0..1] 两字节筛 2^32→太慢
    # 换: 枚举 t1 ∈ [C[off+1]<<24, +2^24) (2^24), 反推 x=(t1-1)*Kinv,
    #     s0 = (x&M24)|((x&FF)^P[0])  ← x_low8 = s0_low8 ^ P[0] ✓ 唯一!
    #     然后 P[1] 已用过(C[off+1] 匹配), 继续验证 P[2] C[off+2]
    import numpy as np
    t1 = np.arange(C[off + 1] << 24, (C[off + 1] + 1) << 24, dtype=np.uint32)
    x = ((t1.astype(np.uint64) - 1) * np.uint64(KINV)) & np.uint64(0xFFFFFFFF)
    x = x.astype(np.uint32)
    P0 = np.uint32(P[0])
    s = (x & np.uint32(M24)) | (((x & np.uint32(0xFF)) ^ P0) & np.uint32(0xFF))
    st = t1
    # 验证后续
    nmatch = 1
    for i in range(2, min(len(P), 40)):
        ci = np.uint32(C[off + i])
        pi = np.uint32(P[i])
        low8 = (st & np.uint32(0xFF)) ^ pi
        st = ((st & np.uint32(M24)) | (low8 & np.uint32(0xFF))) * np.uint32(K) + np.uint32(1)
        ok = (st >> np.uint32(24)) == ci
        idx = np.nonzero(ok)[0]
        if len(idx) == 0:
            return nmatch
        st = st[idx]
        s = s[idx]
        nmatch += 1
        if len(st) <= 2:
            break
    return nmatch, (int(s[0]) if len(s) else None)


for off in range(0, 8):
    r = chain_check(P, CT, off)
    print(f'off={off}: 匹配 {r if isinstance(r, int) else r[0]} 字节', flush=True)
