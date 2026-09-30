#!/usr/bin/env python
"""CFB-LCG v3: state1 反推 + 每字节 p 可打印剪枝(0.37/字节, 13字节后~2^24*2^-19)"""
import numpy as np

C = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib', 'rb').read()
D = C[21:36]  # 15 字节
K = np.uint32(0x08088405)
ONE = np.uint32(1)
M24n = np.uint32(0xFFFFFF00)
FFn = np.uint32(0xFF)

s1 = np.arange(D[0] << 24, (D[0] + 1) << 24, dtype=np.uint32)
st = s1.copy()
Ps = []  # 每字节的 p 数组

for i in range(1, 15):
    ci = np.uint32(D[i])
    base = st & M24n
    low8 = st & FFn
    found_p = np.full(len(st), -1, dtype=np.int16)
    new_st = st.copy()
    for p in range(256):
        pn = np.uint32(p)
        todo = found_p < 0
        if not todo.any():
            break
        idx = np.nonzero(todo)[0]
        x = (base[idx] | ((low8[idx] ^ pn) & FFn))
        t = x * K + ONE
        hit = (t >> np.uint32(24)) == ci
        if hit.any():
            gi = idx[hit]
            found_p[gi] = p
            new_st[gi] = t[hit]
    st = new_st
    # 可打印剪枝
    okp = (found_p >= 0x20) & (found_p < 0x7f) | (found_p == 9) | (found_p == 10) | (found_p == 13)
    keep = okp & (found_p >= 0)
    if not keep.any():
        print(f'全灭 @byte {i}')
        break
    st = st[keep]
    found_p = found_p[keep]
    Ps.append(found_p.copy())
    print(f'byte {i}: 存活 {len(st)}', flush=True)
    if len(st) <= 4:
        break

print('final:', len(st))
if len(st) and len(Ps) >= 10:
    for j in range(min(len(st), 4)):
        s = int(st[j])
        chars = bytes(int(Ps[k][j]) & 0xFF for k in range(len(Ps)))
        print(f'  state1={D[0]<<24 | 0:#x}.. P[1..]={chars!r} end_state={s:#x}')
