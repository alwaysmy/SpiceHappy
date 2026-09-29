#!/usr/bin/env python
"""读取 Delphi 字符串常量：给定代码里的字面量地址（指向字符数据的指针）。
Delphi AnsiString 布局: [refcnt:-12][len:-8][codesize?:-4][chars...][0]
"""
import struct
import sys

DUMP = r"D:\WorkDesigns\3_WorkTools\SpiceHappy-tina-re\re\tina_mem_dump.bin"
BASE = 0x400000
raw = open(DUMP, "rb").read()


def cstr(rva: int, n: int = 80) -> str:
    end = raw.find(b"\x00", rva, rva + n)
    return raw[rva:end].decode("latin1")


def dstr(ptr_rva: int, n: int = 120) -> str:
    """ptr_rva 处是一个 4 字节指针，指向 Delphi 字符串字符数据。"""
    if ptr_rva + 4 > len(raw):
        return "<oob>"
    p = struct.unpack_from("<I", raw, ptr_rva)[0]
    return cstr(p - BASE, n)


def dstr_len_prefixed(chars_rva: int, n: int = 200) -> str:
    """直接给字符数据 RVA，读前面的长度。"""
    if chars_rva < 8:
        return "<oob>"
    (ln,) = struct.unpack_from("<I", raw, chars_rva - 4)
    if ln > 100000:
        return f"<bad len {ln}>"
    return raw[chars_rva:chars_rva + min(ln, n)].decode("latin1")


if __name__ == "__main__":
    targets = [0x8ba7e8, 0x8ba7f4, 0x8ba800, 0x9a0e44, 0x8ba7d1]
    for t in targets:
        # 试两种解释：直接是字符数据 / 是指针
        direct = cstr(t, 60)
        ptr = dstr(t, 60)
        print(f"{t:#x}:\n  直接 cstr : {direct!r}\n  经指针    : {ptr!r}\n")
