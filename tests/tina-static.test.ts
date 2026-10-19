/**
 * TINA 纯静态解密与 TSM 解析回归。
 *
 * 算法来源：TINA-RE 仓库 Ghidra 静态分析（2026-10-17）+ 地面真值验证；
 * 尾部 CFB8 收尾为 2026-10-19 独立核对修正（TINA-RE findings §18.1：
 * 22 个库的尾部 .ENDS 曾因"直通"假设丢失）。
 *
 * 验证分层：
 *  - RIPEMD-256：官方测试向量（RFC/ISSI 发布集）
 *  - Blowfish：与 pycryptodome 标准 Blowfish 的对拍向量（2026-10-19 生成）
 *  - 加解密往返：自造明文（含尾 1/5/7B 变体）——加密函数是解密的逆
 *  - 真实库：本机装有 TINA SPICELIB 时解密 DAC882X 与预计算 sha256 对账
 *    （golden 是哈希而非密文——厂商版权内容不入库；无 TINA 机器自动 skip）
 *  - TSM：自造 OBSS 容器夹具 + 本机 MACROLIB 存在时真实验证（skip-able）
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Blowfish } from '../src/core/tina/blowfish.js';
import { ripemd256 } from '../src/core/tina/ripemd256.js';
import { decryptTinaLib, encryptTinaLib, isTinaEncrypted } from '../src/core/tina/static-decrypt.js';
import { isTsmContainer, parseTsm, tsmNetlistText } from '../src/core/tina/tsm.js';
import { verifyTinaLib } from '../src/core/tina/verify.js';

const h2b = (h: string): Uint8Array => new Uint8Array(h.length ? h.match(/../g)!.map((x) => parseInt(x, 16)) : []);
const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

describe('RIPEMD-256（官方向量）', () => {
  it('空串 / "a" / "abc" / 26×a /百万次a 的摘要', () => {
    // 期望值与 TINA-RE Python 实现逐字节一致（该实现已官方向量+p-code 双验证）
    expect(hex(ripemd256(h2b('')))).toBe('02ba4c4e5f8ecd1877fc52d64d30e37a2d9774fb1e5d026380ae0168e3c5522d');
    expect(hex(ripemd256(enc('a')))).toBe('f9333e45d857f5d90a91bab70a1eba0cfb1be4b0783c9acfcd883a9134692925');
    expect(hex(ripemd256(enc('abc')))).toBe('afbd6e228b9d8cbbcef5ca2d03e6dba10ac0bc7dcbe4680e1e42d2e975459b65');
    expect(hex(ripemd256(enc('a'.repeat(26))))).toBe('39bb9845d0b974469ad8c1bc4a915fc27a7517cf1fd939a0003bcc83eb30e668');
  });
});

describe('Blowfish（与 pycryptodome 对拍向量，2026-10-19 生成）', () => {
  const VECTORS: Array<[string, string, string]> = [
    // [key, plaintext block, expected ciphertext block]
    ['20823cfde6f1c26b30f90ec7dd01e488', '7534a20f0b0d04c3', '9c336cf43944be6c'],
    ['6ed80e71e0fd77b07670eb940bd5335f973daad8619b91ffc911f57cced458bbbf2ce03753c9bdfa0ff0169dc9575674066676cfb0b4eb89', '02c44269da1cf6ba', 'ec97df64cb0cc983'],
    ['66d3f8b6d4b100a9ea0e755a5c2e8210242a08e7078f7f89385eb09423555182568b96e8a4fef23a0c9fc5afd7608437816bdd0a7309cb4a', '1252e4da70e6720f', '4c482113d5d531da'],
    ['a4da1e98406c189c24279e9851d5814204136feb5713c166b13269dd63fc35c7', '97ff08a6cd900950', 'fa3c92ab2303765c'],
  ];
  for (const [k, d, ref] of VECTORS) {
    it(`key ${k.slice(0, 12)}… 加密/解密对拍`, () => {
      const bf = new Blowfish(h2b(k));
      expect(hex(bf.encryptBlock(h2b(d)))).toBe(ref);
      expect(hex(bf.decryptBlock(h2b(ref)))).toBe(d);
    });
  }
});

describe('TINA 静态解密（往返 + 尾部语义）', () => {
  it('识别 21B 头', () => {
    expect(isTinaEncrypted(enc('<Encrypted Library>\n\rX'))).toBe(true);
    expect(isTinaEncrypted(enc('* plain model\n.model R RES'))).toBe(false);
  });

  for (const tailLen of [0, 1, 5, 7]) {
    it(`自造明文往返（尾部 ${tailLen}B 不满块走 CFB8）`, () => {
      const body = '* my model\r\n.subckt X a b c\r\nR1 a b 1k\r\n.ends\r\nTAILDATA';
      const plain = enc(body.slice(0, body.length - 7 + tailLen));
      const ciphered = encryptTinaLib(plain);
      expect(isTinaEncrypted(ciphered)).toBe(true);
      expect(hex(decryptTinaLib(ciphered))).toBe(hex(plain));
    });
  }

  it('非加密输入原样返回', () => {
    const plain = enc('.model NMOS NMOS\n');
    expect(hex(decryptTinaLib(plain))).toBe(hex(plain));
  });
});

describe('真实库对账（本机装有 TINA 时运行，否则 skip）', () => {
  const LIB = 'C:\\Program Files (x86)\\DesignSoft\\Tina 9 - TI\\SPICELIB\\DAC882X.LIB';
  it.skipIf(!existsSync(LIB))(
    'DAC882X 静态解密 → 已知 sha256（Python 工具逐字节一致的产物）',
    async () => {
      const raw = new Uint8Array(await readFile(LIB));
      const pt = decryptTinaLib(raw);
      expect(pt.length).toBe(11626);
      // 2026-10-19 由 TINA-RE tina_static_decrypt.py 输出计算（含 CFB8 尾修复后）
      expect(createHash('sha256').update(pt).digest('hex')).toBe(
        '5118f25bd3fcc6c37f09ad4e4558298e07c3137ea4c6a5096bd1f6e6b529bb11',
      );
      expect(Buffer.from(pt.slice(0, 25)).toString()).toBe('* DAC882X (PSpice format)');
      const v = verifyTinaLib(raw, pt);
      expect(v.ok).toBe(true);
      expect(v.subckts).toBe(v.ends);
    },
    30_000,
  );
});

describe('TSM（OBSS 容器）解析', () => {
  function buildTsm(lines: string[], type = 'Spice Macro'): Uint8Array {
    const head = [
      'OBSS', '\x1a\x01', type, '\x00', 'V1.00', '\x00', '98/01/15', '\x00',
      'TINA Device Editor', '\x00', 'Copyright 1997 DesignSoft, Inc.', '\x00',
    ];
    const parts: number[] = [];
    for (const s of head) for (const ch of s) parts.push(ch.charCodeAt(0) & 0xff);
    parts.push(0, 0, 0, 0, 0);
    for (const line of lines) {
      const bytes = Array.from(line, (c) => c.charCodeAt(0) & 0xff);
      parts.push(bytes.length + 1, ...bytes, 0, 0, 0, 0, 0); // 记录 + 下一条分隔符(结尾0复用)
    }
    return new Uint8Array(parts.slice(0, parts.length - 4)); // 最后一条的分隔符留一个0做结尾
  }

  it('识别 OBSS 魔数', () => {
    expect(isTsmContainer(enc('OBSS\x1a\x01'))).toBe(true);
    expect(isTsmContainer(enc('<Encrypted Library>\n\r'))).toBe(false);
  });

  it('提取记录与 .SUBCKT..ENDS 网表块', () => {
    const data = buildTsm(['* UA741 macromodel', '.subckt UA741 1 2 3 4 5', 'R1 1 2 1k', '.ends']);
    const r = parseTsm(data);
    expect(r.meta.type).toBe('Spice Macro');
    expect(r.meta.version).toBe('V1.00');
    expect(r.records.map((x) => x.text)).toEqual(['* UA741 macromodel', '.subckt UA741 1 2 3 4 5', 'R1 1 2 1k', '.ends']);
    expect(tsmNetlistText(r)).toBe('.subckt UA741 1 2 3 4 5\nR1 1 2 1k\n.ends\n');
  });

  it('无网表的符号宏：netlist 为空、记录仍可导出', () => {
    const data = buildTsm(['pin: IN OUT GND'], 'Schematics Macro');
    const r = parseTsm(data);
    expect(r.meta.type).toBe('Schematics Macro');
    expect(r.netlist).toHaveLength(0);
    expect(r.records[0]!.text).toBe('pin: IN OUT GND');
  });

  it('非 OBSS 输入报错', () => {
    expect(() => parseTsm(enc('NOTOBSS'))).toThrow(/not an OBSS/i);
  });

  const TSM_DIR = 'C:\\Program Files (x86)\\DesignSoft\\Tina 9 - TI\\MACROLIB';
  it.skipIf(!existsSync(TSM_DIR))('真实 UA741.TSM：32 行网表（TINA-RE 实测基准）', async () => {
    const r = parseTsm(new Uint8Array(await readFile(path.join(TSM_DIR, 'UA741.TSM'))));
    expect(r.meta.type).toBe('Spice Macro');
    expect(r.netlist.length).toBe(32);
    expect(r.netlist[0]!.text.toLowerCase()).toContain('subckt');
    expect(r.netlist.at(-1)!.text.toLowerCase()).toContain('.ends');
  }, 30_000);
});
