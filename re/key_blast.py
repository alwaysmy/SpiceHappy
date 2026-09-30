#!/usr/bin/env python
"""密钥组合爆破: 种子候选 × 扩展规则 × rounds → 解 TPS62200 首块验证可打印。
素材: 62B 全局样板 / 32B 静态 blob / dump 密码区常量。
"""
import struct
import hashlib

DUMP = open('D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/tina_mem_dump.bin', 'rb').read()
LIB = open('C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/TPS62200_TRANS.LIB', 'rb').read()
C0 = LIB[21:29]  # c1 8f 91 d4 78 99 88 9e（组首，声明首块）
DELTA = 0x9E3779B9


def dec(v0, v1, k, rounds):
    s = (DELTA * rounds) & 0xFFFFFFFF
    for _ in range(rounds):
        a = ((((v0 << 4) & 0xFFFFFFFF) + k[2]) & 0xFFFFFFFF) ^ v0
        a = (a + s) & 0xFFFFFFFF
        b = ((v0 >> 5) + k[3]) & 0xFFFFFFFF
        v1 = (v1 - (a ^ b)) & 0xFFFFFFFF
        c = ((((v1 << 4) & 0xFFFFFFFF) + k[0]) & 0xFFFFFFFF) ^ v1
        c = (c + s) & 0xFFFFFFFF
        d = ((v1 >> 5) + k[1]) & 0xFFFFFFFF
        v0 = (v0 - (c ^ d)) & 0xFFFFFFFF
        s = (s - DELTA) & 0xFFFFFFFF
    return v0, v1


def printable(b):
    return all(0x20 <= x < 0x7f or x in (9, 10, 13) for x in b)


# 种子/密钥候选
SAMPLE = bytes.fromhex('3277542c5a44645d4e4060' + '2a3e5a5c3d3f2622')
BLOB = DUMP[0x16cf3a:0x16cf5a]
cands = {
    'blob[0:16]': BLOB[:16], 'blob[16:32]': BLOB[16:32],
    'blob[8:24]': BLOB[8:24], 'sample[0:16]': SAMPLE[:16],
    'sample[16:32]': SAMPLE[16:32],
    'blob8+repeat': BLOB[:8] + BLOB[:8], 'blob8b+repeat': BLOB[8:16] + BLOB[8:16],
    'sample8+rep': SAMPLE[:8] + SAMPLE[:8],
    'md5(blob8)': hashlib.md5(BLOB[:8]).digest(),
    'md5(blob32)': hashlib.md5(BLOB).digest(),
    'md5(sample16)': hashlib.md5(SAMPLE[:16]).digest(),
    'sha1(blob8)16': hashlib.sha1(BLOB[:8]).digest()[:16],
    'blob8+sample8': BLOB[:8] + SAMPLE[:8],
    'sample8+blob8': SAMPLE[:8] + BLOB[:8],
}
# 密码区周边 16B 常量窗口（0x169000-0x16e000 里非零 16B 全收太泛；收边界常量）
for off in range(0x169000, 0x16e000, 16):
    w = DUMP[off:off+16]
    if w.count(0) <= 2 and len(set(w)) >= 8:
        cands[f'dump@{off:#x}'] = w

hits = []
for name, kb in list(cands.items()):
    if len(kb) != 16:
        continue
    k = struct.unpack('<4I', kb)
    for rounds in (16, 32):
        p0, p1 = dec(*struct.unpack('<2I', C0), k, rounds)
        out = struct.pack('<2I', p0, p1)
        if printable(out):
            hits.append((name, rounds, out))
            print(f'★ {name} r={rounds}: {out!r}')

if not hits:
    print(f'无命中（{len(cands)} 候选 × 2 rounds）')
    # 泛化: 全 dump 密码区 ± 扩展区做 16B 窗口扫描（步进4）
    print('全窗口扫描 dump 0x169000-0x172000 ...')
    n = 0
    for off in range(0x169000, 0x172000 - 16, 4):
        k = struct.unpack('<4I', DUMP[off:off+16])
        for rounds in (16, 32):
            p0, p1 = dec(*struct.unpack('<2I', C0), k, rounds)
            if printable(struct.pack('<2I', p0, p1)):
                print(f'★ dump@{off:#x} r={rounds}: {struct.pack("<2I", p0, p1)!r}')
                n += 1
        if n > 8:
            break
    if not n:
        print('全窗口亦无命中')
