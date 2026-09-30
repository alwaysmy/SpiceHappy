#!/usr/bin/env python
"""CFB-LCG 正确破解: state1 ∈ [C0<<24, +2^24) 反推 S0, 逐字节解 P 验证。
加密: t = LCG((st&M24)|((st&0xFF)^p)); C = t>>24; st = t
解密(已知 st): 遍历 p 使 t>>24==C[i]
"""
import numpy as np

C = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib', 'rb').read()
D = C[21:60]  # 39 字节窗
K = 0x08088405
KINV = pow(K, -1, 1 << 32)
M24 = 0xFFFFFF00
K32 = np.uint32(K)
ONE = np.uint32(1)
M24n = np.uint32(M24)

# state1 全候选: [C0<<24, (C0+1)<<24)
s1 = np.arange(D[0] << 24, (D[0] + 1) << 24, dtype=np.uint32)
X = ((s1.astype(np.uint64) - 1) * np.uint64(KINV)) & np.uint64(0xFFFFFFFF)  # X = (s1-1)*Kinv mod 2^32
X = X.astype(np.uint32)
# 候选明文 P0: X 低 8 = low8(S0)^P0 → P0 未知, 但 S0 = (X&M24)|(low8(X)^P0)
# 直接以 X 为起点继续解 P[1..] (state1 已知, 与 P0 无关!)
st = s1.copy()
alive_pct = []
for i in range(1, 14):
    ci = np.uint32(D[i])
    # 对每个 st, 找 p: (LCG((st&M24)|((st&0xFF)^p))>>24)==ci
    # 向量化: p 是 0..255 —— 用 bit 技巧: t(p) = ((st&M24)|p^low8)*K+1
    base = st & M24n
    low8 = st & np.uint32(0xFF)
    # 构造 (256, n) 太大; 分批: 先试所有 p 的命中情况——
    # 数学捷径: t = (base + (low8^p))*K+1 (低 8 位替换) → p 影响 t 全部位
    # 只有 256 个 p: 用搜索空间小的活跃集
    idx = np.arange(len(st))
    keep = np.zeros(len(st), dtype=bool)
    # 对活跃集逐 p 广播(活跃集会迅速缩小)
    act = np.nonzero(~keep)[0]
    for p in range(256):
        pn = np.uint32(p)
        x = (base | ((low8 ^ pn) & np.uint32(0xFF)))
        t = x * K32 + ONE
        hit = (t >> np.uint32(24)) == ci
        # 记录第一个命中(碰撞少)
        newly = hit & ~keep
        if newly.any():
            keep |= newly
            st_new = np.where(newly, t, st)
            st = st_new
            if keep.all():
                break
    if not keep.any():
        print('全部死亡 @byte', i)
        break
    st = st[keep]
    # 可打印剪枝: P[i] = 找到的 p? 未存 —— 重新推: 需要记录 p
print('存活 state1:', len(st))
# 输出前几个的完整解密
for j in range(min(len(st), 5)):
    s = int(st[j])
    # 回溯重解这条链
    s1v = s
    chain = [s]
    # (重解略——输出 state 供下一步)
    print(f'  state1[{j}] = {s1v:#010x}')
