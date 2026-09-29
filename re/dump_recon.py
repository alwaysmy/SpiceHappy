#!/usr/bin/env python
"""映射布局 dump 分析器：按 VAddr（而非文件偏移）读取内存 dump。
产出：熵图（找非零区）、打包器指纹字符串、Delphi 地标。
"""
import math
import collections
import re
import sys

DUMP = r"D:\WorkDesigns\3_WorkTools\SpiceHappy-tina-re\re\tina_mem_dump.bin"
BASE = 0x400000  # 磁盘 PE 的 ImageBase；tina.exe+offset 的 RVA 直接对应 dump 偏移

raw = open(DUMP, "rb").read()
print(f"dump 长度 {len(raw):,} B ({len(raw):#x})")


def entropy_block(data: bytes) -> float:
    if not data:
        return 0.0
    counts = collections.Counter(data)
    n = len(data)
    return -sum((c / n) * math.log2(c / n) for c in counts.values())


# ---- 1. 熵图：64KB 块 ----
print("\n=== 熵图（64KB 块，>1.0 才列出）===")
BLOCK = 0x10000
runs = []
cur = None
for off in range(0, len(raw), BLOCK):
    e = entropy_block(raw[off:off + BLOCK])
    rva = off
    hot = e > 1.0
    if hot and cur is None:
        cur = [rva, rva, e]
    elif hot and cur is not None:
        cur[1] = rva
        cur[2] = max(cur[2], e)
    elif not hot and cur is not None:
        runs.append(cur)
        cur = None
if cur:
    runs.append(cur)
for a, b, e in runs:
    print(f"  RVA {a:#09x} .. {b + BLOCK:#09x}  (峰值熵 {e:.2f})")

# ---- 2. 打包器指纹 ----
print("\n=== 打包器指纹字符串 ===")
sigs = [b"ASProtect", b"aSLock", b"Enigma", b"Themida", b"VMProtect", b".vmp",
        b"UPX", b"PECompact", b"tElock", b"Armadillo", b"StarForce", b"EXECryptor",
        b"Obsidium", b"CodeVirtualizer", b"DIE ", b"MoleBox", b"Enigma Protector"]
for s in sigs:
    idx = raw.find(s)
    if idx >= 0:
        ctx = raw[max(0, idx - 24):idx + len(s) + 32]
        print(f"  {s.decode()!r} @ RVA {idx:#x}  ctx={ctx!r}")
    else:
        print(f"  {s.decode()!r} 无")

# ---- 3. Delphi 版本地标 ----
print("\n=== Delphi 地标 ===")
for s in [b"Borland", b"Delphi", b"System.pas", b"TObject", b"TSchematicEditor",
          b"TForm", b"DesignSoft", b"TINA"]:
    positions = [m.start() for m in re.finditer(re.escape(s), raw)][:5]
    print(f"  {s.decode():20} x{len(positions)}  首现 RVA " +
          ", ".join(f"{p:#x}" for p in positions[:4]))

# ---- 4. 已知解密链 RVA 的字节预览 ----
print("\n=== 已知解密链 RVA 字节预览（应为有效 x86 代码）===")
for rva in (0x9a86, 0xb5efb, 0x17112c, 0x171128, 0x52b88e, 0x59b035, 0x5a0d3d, 0x5a6b46, 0x597e5d):
    chunk = raw[rva:rva + 24]
    nz = sum(1 for b in chunk if b)
    print(f"  +{rva:#08x}: {chunk.hex(' ')}  (非零 {nz}/24)")
