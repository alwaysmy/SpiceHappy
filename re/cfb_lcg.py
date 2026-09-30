#!/usr/bin/env python
"""CFB-ct 型 LCG: state = ((s&~0xFF)|((s&0xFF)^ct[i]))*K+1; ks[i]=state>>24。
state_1 高 8 位 = ks[0] → 2^24 候选, 逐字节用已知 ct 推进验证。"""
import numpy as np

ks = open('ks_ground.bin', 'rb').read()
ct = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib', 'rb').read()[21:]
K = np.uint32(0x08088405)
ONE = np.uint32(1)
M24 = np.uint32(0xFFFFFF00)
FF = np.uint32(0xFF)

st = np.arange(ks[0] << 24, (ks[0] + 1) << 24, dtype=np.uint32)
for i in range(1, 20):
    ci = np.uint8(ct[i])
    low8 = (st & FF) ^ ci
    st = ((st & M24) | (low8 & FF)) * K + ONE
    o = (st >> np.uint32(24)).astype(np.uint8)
    ok = o == np.uint8(ks[i])
    idx = np.nonzero(ok)[0]
    if len(idx) == 0:
        print(f'ct-feedback 全灭 @byte {i}')
        break
    st = st[idx]
else:
    print(f'存活 {len(st)}')
    for j in range(min(len(st), 3)):
        s0 = int(st[j])
        print(f'state1={s0:#010x}')

# 同样测 pt-feedback(解密端状态吃明文? 不太可能但一并测)
st = np.arange(ks[0] << 24, (ks[0] + 1) << 24, dtype=np.uint32)
pt = open('chunks_dac/' + __import__('os').listdir('chunks_dac')[0], 'rb').read()  # 任意块, 头已知
for i in range(1, 20):
    pi = np.uint8(pt[i])
    low8 = (st & FF) ^ pi
    st = ((st & M24) | (low8 & FF)) * K + ONE
    o = (st >> np.uint32(24)).astype(np.uint8)
    idx = np.nonzero(o == np.uint8(ks[i]))[0]
    if len(idx) == 0:
        print(f'pt-feedback 全灭 @byte {i}')
        break
    st = st[idx]
else:
    print(f'pt-feedback 存活 {len(st)}')
