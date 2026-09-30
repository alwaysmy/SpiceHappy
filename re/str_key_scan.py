"""dump 全字符串 × 8 块强验证 找 TEA 密钥（密钥形态=字符串实证）"""
import struct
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
raw = open('tina_mem_dump.bin','rb').read()
C = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/TPS62200_TRANS.LIB','rb').read()[21:]
blocks = [struct.unpack('<2I', C[i*8:i*8+8]) for i in range(8)]
# 提取全部 ASCII 串(>=8B)
import re
cands = set()
for m in re.finditer(rb'[\x20-\x7e]{8,64}', raw):
    cands.add(m.group())
print(f'字符串候选 {len(cands)} 个')
hits = 0
for si, s in enumerate(cands):
    if len(s) < 16:
        continue
    for start in range(0, min(len(s) - 15, 24)):
        kb = s[start:start+16]
        k = struct.unpack('<4I', kb)
        for rounds in (16, 32):
            ok = 0
            for (v0, v1) in blocks:
                p0, p1 = dec(v0, v1, k, rounds)
                if all(32 <= x < 127 or x in (9,10,13) for x in struct.pack('<2I', p0, p1)):
                    ok += 1
                else:
                    break
            if ok >= 6:
                print(f'★ string={kb!r} r={rounds} {ok}/8')
                hits += 1
    if si % 5000 == 0:
        print(f'..{si}', flush=True)
print('done, hits =', hits)
