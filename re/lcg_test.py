#!/usr/bin/env python
"""用正确地面真值测纯 LCG keystream: state=state*K+1, out=state>>24。
out[0]=0x79 → state∈[0x79000000,0x7A000000), 2^24 候选, numpy 验证 16 字节。"""
import numpy as np

ks = open('ks_ground.bin', 'rb').read()[:24]
K = np.uint32(0x08088405)
ONE = np.uint32(1)

# 纯 LCG: 首状态产生 out[0] — 即 state_1 = S0*K+1, out[0]=state_1>>24
# 直接枚举 state_1 ∈ [ks[0]<<24, +2^24)
st = np.arange(ks[0] << 24, (ks[0] + 1) << 24, dtype=np.uint32)
S0s = ((st.astype(np.uint64) - 1) * np.uint64(pow(0x08088405, -1, 1 << 32))) & np.uint64(0xFFFFFFFF)
S0s = S0s.astype(np.uint32)  # 反推 S0 供输出

for i in range(1, 16):
    st = st * K + ONE
    o = (st >> np.uint32(24)).astype(np.uint8)
    ok = o == np.uint8(ks[i])
    idx = np.nonzero(ok)[0]
    if len(idx) == 0:
        print(f'全灭 @byte {i}')
        break
    st = st[idx]
    S0s = S0s[idx]
else:
    print(f'存活 {len(st)} 个')
    for j in range(min(len(st), 5)):
        s0 = int(S0s[j])
        # 完整验证 32 字节
        s = s0
        out = bytearray()
        for k in range(40):
            s = (s * 0x08088405 + 1) & 0xFFFFFFFF
            out.append((s >> 24) & 0xFF)
        match = bytes(out) == ks[:40]
        print(f'S0={s0:#010x} 40B验证: {"✓✓✓ 完全匹配!" if match else bytes(out[:16]).hex()}')
