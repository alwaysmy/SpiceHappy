#!/usr/bin/env python
"""numpy 全 2^32 state 暴力: 首字节可打印剪枝 → 6 字节验证。
流: state = ((state&0xFFFFFF00)|((state&0xFF)^b))*K+1; out = state>>24
分块: 每 chunk 2^24 状态向量化推进 6 字节, 逐步过滤。
"""
import numpy as np
import struct, sys

C = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib', 'rb').read()
D = C[21:27]  # 首 6 密文字节
K = np.uint32(0x08088405)
ONE = np.uint32(1)
MASK24 = np.uint32(0xFFFFFF00)


def run():
    total_chunks = 256
    for ci in range(total_chunks):
        base = np.uint32(ci << 24)
        st = (np.arange(1 << 24, dtype=np.uint32) + base).astype(np.uint32)
        alive = np.ones(len(st), dtype=bool)
        outs = np.zeros((6, int(alive.sum())), dtype=np.uint8) if False else None
        # 逐字节推进 + 过滤
        cand_idx = np.arange(len(st), dtype=np.uint32)
        cur = st.copy()
        good = np.ones(len(cur), dtype=bool)
        for i in range(6):
            low8 = (cur & np.uint32(0xFF)) ^ np.uint32(D[i])
            cur = ((cur & MASK24) | low8) * K + ONE
            o = (cur >> np.uint32(24)).astype(np.uint8)
            ok = (o >= 0x20) & (o < 0x7f) | (o == 9) | (o == 10) | (o == 13)
            good &= ok
            if not good.any():
                break
        if good.any():
            idx = np.nonzero(good)[0]
            for j in idx[:10]:
                s0 = int(ci << 24) + int(j)
                print(f'★ s0={s0:#010x}', flush=True)
                return s0
        if ci % 32 == 0:
            print(f'..chunk {ci}/256', flush=True)
    return None


if __name__ == '__main__':
    r = run()
    print('RESULT:', hex(r) if r is not None else 'none')
