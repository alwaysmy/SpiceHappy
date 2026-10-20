/**
 * Native `.four` (Fourier) post-processing (v0.13).
 *
 * No solver-side FFT: `.four` is evaluated on the last full transient period of
 * the native raw waveform. It is intentionally exposed as measurements
 * (`four(v(out))_h1`, `_dc`, `_thd`, ...) rather than pretending the engine has
 * an FFT analysis card.
 */
import { describe, expect, it } from 'vitest';
import { parseNativeNetlist } from '../src/core/native/netlist.js';
import { runNativeAnalysisOn } from '../src/core/native/analyze.js';

const NET = `* four test
V1 out 0 SIN(0 1 1k)
R1 out 0 1k
.tran 1u 3m
.four 1k v(out)
.end
`;

describe('native .four Fourier post-processing', () => {
  it('reports the fundamental and a small THD for a pure sine', () => {
    const result = runNativeAnalysisOn(parseNativeNetlist(NET), '.tran 1u 3m');
    const values = Object.fromEntries(result.measurements.map((m) => [m.name, m.value]));
    expect(values['four(v(out))_h1']).toBeCloseTo(1, 2);
    expect(values['four(v(out))_thd']).toBeLessThan(0.01);
    expect(Math.abs(values['four(v(out))_dc']!)).toBeLessThan(0.01);
  });

  it('ignores .four on non-transient analyses with a visible warning', () => {
    const result = runNativeAnalysisOn(parseNativeNetlist(NET), '.op');
    expect(result.measurements.filter((m) => m.name.startsWith('four('))).toEqual([]);
    expect(result.warnings.join('\n')).toMatch(/\.four ignored: only transient/);
  });
});
