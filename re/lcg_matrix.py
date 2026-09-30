#!/usr/bin/env python
"""LCG 字节提取位 × 演化模式 全组合(12 种), 每种 2^24 numpy。"""
import numpy as np
import os

ks = open('ks_ground.bin', 'rb').read()
ct = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib', 'rb').read()[21:]
best_f = None
for f in os.listdir('chunks_dac'):
    d = open('chunks_dac/' + f, 'rb').read()
    if d.startswith(b'* DAC882X') and (best_f is None or len(d) > len(best_f)):
        best_f = d
pt = best_f
K = np.uint32(0x08088405)
ONE = np.uint32(1)
M24 = np.uint32(0xFFFFFF00)
FF = np.uint32(0xFF)

for shift in (0, 8, 16, 24):
    for fb_name, fb in (('pure', None), ('ct', ct), ('pt', pt)):
        # 约束: 字节0 = (state_1 >> shift) & 0xFF — state_1 的对应字节固定
        # 对 shift=24: state 高字节已知 → 枚举低 24 位
        # 通用: 枚举 2^24 使该字节 = ks[0]
        mask = np.uint32(0xFF << shift)
        val = np.uint32(ks[0] << shift)
        # 基址: 全零 + 在对应字节放 ks[0], 枚举其余 24 位 → 用 block 枚举
        base = int(ks[0]) << shift
        # 24 个自由位的排列: 枚举 0..2^24 映射进非约束位
        st_list = []
        # 简化: 只支持 shift=24(高字节)和 shift=0(低字节)的高效枚举;
        # 中间位移用全 2^32 不可行 → 用多约束法: 前 3 字节联合筛
        if shift == 24:
            st = np.arange(base, base + (1 << 24), dtype=np.uint32)
        elif shift == 0:
            st = (np.arange(1 << 24, dtype=np.uint32) * np.uint32(1 << 8)) | np.uint32(ks[0])
        else:
            # 中间位: 枚举 2^24 填进高位, 拼接已知字节
            hi_free = np.arange(1 << 24, dtype=np.uint32)
            st = ((hi_free << np.uint32(8)) | np.uint32(val)).astype(np.uint32) if shift == 8 else \
                 ((hi_free) | np.uint32(val)).astype(np.uint32) if shift == 16 and False else None
            if st is None:
                continue
        died = None
        for i in range(1, 10):
            if fb is not None:
                b = np.uint8(fb[i])
                low8 = (st & FF) ^ b
                st = ((st & M24) | (low8 & FF)) * K + ONE
            else:
                st = st * K + ONE
            o = ((st >> np.uint32(shift)) & FF).astype(np.uint8)
            idx = np.nonzero(o == np.uint8(ks[i]))[0]
            if len(idx) == 0:
                died = i
                break
            st = st[idx]
        status = f'存活{len(st)}' if died is None else f'灭@{died}'
        print(f'shift={shift:2} fb={fb_name:4}: {status}')
