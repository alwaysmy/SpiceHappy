import { describe, expect, it } from 'vitest';
import { detectHspiceDialect } from '../src/core/compat/hspice.js';

describe('HSPICE dialect detection', () => {
  it('flags .lib corner selection as high confidence', () => {
    const r = detectHspiceDialect(".lib 'models.lib' tt\nM1 1 2 3 4 MODN");
    expect(r.isHspice).toBe(true);
    expect(r.confidence).toBe('high');
    expect(r.suggestedCorner).toBe('tt');
  });

  it('flags AGAUSS monte-carlo distribution', () => {
    const r = detectHspiceDialect('.model res R RSH=1k AGAUSS=1 0.1');
    expect(r.isHspice).toBe(true);
  });

  it('flags .ALTER re-run directive', () => {
    const r = detectHspiceDialect('.ALTER\n.WIDTH OUT=80');
    expect(r.confidence).toBe('high');
  });

  it('plain LTspice netlist is not flagged', () => {
    const r = detectHspiceDialect(
      'Vin in 0 DC 1\nX1 in out vcc vee BUF634A\n.include BUF634A.lib\n.tran 0 1m\n.end',
    );
    expect(r.isHspice).toBe(false);
  });
});
