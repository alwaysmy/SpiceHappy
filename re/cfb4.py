#!/usr/bin/env python
"""方向A: P[i] = LCG(low8(state)^C[i])>>24, state=t。state1 反推('*'首字节) + 可打印剪枝"""
import numpy as np

C = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib', 'rb').read()
D = C[21:36]
K = np.uint32(0x08088405)
ONE = np.uint32(1)
M24n = np.uint32(0xFFFFFF00)
FFn = np.uint32(0xFF)

# t(state1) ∈ ['*'<<24, +2^24)
t1 = np.arange(0x2A << 24, 0x2B << 24, dtype=np.uint32)
X = ((t1.astype(np.uint64) - 1) * np.uint64(pow(0x08088405, -1, 1 << 32))) & np.uint64(0xFFFFFFFF)
X = X.astype(np.uint32)
S0 = (X & M24n) | (((X & FFn) ^ np.uint32(D[0])) & FFn)
st = t1.copy()
print('S0 候选:', len(st))

for i in range(1, 15):
    ci = np.uint32(D[i])
    low8 = st & FFn
    st = ((st & M24n) | ((low8 ^ ci) & FFn)) * K + ONE
    o = st >> np.uint32(24)
    ok = (o >= np.uint32(0x20)) & (o < np.uint32(0x7f)) | (o == np.uint32(9)) | (o == np.uint32(10)) | (o == np.uint32(13))
    idx = np.nonzero(ok)[0]
    if len(idx) == 0:
        print('全灭 @', i)
        break
    st = st[idx]
    S0 = S0[idx]
    if i <= 14:
        print(f'byte {i}: 存活 {len(st)}', flush=True)

print('final:', len(st))
if len(st):
    # 重解第一个候选的明文
    s0 = int(S0[0])
    M = 0xFFFFFFFF
    state = s0
    out = bytearray()
    for b in C[21:121]:
        low8 = (state & 0xFF) ^ b
        state = ((((state & 0xFFFFFF00) | (low8 & 0xFF)) * 0x08088405 + 1) & M)
        out.append((state >> 24) & 0xFF)
    print(f'S0={s0:#010x}: {bytes(out)!r}')
