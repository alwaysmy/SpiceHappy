#!/usr/bin/env python
"""sat_g.py —— Z3 攻关: 若 G(x) = extract(compress(P0, msg(x))), 解 256bit P0。
约束: oracle 点(先2点解, 余点复验)。变体: ver × msg × extract 枚举, 每变体限时。"""
import struct
import sys
import time
from z3 import *

DUMP = open(r'D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/tina_unpacked_static.exe', 'rb').read()
IDX = DUMP[0x612b3c:0x612b3c + 1024]
CST = DUMP[0x61293c:0x61293c + 8192]

PTS = [
    (bytes.fromhex('0000000000000000'), bytes.fromhex('7455d14e72cf5821')),
    (bytes.fromhex('ffffffffffffffff'), bytes.fromhex('3979fa134745dbe6')),
    (bytes.fromhex('0102030405060708'), bytes.fromhex('37848bb38b650bb4')),
    (bytes.fromhex('2cfe90b5a81999a6'), bytes.fromhex('272a69bbc7a0b123')),
]

# v3 树 (z3 位向量版; s = 8 个 BitVecVal/Expr)
def v3f1(s): return ((s[3] ^ s[4]) & s[2]) ^ (s[6] & s[0]) ^ (s[5] & s[1]) ^ s[4]
def v3f2(s):
    t = (~s[0]) & s[3]
    t = t ^ (s[1] & s[2]) ^ s[4] ^ s[6]
    t = t & s[5]
    t = t ^ ((s[3] ^ s[2]) & s[1]) ^ (s[2] & s[0]) ^ s[6]
    return t
def v3f3(s):
    t = s[5] & s[4]
    t = t ^ s[6] ^ s[0]
    t = t & s[3]
    t = t ^ (s[5] & s[2]) ^ (s[1] & s[4]) ^ s[0]
    return t

def v4f1(s): return ((s[0] ^ s[1]) & s[3]) ^ (s[6] & s[5]) ^ (s[4] & s[2]) ^ s[0]
def v4f2(s):
    t = ((~s[0]) & s[6]) ^ (s[5] & s[2]) ^ s[3] ^ s[4]
    t = t & s[1]
    t = t ^ ((s[5] ^ s[6]) & s[2]) ^ (s[0] & s[5]) ^ s[4]
    return t
def v4f3(s):
    t = ((s[0] & s[2]) ^ s[1] ^ s[5]) & s[6]
    t = t ^ (s[3] & s[2]) ^ (s[0] & s[4]) ^ s[5]
    return t
def v4f4(s):
    t = ((~s[2]) & s[4]) ^ ((~s[6]) & s[5]) ^ s[1] ^ s[6] ^ s[3]
    t = t & s[0]
    u = ((s[1] & s[2]) ^ s[4] ^ s[6]) & s[5]
    t = t ^ u ^ (s[6] & s[2]) ^ s[3]
    return t

VERS = {'v3': [v3f1, v3f2, v3f3], 'v4': [v4f1, v4f2, v4f3, v4f4]}


def compress_z3(P0, D, trees):
    s = list(P0)
    j = 0
    for p, F in enumerate(trees):
        for i in range(32):
            t = F(s)
            t = RotateLeft(t, 7) + RotateLeft(s[7], 21)
            if p == 0:
                t = t + BitVecVal(D[i], 32)
            else:
                t = t + BitVecVal(struct.unpack_from('<I', CST, j * 4)[0], 32)
                j += 1
            s = [t, s[0], s[1], s[2], s[3], s[4], s[5], s[6]]
    return [P0[k] + s[k] for k in range(8)]


def msg_block(x, mode):
    b = bytearray(128)
    b[:8] = x
    if mode == 'bit1':
        b[8] = 1
    elif mode == 'pad':
        b[8] = 1
        struct.pack_into('<Q', b, 120, 64)
        b[118] = (3 << 3) | 1
        b[119] = 16
    elif mode == 'md80':
        b[8] = 0x80
    return list(struct.unpack('<32I', bytes(b)))


def try_combo(vn, trees, mn, en, pts, timeout_ms=120000):
    P0 = [BitVec(f'p{k}', 32) for k in range(8)]
    solver = Solver()
    solver.set(timeout=timeout_ms)
    for x, g in pts:
        D = msg_block(x, mn)
        P = compress_z3(P0, D, trees)
        if en == 'P01':
            solver.add(P[0] == BitVecVal(struct.unpack('<I', g[:4])[0], 32))
            solver.add(P[1] == BitVecVal(struct.unpack('<I', g[4:])[0], 32))
        elif en == 'P67':
            solver.add(P[6] == BitVecVal(struct.unpack('<I', g[:4])[0], 32))
            solver.add(P[7] == BitVecVal(struct.unpack('<I', g[4:])[0], 32))
        elif en == 'P01be':
            solver.add(P[0] == BitVecVal(struct.unpack('>I', g[:4])[0], 32))
            solver.add(P[1] == BitVecVal(struct.unpack('>I', g[4:])[0], 32))
    r = solver.check()
    if r == sat:
        m = solver.model()
        P0v = [m[P0[k]].as_long() for k in range(8)]
        return P0v
    return None if r == unsat else 'timeout'


if __name__ == '__main__':
    which = sys.argv[1] if len(sys.argv) > 1 else 'all'
    for vn, trees in VERS.items():
        for mn in ('raw', 'bit1', 'pad', 'md80'):
            for en in ('P01', 'P67', 'P01be'):
                tag = f'{vn}/{mn}/{en}'
                if which != 'all' and which != tag:
                    continue
                t0 = time.time()
                res = try_combo(vn, trees, mn, en, PTS[:2], 120000)
                dt = time.time() - t0
                if res == 'timeout':
                    print(f'{tag}: 超时 ({dt:.0f}s)')
                elif res is None:
                    print(f'{tag}: unsat ({dt:.0f}s)')
                else:
                    print(f'★★★ {tag}: SAT! P0 = {[hex(v) for v in res]} ({dt:.0f}s)')
                    # 全点复验
                    ok = True
                    for x, g in PTS[2:]:
                        r2 = try_combo(vn, trees, mn, en, [(x, g)], 60000)
                        if r2 != res:
                            ok = False
                            break
                    print('全点复验:', '通过 ✓✓✓' if ok else '失败')
                    sys.exit(0)
