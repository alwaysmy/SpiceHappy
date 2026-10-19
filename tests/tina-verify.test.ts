import { describe, expect, it } from 'vitest';
import { encryptTinaLib } from '../src/core/tina/static-decrypt.js';
import { verifyTinaLib } from '../src/core/tina/verify.js';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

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
  });

  it('解密长度不符 → 硬错误', () => {
    const plain = enc('* model\n.subckt X 1 2\nR1 1 2 1k\n.ends\n');
    const v = verifyTinaLib(encryptTinaLib(plain), plain.slice(0, -1));
    expect(v.ok).toBe(false);
    expect(v.reasons.some((r) => r.includes('length'))).toBe(true);
  });

  it('.SUBCKT 与 .ENDS 不配平 → 硬错误', () => {
    const raw = enc('* model\n.subckt X 1 2\nR1 1 2 1k\n');
    const v = verifyTinaLib(raw, raw);
    expect(v.ok).toBe(false);
    expect(v.reasons.some((r) => r.includes('mismatch'))).toBe(true);
  });

  it('单行非文本字符过多 → 警告但不算失败', () => {
    const raw = enc('* model\n.subckt X 1 2\nR1 1 2 1k\n.ends\n' + '\x00'.repeat(20) + '\n');
    const v = verifyTinaLib(raw, raw);
    expect(v.ok).toBe(true);
    expect(v.warnings.length).toBe(1);
    expect(v.badLines[0]!.bad).toBeGreaterThan(8);
  });

  it('无点号的顶层 SUBCKT 也计入配平', () => {
    const raw = enc('SUBCKT X 1 2\nR1 1 2 1k\n.ENDS\n');
    const v = verifyTinaLib(raw, raw);
    expect(v.ok).toBe(true);
    expect(v.subckts).toBe(1);
    expect(v.ends).toBe(1);
  });
});
