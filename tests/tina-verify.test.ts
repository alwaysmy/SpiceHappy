/**
 * TINA 解密产物结构校验（verify.ts）回归。
 *
 * 背景（2026-10-20）：旧实现只校验"长度 + SUBCKT/ENDS 配平"，
 * 错误密钥/同长度乱码可以 `ok=true`（长度碰巧相等、0 个 SUBCKT 也配平 0=0）。
 * 现增强为：加密输入解出 0 个 `.SUBCKT`、或整体可打印率 < 95% → 硬错误。
 * 阈值依据：388 个真实加密库实测最低 0.9943（TPS40055_TRANS 0.777 为 known
 * exception），错误密钥/随机密文约 0.4~0.6；明文输入（无加密头）不做 0-SUBCKT 判定。
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { decryptTinaLib, encryptTinaLib, TINA_ENCRYPTED_HEADER } from '../src/core/tina/static-decrypt.js';
import { TINA_MIN_PRINTABLE_RATIO, verifyTinaLib } from '../src/core/tina/verify.js';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

/** 构造"同长度错误密钥/乱码密文"：正确 21B 头 + 确定性伪随机密文。 */
function garbledCiphertext(bodyBytes: number): Uint8Array {
  const out = new Uint8Array(TINA_ENCRYPTED_HEADER.length + bodyBytes);
  out.set(TINA_ENCRYPTED_HEADER);
  for (let i = 0; i < bodyBytes; i++) out[TINA_ENCRYPTED_HEADER.length + i] = (i * 97 + 13) & 0xff;
  return out;
}

