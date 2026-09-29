#!/usr/bin/env python
"""TEA 假设检验：用候选 128 位密钥解密 DAC882X.lib 首 64B，看是否出现文本。"""
import struct

raw = open(r'C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib', 'rb').read()
C = raw[0x15:]

DUMP = open(r'D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/tina_mem_dump.bin', 'rb').read()
KEYBLOB = DUMP[0x16cf3a:0x16cf5a]  # 代码前的 32B 数据


def tea_decrypt(v0, v1, k, rounds=32, delta=0x9E3779B9):
    s = (delta * rounds) & 0xFFFFFFFF
    for _ in range(rounds):
        v1 = (v1 - (((v0 << 4) + k[2]) ^ (v0 + s) ^ ((v0 >> 5) + k[3]))) & 0xFFFFFFFF
        v0 = (v0 - (((v1 << 4) + k[0]) ^ (v1 + s) ^ ((v1 >> 5) + k[1]))) & 0xFFFFFFFF
        s = (s - delta) & 0xFFFFFFFF
    return v0, v1


def try_key(key16: bytes, label: str):
    k = struct.unpack('<4I', key16)
    out = b''
    for off in range(0, 64, 8):
        v0, v1 = struct.unpack('<2I', C[off:off + 8])
        v0, v1 = tea_decrypt(v0, v1, k)
        out += struct.pack('<2I', v0, v1)
    printable = sum(1 for b in out if 32 <= b < 127 or b in (9, 10, 13)) / len(out)
    mark = ' ★★★' if printable > 0.9 else (' ★' if printable > 0.6 else '')
    print(f'{label}: score={printable:.2f} {out[:48]!r}{mark}')


try_key(KEYBLOB[:16], 'blob[0:16]')
try_key(KEYBLOB[16:32], 'blob[16:32]')
try_key(raw[:16], 'file[:16]')
try_key(b'\x00' * 16, 'zeros')
try_key(b'DAC882X.lib'.ljust(16, b'\x00'), 'filename padded')
try_key(raw[0x15:0x25], 'ct[0:16] as key')
