import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractSpiceFromTsc, isTscBuffer } from '../src/core/tina/tsc.js';
import { readFileSync } from 'node:fs';

const FIX = path.resolve(import.meta.dirname, 'fixtures');

describe('TINA-TI .TSC extraction', () => {
  it('recognizes OBSS magic', () => {
    const buf = readFileSync(path.join(FIX, 'drv632.tsc'));
    expect(isTscBuffer(buf)).toBe(true);
  });

  it('extracts embedded PSpice macro text (VCVS)', async () => {
    const { lines } = await extractSpiceFromTsc(path.join(FIX, 'drv632.tsc'));
    const joined = lines.join('\n');
    expect(joined).toContain('.SUBCKT VCVS VP VN CP CN');
    expect(joined).toContain('E1 VP VN VALUE = {V(CP,CN)*G}');
    expect(joined).toContain('.ENDS VCVS');
  });

  it('extracts full MOSFET subcircuit bodies with device lines', async () => {
    const { lines } = await extractSpiceFromTsc(path.join(FIX, 'tps40140.tsc'));
    const joined = lines.join('\n');
    expect(joined).toMatch(/\.SUBCKT IRF7466\s+10\s+20\s+30/);
    expect(joined).toMatch(/^M1\s+1\s+2\s+3\s+3\s+DMOS/m);
    expect(joined).toContain('.MODEL DLIM D (IS=100U)');
    expect(joined).toMatch(/^\.ENDS\b/m);
  });
});
