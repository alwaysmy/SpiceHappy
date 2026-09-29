#!/usr/bin/env python
"""PE 侦察：对比磁盘 tina.exe 与内存 dump 的节表/熵/导入表，识别壳与 dump 可用性。"""
import pefile
import math
import collections
import sys

DISK = r"C:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe"
DUMP = r"D:\WorkDesigns\3_WorkTools\SpiceHappy-tina-re\re\tina_mem_dump.bin"


def entropy(data: bytes) -> float:
    if not data:
        return 0.0
    counts = collections.Counter(data)
    n = len(data)
    return -sum((c / n) * math.log2(c / n) for c in counts.values())


def section_table(pe, label):
    print(f"\n=== {label} ===")
    print(f"ImageBase {pe.OPTIONAL_HEADER.ImageBase:#x}  "
          f"EP {pe.OPTIONAL_HEADER.AddressOfEntryPoint:#x}  "
          f"SizeOfImage {pe.OPTIONAL_HEADER.SizeOfImage:#x}")
    print(f"{'name':9} {'VAddr':>9} {'VSize':>9} {'RawPtr':>9} {'RawSize':>9} {'entropy':>7} flags")
    for s in pe.sections:
        name = s.Name.rstrip(b"\x00").decode(errors="replace")
        ent = entropy(s.get_data()) if s.SizeOfRawData else 0
        flags = "".join([
            "r" if s.Characteristics & 0x40000000 else "-",
            "w" if s.Characteristics & 0x80000000 else "-",
            "x" if s.Characteristics & 0x20000000 else "-",
        ])
        print(f"{name:9} {s.VirtualAddress:#9x} {s.Misc_VirtualSize:#9x} "
              f"{s.PointerToRawData:#9x} {s.SizeOfRawData:#9x} {ent:7.2f} {flags}")


def imports_summary(pe, label, limit=12):
    print(f"\n--- {label} 导入表 ---")
    try:
        entries = list(pe.DIRECTORY_ENTRY_IMPORT)
        print(f"{len(entries)} 个 DLL")
        for e in entries[:limit]:
            print(f"  {e.dll.decode()}: {len(e.imports)} 符号")
        if len(entries) > limit:
            print(f"  ... 其余 {len(entries) - limit} 个略")
    except AttributeError:
        print("  （无导入表）")


print("################ 磁盘 tina.exe ################")
pe_disk = pefile.PE(DISK, fast_load=False)
section_table(pe_disk, f"磁盘 (文件大小 {__import__('os').path.getsize(DISK):,} B)")
imports_summary(pe_disk, "磁盘")

print("\n\n################ 内存 dump ################")
raw = open(DUMP, "rb").read()
print(f"dump 总长 {len(raw):,} B")
# dump 里是否带 'MZ' 头
mz = raw.find(b"MZ")
print(f"'MZ' 首现偏移 {mz:#x}")
pe_dump = pefile.PE(data=raw, fast_load=False)
section_table(pe_dump, "dump 视图（按内存布局解释）")
imports_summary(pe_dump, "dump")
