import { describe, expect, it } from 'vitest';
import { runMonteCarlo, sampleDeviations, statsOf } from '../src/core/native/montecarlo.js';

const DIVIDER = 'V1 in 0 10\nR1 in out 1k\nR2 out 0 2k\n';
const RC = 'V1 in 0 5\nR1 in out 1k\nC1 out 0 1u\n';

describe('monte carlo: sampling and statistics', () => {
  it('is reproducible for the same seed and differs across seeds', () => {
    const v = [{ element: 'R1', tolerance: 0.01 }];
    const a = sampleDeviations(v, 10, 7, 'mc');
    const b = sampleDeviations(v, 10, 7, 'mc');
    const c = sampleDeviations(v, 10, 8, 'mc');
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
    for (const row of a) expect(Math.abs(row[0]!)).toBeLessThanOrEqual(0.01);
  });

  it('LHS fills the tolerance interval evenly', () => {
    const v = [{ element: 'R1', tolerance: 0.02 }];
    const a = sampleDeviations(v, 100, 1, 'lhs');
    const sorted = a.map((r) => r[0]!).sort((x, y) => x - y);
    expect(sorted[0]!).toBeGreaterThan(-0.02);
    expect(sorted[99]!).toBeLessThan(0.02);
    expect(sorted[50]!).toBeCloseTo(0, 1);
  });

  it('computes sample std and linear percentiles', () => {
    const s = statsOf([1, 2, 3, 4], { min: 2, max: 4 });
    expect(s.mean).toBe(2.5);
    expect(s.std).toBeCloseTo(Math.sqrt(5 / 3), 12);
    expect(s.p50).toBe(2.5);
    expect(s.p1).toBeCloseTo(1.03, 12);
    expect(s.yield).toBe(0.75);
  });
});

describe('monte carlo: native DC', () => {
  it('divider mean/std match the analytic linearization', () => {
    const result = runMonteCarlo({
      netlist: DIVIDER,
      analysis: '.op',
      variations: [
        { element: 'R1', tolerance: 0.01 },
        { element: 'R2', tolerance: 0.01 },
      ],
      runs: 4000,
      seed: 7,
      measure: { node: 'out', mode: 'final' },
      spec: { min: 6.64, max: 6.69 },
    });

    // Analytic: Vout = 10*R2/(R1+R2); σ = 0.0182 for ±1% uniform.
    expect(result.stats.mean).toBeCloseTo(20 / 3, 2);
    expect(result.stats.std).toBeCloseTo(0.0182, 2);
    expect(result.stats.yield).toBeGreaterThan(0.7);
    expect(result.stats.yield).toBeLessThan(0.9);
    expect(result.completed).toBe(4000);
    expect(result.failed).toBe(0);
  }, 60_000);

  it('normal distribution gives a tighter core than uniform', () => {
    const uniform = runMonteCarlo({
      netlist: DIVIDER,
      analysis: '.op',
      variations: [{ element: 'R1', tolerance: 0.01 }],
      runs: 1000,
      seed: 3,
      measure: { node: 'out', mode: 'final' },
    });
    const normal = runMonteCarlo({
      netlist: DIVIDER,
      analysis: '.op',
      variations: [{ element: 'R1', tolerance: 0.01, distribution: 'normal' }],
      runs: 1000,
      seed: 3,
      measure: { node: 'out', mode: 'final' },
    });
    expect(uniform.stats.std).toBeGreaterThan(normal.stats.std);
  }, 60_000);
});

describe('monte carlo: native transient and AC', () => {
  it('RC transient final value tracks R/C variations', () => {
    const result = runMonteCarlo({
      netlist: RC,
      analysis: '.tran 10u 5m UIC',
      variations: [
        { element: 'R1', tolerance: 0.01 },
        { element: 'C1', tolerance: 0.05 },
      ],
      runs: 200,
      seed: 11,
      measure: { node: 'v(out)', mode: 'final' },
      spec: { min: 4.8, max: 5 },
    });
    expect(result.stats.mean).toBeGreaterThan(4.9);
    expect(result.stats.mean).toBeLessThan(5);
    expect(result.stats.min).toBeGreaterThan(4.7);
    expect(result.stats.yield).toBeGreaterThan(0.5);
  }, 120_000);

  it('AC cutoff frequency responds to R and C tolerances', () => {
    const acNet = 'V1 in 0 AC 1\nR1 in out 1k\nC1 out 0 1u\n';
    const result = runMonteCarlo({
      netlist: acNet,
      analysis: '.ac dec 10 1 1meg',
      variations: [
        { element: 'R1', tolerance: 0.02 },
        { element: 'C1', tolerance: 0.05 },
      ],
      runs: 100,
      seed: 5,
      measure: { node: 'out', mode: 'bw3dB' },
    });
    expect(result.stats.mean).toBeGreaterThan(140);
    expect(result.stats.mean).toBeLessThan(180);
  }, 60_000);

  it('fails closed for unknown or non-multiplicative elements', () => {
    expect(() =>
      runMonteCarlo({
        netlist: DIVIDER,
        analysis: '.op',
        variations: [{ element: 'R9', tolerance: 0.01 }],
        runs: 2,
        measure: { node: 'out', mode: 'final' },
      }),
    ).toThrow(/not found/);
    expect(() =>
      runMonteCarlo({
        netlist: 'D1 a 0\nR1 a 0 1k\nV1 a 0 1\n',
        analysis: '.op',
        variations: [{ element: 'D1', tolerance: 0.01 }],
        runs: 2,
        measure: { node: 'a', mode: 'final' },
      }),
    ).toThrow(/no multiplicative value/);
  });
});

describe('LHS normal distribution (Acklam inverse CDF)', () => {
  it('LHS respects normal distribution with tighter std than uniform ±tol', () => {
    const net = 'V1 in 0 5\nR1 in out 1k\nR2 out 0 2k\n.op\n.end\n';
    const normRes = runMonteCarlo({
      netlist: net,
      analysis: '.op',
      variations: [{ element: 'R1', tolerance: 0.1, distribution: 'normal' }],
      runs: 200,
      seed: 7,
      sampling: 'lhs',
      measure: { node: 'v(out)', mode: 'final' },
    });
    const unifRes = runMonteCarlo({
      netlist: net,
      analysis: '.op',
      variations: [{ element: 'R1', tolerance: 0.1, distribution: 'uniform' }],
      runs: 200,
      seed: 7,
      sampling: 'lhs',
      measure: { node: 'v(out)', mode: 'final' },
    });
    expect(normRes.completed).toBe(200);
    expect(unifRes.completed).toBe(200);
    // Normal (tol = 3*sigma) has sigma = tol/3 vs uniform sigma = tol/sqrt(3) -> strictly smaller std
    expect(normRes.stats.std).toBeLessThan(unifRes.stats.std * 0.75);
  });
});
