#!/usr/bin/env python
"""定向反汇编：解密链关键点 + xref 扫描。
用法: python dis_tool.py <rva_hex> [len_bytes]
"""
import sys
import struct

from capstone import Cs, CS_ARCH_X86, CS_MODE_32

DUMP = r"D:\WorkDesigns\3_WorkTools\SpiceHappy-tina-re\re\tina_mem_dump.bin"
BASE = 0x400000
CODE_END = 0x666000  # 解密后代码区上界

raw = open(DUMP, "rb").read()
md = Cs(CS_ARCH_X86, CS_MODE_32)
md.detail = False


def disasm(rva: int, length: int = 0x100, max_insn: int = 200):
    print(f"--- 反汇编 RVA {rva:#x} (VA {BASE + rva:#x}), {length} 字节 ---")
    count = 0
    for insn in md.disasm(raw[rva:rva + length], BASE + rva):
        mark = ""
        if insn.mnemonic in ("call", "jmp") and insn.op_str.startswith("0x"):
            tgt = int(insn.op_str, 16)
            r = tgt - BASE
            mark = f"  ; -> RVA {r:#x}" if 0 <= r < len(raw) else "  ; -> 外部/导入"
        print(f"  {insn.address - BASE:#08x}: {insn.bytes.hex():24} {insn.mnemonic:8} {insn.op_str}{mark}")
        count += 1
        if insn.mnemonic == "ret" and count > 8:
            break
        if count >= max_insn:
            break


def find_callers(target_rva: int):
    """扫全代码区找 call rel32 指向 target 的位置（e8 xx xx xx xx）。"""
    target_va = BASE + target_rva
    callers = []
    start, end = 0x1000, CODE_END
    i = start
    data = raw
    while i < end - 5:
        if data[i] == 0xE8:
            rel = struct.unpack_from("<i", data, i + 1)[0]
            site_va = BASE + i + 5
            if site_va + rel == target_va:
                callers.append(i)
        i += 1
    return callers


if __name__ == "__main__":
    if len(sys.argv) >= 2:
        rva = int(sys.argv[1], 16)
        ln = int(sys.argv[2], 16) if len(sys.argv) > 2 else 0x100
        disasm(rva, ln)
    if "--callers" in sys.argv:
        t = int(sys.argv[sys.argv.index("--callers") + 1], 16)
        cs = find_callers(t)
        print(f"\n=== call rel32 -> RVA {t:#x} 的调用点 {len(cs)} 个 ===")
        for c in cs[:40]:
            print(f"  RVA {c:#08x}")
