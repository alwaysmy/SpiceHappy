#!/usr/bin/env python
"""重建脱壳 PE: dump → 节表修正(raw=virtual) → tina_unpacked.exe。
dump 中 IAT 已被装载器解析(指向真实 API) —— 对静态分析(IDA/Ghidra/capstone)
比原始壳导入表更有用。这不是"可独立运行"的脱壳(ASProtect 虚拟化外壳不可行),
但它是"可静态分析"的完整脱壳镜像 —— SPICE 核心提取的基础。"""
import pefile
import struct

DUMP = 'tina_mem_dump.bin'   # v1: 全映像内存布局
SIM = 'unpack/tina_unpacked_max.bin'  # 更新: 合并了多分析时刻
OUT = 'tina_unpacked_static.exe'

# 用更新镜像(若某页非零则覆盖)
base = bytearray(open(DUMP, 'rb').read())
new = open(SIM, 'rb').read()
for i in range(0, len(base), 0x1000):
    old_pg = base[i:i+0x1000]
    new_pg = new[i:i+0x1000]
    if not any(old_pg) and any(new_pg):
        base[i:i+0x1000] = new_pg
print(f'合并后非零页: {sum(1 for i in range(0, len(base), 0x1000) if any(base[i:i+0x1000]))}')

pe = pefile.PE(data=bytes(base[:0x1000]), fast_load=False)  # 只解析头
print(f'ImageBase {pe.OPTIONAL_HEADER.ImageBase:#x} SizeOfImage {pe.OPTIONAL_HEADER.SizeOfImage:#x}')

# 重写节表: RawSize=VirtualSize(对齐 file align), RawPtr=VirtualAddress
data = bytearray(base)
file_align = pe.OPTIONAL_HEADER.FileAlignment or 0x200
sec_off = pe.DOS_HEADER.e_lfanew + 4 + 20 + pe.FILE_HEADER.SizeOfOptionalHeader
for idx, s in enumerate(pe.sections):
    name = s.Name.rstrip(b'\x00').decode(errors='replace')
    va = s.VirtualAddress
    vsz = s.Misc_VirtualSize
    # 新 RawSize = VirtualSize 对齐; RawPtr = VA(直接把文件当内存布局)
    rawsz = (vsz + file_align - 1) // file_align * file_align
    if va == 0:
        continue
    # PE 规范: +16 = SizeOfRawData, +20 = PointerToRawData。
    # 2026-10-17 修正: 原实现把两个字段写反(va 落到 +16、rawsz 落到 +20),
    # 导致 PE 加载器(Ghidra/IDA)映射错位(代码区错乱, Ghidra 仅识别 8456 个函数)。
    struct.pack_into('<II', data, sec_off + idx*40 + 16, rawsz, va)
    print(f'  {name:8} VA={va:#9x} VSz={vsz:#9x} -> RawPtr={va:#x} RawSz={rawsz:#x}')

# SizeOfHeaders 缩到节表末尾(头之后紧跟第一节)
pe.OPTIONAL_HEADER.SizeOfHeaders = sec_off + len(pe.sections)*40
struct.pack_into('<I', data, pe.DOS_HEADER.e_lfanew + 4 + 20 + 60, pe.OPTIONAL_HEADER.SizeOfHeaders)

open(OUT, 'wb').write(bytes(data))
print(f'[out] {OUT} ({len(data):,}B)')

# 验证: capstone 能反汇编引擎区任意点
from capstone import Cs, CS_ARCH_X86, CS_MODE_32
md = Cs(CS_ARCH_X86, CS_MODE_32)
ok = 0
for probe in (0x33f700, 0x2e7700, 0x1000, 0x100000):  # 'operating point' 附近 + 随机
    insns = list(md.disasm(bytes(data[probe:probe+32]), 0x400000+probe))
    if len(insns) >= 4:
        ok += 1
print(f'[verify] 反汇编探针 {ok}/4 通过')
