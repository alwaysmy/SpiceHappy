#!/usr/bin/env python
"""v4 完整模型: π → 密钥吸收 → 逐块吸收密文; P 演化 = 轮转态加法回写;
   keystream(每块 128B)= 四段状态连缀; pt = ct XOR ks。"""
import struct

exec(open('static_dec3.py', encoding='utf-8').read().split('# 场景1')[0].replace('#!/usr/bin/env python', ''))

CT = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib', 'rb').read()[21:]
DUMP = open(r'D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/tina_unpacked_static.exe', 'rb').read()
IDX = DUMP[0x612b3c:0x612b3c+1024]
CST = DUMP[0x61293c:0x61293c+8192]
M = 0xFFFFFFFF
PI = [0x243f6a88, 0x85a308d3, 0x13198a2e, 0x03707344,
      0x04093822 & 0xffffffff | 0xa0000000, 0x299f31d0, 0x082efa98, 0xec4e6c89]
# 修正 P4 (上面故意写错检查用, 正确如下)
PI[4] = 0xa4093822


def transform_full(P, D, j):
    """完整一次调用(4段×32轮) + 末尾加法回写。返回 (新P, keystream128, j)"""
    s = list(P)
    ks = b''
    for seg in range(4):
        for i in range(32):
            t = TREES[seg](s)
            t = (rotl(t, 7) + rotl(s[7], 21)) & M
            if seg == 0:
                t = (t + D[i]) & M
            else:
                t = (t + D[IDX[j] & 31]) & M
                t = (t + struct.unpack_from('<I', CST, (j & 2047) * 4)[0]) & M
                j += 1
            s = [t, s[0], s[1], s[2], s[3], s[4], s[5], s[6]]
        ks += struct.pack('<8I', *s)
    # 加法回写(0x167021-0x167077): P[i] += s[i]
    newP = [(P[i] + s[i]) & M for i in range(8)]
    return newP, ks, j


KEY = b'x7/j?$+4(:<@v7!1R^9~k%g86=l\\0"<*>1#^T&{]'


def try_model(key_pad=b'\x00', absorb_key=True, desc=''):
    P = list(PI)
    j = 0
    if absorb_key:
        kb = struct.unpack('<32I', KEY + key_pad * (128 - len(KEY)))
        P, _, j = transform_full(P, kb, j)
    out = b''
    for b in range(2):
        blk = struct.unpack('<32I', CT[b*128:(b+1)*128])
        P, ks, j = transform_full(P, blk, j)
        out += bytes(a ^ b2 for a, b2 in zip(CT[b*128:(b+1)*128], ks))
    pr = sum(1 for x in out if 32 <= x < 127 or x in (9, 10, 13))
    print(f'{desc}: 可打印 {pr}/256  {out[:32]!r}')
    return pr


try_model(absorb_key=True, desc='密钥零填充吸收')
try_model(absorb_key=False, desc='不吸收密钥(直入密文)')
# 变体: 密钥重复填充
try_model(key_pad=None, absorb_key=True, desc='ERR') if False else None
