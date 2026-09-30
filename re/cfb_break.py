#!/usr/bin/env python
"""终局解密器: CFB-LCG 逆运算 + numpy S0 全暴力
加密: state = LCG( (state&~0xFF) | ((state&0xFF)^P[i]) ); C[i] = state>>24
解密: 遍历 p∈0..255 使 (t>>24)==C[i]; P[i]=p; state=t
S0 暴力: 首字节 P[0] 应为 '*'(0x2A 声明头), 验证后续 8 字节可打印。
"""
import numpy as np

C = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib', 'rb').read()
D = C[21:34]  # 13 字节验证窗
K = np.uint32(0x08088405)
M24 = np.uint32(0xFFFFFF00)
ONES = np.uint32(1)
P0 = np.uint32(0x2A)  # '*'

# 预取后续字节的 numpy 常量
Dn = [np.uint32(b) for b in D]


def try_chunk(chunk_lo):
    # S0 = (hi<<24)|chunk_lo? 不——按 2^24 块扫全空间
    s0 = np.arange(chunk_lo, chunk_lo + (1 << 24), dtype=np.uint32)
    # 第一字节: P0='*' → X = (s0&M24)|((s0&0xFF)^P0)
    x = (s0 & M24) | (((s0 & np.uint32(0xFF)) ^ P0) & np.uint32(0xFF))
    st = x * K + ONES
    good = (st >> np.uint32(24)) == np.uint32(D[0])
    if not good.any():
        return None
    idx = np.nonzero(good)[0]
    st = st[idx]
    s0c = s0[idx]
    # 后续字节: 需要回推 P[i] → 前向: 对每个 p 候选? 向量化: 由于 p 未知,
    # 检查 (LCG((st&M24)|((st&0xFF)^D[i]))>>24) 是否等于 D[i+1] —— 不对,那是加密方向吃明文
    # CFB 解密: state 吃"密文"还是"明文"? 加密时 state 吃明文字节输出密文;
    # 解密器(0x15ac38 复用) state 吃密文字节输出 = ? 需实证。
    # 方案A(吃密文): st' = LCG(low8(st)^C[i]); out=st'>>24; 若=out 即 P[i]=out? 不成立一般
    # 直接试方案A: P[i] = (LCG(st^C[i])>>24), 验证可打印即可(不依赖下一密文匹配)
    # —— 但这样 state 推进用密文字节, 输出与 P 无关的链: 无法用 C[i+1] 剪枝, 只能可打印剪枝
    for i in range(1, 10):
        low8 = (st & np.uint32(0xFF)) ^ Dn[i]
        st = ((st & M24) | (low8 & np.uint32(0xFF))) * K + ONES
        o = st >> np.uint32(24)
        ok = (o >= np.uint32(0x20)) & (o < np.uint32(0x7f)) | (o == np.uint32(9)) | (o == np.uint32(10)) | (o == np.uint32(13))
        idx2 = np.nonzero(ok)[0]
        if len(idx2) == 0:
            return None
        st = st[idx2]
        s0c = s0c[idx2]
    # 存活者
    res = []
    for j in range(min(len(s0c), 8)):
        res.append(int(s0c[j]))
    return res


found = []
for chunk in range(256):
    r = try_chunk(chunk << 24)
    if chunk % 32 == 0:
        print(f'..{chunk}/256', flush=True)
    if r:
        print('★ S0 候选:', [hex(x) for x in r], flush=True)
        found.extend(r)
        break
print('DONE', [hex(x) for x in found[:5]] if found else 'none')