describe('TINA 解密产物结构校验', () => {
  it('长度正确 + SUBCKT/ENDS 配平 → ok', () => {
    const plain = enc('* model\n.subckt X 1 2\nR1 1 2 1k\n.ends\n');
    const v = verifyTinaLib(encryptTinaLib(plain), plain);
    expect(v.ok).toBe(true);
    expect(v.reasons).toEqual([]);
    expect(v.subckts).toBe(1);
    expect(v.ends).toBe(1);
    expect(v.bytes).toBe(plain.length);
    expect(v.expectedBytes).toBe(plain.length);
    expect(v.printableRatio).toBe(1);
    expect(v.encrypted).toBe(true);
  });

  it('错误密钥（同长度乱码）：长度/配平都能过，必须被强信号拦下', () => {
    // 长度校验：解密长度 == raw.length-21 == expectedBytes；配平：0/0 也"配平"。
    // 旧实现因此 ok=true；现在必须 fail 且给出 .SUBCKT/可打印率理由。
    const garbled = garbledCiphertext(256);
    const plain = decryptTinaLib(garbled);
    const v = verifyTinaLib(garbled, plain);
    expect(v.ok).toBe(false);
    // 证明不是旧规则抓到的：长度与配平均通过
    expect(v.reasons.some((r) => /length|mismatch/.test(r))).toBe(false);
    expect(v.reasons.some((r) => /no \.SUBCKT/.test(r))).toBe(true);
    expect(v.reasons.some((r) => /printable ratio/.test(r))).toBe(true);
    expect(v.printableRatio).toBeLessThan(TINA_MIN_PRINTABLE_RATIO);
  });

  it('解密长度不符（截断）→ 硬错误', () => {
    const plain = enc('* model\n.subckt X 1 2\nR1 1 2 1k\n.ends\n');
    const v = verifyTinaLib(encryptTinaLib(plain), plain.slice(0, -1));
    expect(v.ok).toBe(false);
    expect(v.reasons.some((r) => r.includes('length'))).toBe(true);
  });

  it('加密解出 0 个 .SUBCKT（可打印但无子电路）→ 硬错误', () => {
    const plain = enc('* no subckt here\nR1 1 2 1k\n.model R RES\n');
    const v = verifyTinaLib(encryptTinaLib(plain), plain);
    expect(v.ok).toBe(false);
    expect(v.subckts).toBe(0);
    expect(v.reasons.some((r) => /no \.SUBCKT/.test(r))).toBe(true);
  });

  it('明文输入 0 个 .SUBCKT 不误杀（SPICELIB 纯 .MODEL 清单类文件）', () => {
    // 实测 Diodes_ON.LIB：261B、明文、0 subckt、ratio=1 —— 合法输入。
    const plain = enc('*   Diode SPICE Library file\n.MODEL MBRM120L D(IS=1.52E-8 N=0.638)\n');
    const v = verifyTinaLib(plain, plain);
    expect(v.ok).toBe(true);
    expect(v.encrypted).toBe(false);
    expect(v.subckts).toBe(0);
  });

  it('加密产物可打印率过低（单个 subckt 但整段乱码）→ 硬错误', () => {
    const head = '*.subckt X 1 2\n.ends\n';
    const junk = '\x00\x01\x02\x03'.repeat(400);
    const plain = enc(head + junk);
    const v = verifyTinaLib(encryptTinaLib(plain), plain);
    expect(v.ok).toBe(false);
    expect(v.printableRatio).toBeLessThan(TINA_MIN_PRINTABLE_RATIO);
    expect(v.reasons.some((r) => /printable ratio/.test(r))).toBe(true);
  });

  it('.SUBCKT 与 .ENDS 不配平 → 硬错误', () => {
    const raw = enc('* model\n.subckt X 1 2\nR1 1 2 1k\n');
    const v = verifyTinaLib(raw, raw);
    expect(v.ok).toBe(false);
    expect(v.reasons.some((r) => r.includes('mismatch'))).toBe(true);
  });

  it('单行非文本字符过多但整体可打印率达标 → 警告但不算失败', () => {
    const filler = Array.from({ length: 40 }, (_, i) => `R${i} 1 2 1k`).join('\n');
    // 约 500+ 字符里 20 个 NUL：单行触发 warning，整体 ratio ≈ 0.97 > 0.95
    const raw = enc(`* model\n.subckt X 1 2\n${filler}\n${'\x00'.repeat(20)}\n.ends\n`);
    const v = verifyTinaLib(raw, raw);
    expect(v.ok).toBe(true);
    expect(v.warnings.length).toBe(1);
    expect(v.badLines[0]!.bad).toBeGreaterThan(8);
    expect(v.printableRatio).toBeGreaterThanOrEqual(TINA_MIN_PRINTABLE_RATIO);
  });

  it('无点号的顶层 SUBCKT 也计入配平', () => {
    const raw = enc('SUBCKT X 1 2\nR1 1 2 1k\n.ENDS\n');
    const v = verifyTinaLib(raw, raw);
    expect(v.ok).toBe(true);
    expect(v.subckts).toBe(1);
    expect(v.ends).toBe(1);
  });
});

describe('真实库：DAC882X 必须保持 ok（本机装有 TINA 时运行，否则 skip）', () => {
  // 本机实测安装位 D:\，配置 known-path 只列 C:\；测试按候选路径找，避免依赖 env。
  const TINA_ROOTS = [
    'C:\\Program Files (x86)\\DesignSoft\\Tina 9 - TI',
    'C:\\Program Files\\DesignSoft\\Tina 9 - TI',
    'D:\\Program Files (x86)\\DesignSoft\\Tina 9 - TI',
    'D:\\Program Files\\DesignSoft\\Tina 9 - TI',
  ];
  const libDir = TINA_ROOTS.map((r) => `${r}\\SPICELIB`).find((p) => existsSync(p));
  const LIB = libDir ? `${libDir}\\DAC882X.LIB` : '';
  it.skipIf(!LIB || !existsSync(LIB))(
    'DAC882X（11626B / 8 SUBCKT）解码后 ok，强信号不误杀',
    async () => {
      const raw = new Uint8Array(await readFile(LIB));
      const { decryptTinaLib } = await import('../src/core/tina/static-decrypt.js');
      const plain = decryptTinaLib(raw);
      const v = verifyTinaLib(raw, plain);
      expect(v.ok).toBe(true);
      expect(v.bytes).toBe(11626);
      expect(v.subckts).toBe(8);
      expect(v.ends).toBe(8);
      expect(v.printableRatio).toBeGreaterThan(0.99);
      expect(v.reasons).toEqual([]);
    },
    30_000,
  );
});
