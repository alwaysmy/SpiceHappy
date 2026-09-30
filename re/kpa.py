#!/usr/bin/env python
"""已知明文攻击 LCG 流: 明文字节确定 state 高 8 位 → 每候选明文前缀 256 state 全试"""
import struct

C = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib', 'rb').read()
D = C[21:]
M = 0xFFFFFFFF
K = 0x08088405
KINV = pow(K, -1, 1 << 32)


def dec_from(state, data):
    out = bytearray()
    for b in data:
        low8 = ((state & 0xFF) ^ b) & 0xFF
        state = ((((state & 0xFFFFFF00) | low8) * K + 1) & M)
        out.append((state >> 24) & 0xFF)
    return bytes(out), state


def ok(bs):
    return all(32 <= x < 127 or x in (9, 10, 13) for x in bs)


prefixes = [b'*', b'(', b'.', b'S', b'T', b'#', b' ', b'\r', b'\n']
found = []
for p0 in prefixes:
    # state1 = ((s0^D[0])*K+1); out0 = state1>>24 == p0
    # 从 state1 反推: 对每个 state1 ∈ [p0<<24, (p0+1)<<24) 全 2^24? 太多。
    # 改进: 用两字节明文约束 state1 高16 → 2^16 候选 → 快
    # 但第二明文字节未知(声明变体)。折中: 单字节约束 2^24 状态 × 后续 3 字节可打印验证(过滤率 (95/256)^3≈5%)
    # 2^24 = 16.7M × python ~30s/前缀。改 numpy 或先只试常见声明首 2 字节
    pass

# 直接用已知两字节前缀(声明/注释常见开头)
two = [b'* ', b'**', b'(C', b'*.', b'.s', b'.S', b'*-', b'*\t', b'*\n', b'/*', b'# ', b'\r\n']
for p in two:
    hi = struct.unpack('>H', p)[0]
    base = hi << 16
    for low in range(1 << 16):
        s1 = base | low
        # 验证 3 字节
        st = s1
        out = []
        good = True
        for i in range(1, 6):
            low8 = ((st & 0xFF) ^ D[i]) & 0xFF
            st = ((((st & 0xFFFFFF00) | low8) * K + 1) & M)
            o = st >> 24
            if not (32 <= o < 127 or o in (9, 10, 13)):
                good = False
                break
            out.append(o)
        if good:
            # 反推 s0
            s0 = ((((s1 - 1) & M) * KINV) & M)
            s0 = ((s0 & 0xFFFFFF00) | ((s0 & 0xFF) ^ D[0])) & M
            full, _ = dec_from(s0, D[:32])
            if ok(full[:8]):
                print(f'★ prefix={p!r} s0={s0:#010x} -> {full[:24]!r}')
                found.append(s0)
                if len(found) > 4:
                    break
    if len(found) > 4:
        break
print('found:', [hex(x) for x in found[:5]] if found else '无')
