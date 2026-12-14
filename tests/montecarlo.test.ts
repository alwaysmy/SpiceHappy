import { copyFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mcCommand } from '../src/cli/mc.js';
import { timeWeightedMoments } from '../src/core/measure/measure.js';
import { runNativeAnalysis } from '../src/core/native/analyze.js';
import { loadNativeBackend } from '../src/core/native/backend.js';
import {
  runMonteCarlo, runMonteCarloParallel, runMonteCarloPreSampled, sampleDeviations, statsOf, type McRequest,
} from '../src/core/native/montecarlo.js';
import { DenseSolver } from '../src/core/sim/sparse-solver.js';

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

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'spicehappy-mc-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const RAMP = '* ramp\nV1 out 0 PWL(0 0 3m 0 4m 1)\nR1 out 0 1k\n.end\n';
const HALF_DIVIDER = '* divider\nV1 in 0 5\nR1 in out 1k\nR2 out 0 1k\n.end\n';
const RC_WITH_IC = '* RC\nV1 in 0 5\nR1 in out 1k\nC1 out 0 1u\n.ic V(out)=0\n.end\n';
const dividerRequest: McRequest = {
  netlist: HALF_DIVIDER, analysis: '.op', runs: 81, sampling: 'lhs', seed: 12345,
  variations: [{ element: 'R1', tolerance: 0.05, distribution: 'normal' }],
  measure: { node: 'out', mode: 'final' }, spec: { min: 2.48, max: 2.52 },
};
const zero = { ...dividerRequest, variations: [{ element: 'R1', tolerance: 0 }] };

describe('native MC: same scalar contract as a single analysis', () => {
  it('uses time intervals rather than sample count, including uneven steps and one-point traces', () => {
    const m = timeWeightedMoments(Float64Array.of(0, 0.1, 2), Float64Array.of(0, 1, 1));
    expect(m.mean).toBeCloseTo(0.975, 14);
    expect(m.rms).toBeCloseTo(Math.sqrt(0.975), 14);
    expect(timeWeightedMoments(Float64Array.of(1), Float64Array.of(-3))).toEqual({ mean: -3, rms: 3 });
  });

  it.each(['mean', 'rms'] as const)('preserves PWL %s and spec yield with zero variation', (mode) => {
    const analysis = '.tran 1m 4m';
    const measure = { node: 'v(out)', mode };
    const expected = mode === 'mean' ? 0.125 : Math.sqrt(0.125);
    const result = runMonteCarlo({ ...zero, netlist: RAMP, analysis, measure, spec: { max: mode === 'mean' ? 0.15 : 0.4 } });
    expect(result.samples).toEqual(Array(zero.runs).fill(expected));
    expect(result.yield).toBe(1);
    const metrics = runNativeAnalysis(RAMP, analysis).metrics.plots[0]!.variables['v(out)']!;
    expect(metrics).toMatchObject({ [mode]: expected });
  });

  it('uses the actual tstart/tmax output window on both threads', async () => {
    const req = { ...zero, netlist: RAMP, analysis: '.tran 1m 4m 2m 0.5m', measure: { node: 'out', mode: 'mean' as const } };
    const one = runMonteCarlo(req);
    expect(one.samples[0]).toBeCloseTo(0.25, 14);
    const two = await runMonteCarloParallel(req, { workers: 2 });
    expect(two.workersUsed).toBe(2);
    expect(two.samples).toEqual(one.samples);
  });

  it('rejects .ic i(L) without UIC before sampling or dispatch', async () => {
      const netlist = '* RL\nV1 in 0 5\nR1 in out 1k\nL1 out 0 1m\n.ic I(L1)=0\n.end\n';
      const req = { ...zero, netlist, analysis: '.tran 10u 1m' };
      const error = /\.ic i\(L\) requires UIC/;
      expect(() => runNativeAnalysis(netlist, req.analysis)).toThrow(error);
      expect(() => runMonteCarlo(req)).toThrow(error);
      expect(() => runMonteCarloPreSampled({ ...req, devs: [[0]] })).toThrow(error);
      await expect(runMonteCarloParallel(req, { workers: 2 })).rejects.toThrow(error);
    },
  );

  it('honors .ic with UIC, with one warning per ignored directive rather than one per sample', () => {
    const netlist = RC_WITH_IC.replace('.end', '.nodeset V(out)=1\n.end');
    const analysis = '.tran 10u 1m UIC';
    const result = runMonteCarlo({ ...zero, netlist, analysis });
    expect(result.samples[0]).toBeCloseTo(3.16052660653, 9);
    expect(result.warnings).toEqual(runNativeAnalysis(netlist, analysis).warnings);
    expect(runMonteCarlo({ ...zero, netlist: RC_WITH_IC }).warnings).toEqual(runNativeAnalysis(RC_WITH_IC, '.op').warnings);
  });
});

describe('native MC: worker contract', () => {
  it('expands relative .include once, with bit-identical samples, order and yield', async () => {
    const baseDir = tempDir();
    writeFileSync(join(baseDir, 'part.lib'), '* part\nR2 out 0 1k\n');
    const netlist = HALF_DIVIDER.replace('R2 out 0 1k', '.include part.lib');
    const req = { ...dividerRequest, netlist, nativeOptions: { baseDir } };
    const expected = runMonteCarlo(dividerRequest);
    const one = runMonteCarlo(req);
    const pending = runMonteCarloParallel(req, { workers: 2 });
    // Detached workers must not read an updated include after the batch was submitted.
    writeFileSync(join(baseDir, 'part.lib'), '* part\nR2 out 0 2k\n');
    const two = await pending;
    expect(two.workersUsed).toBe(2);
    expect(one.samples).toEqual(expected.samples);
    expect(two.samples).toEqual(expected.samples);
    expect(two.stats).toEqual(expected.stats);
    expect(two.yield).toBe(expected.yield);
    const file = join(baseDir, 'input.cir');
    writeFileSync(file, netlist);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await mcCommand(file, { mc: 'R1:0', runs: '1', json: true });
    expect(JSON.parse(log.mock.calls[0]![0]).samples[0]).toBeCloseTo(10 / 3, 14);
  });

  it('does not drop an explicit Newton limit', async () => {
    const req = { ...dividerRequest, nativeOptions: { maxNewtonIterations: 0 } };
    expect(() => runMonteCarlo(req)).toThrow(/DC Newton did not converge/);
    await expect(runMonteCarloParallel(req, { workers: 2 })).rejects.toThrow(/DC Newton did not converge/);
  });

  it('retains non-cloneable custom factories on the calling thread', async () => {
    const createRealSolver = vi.fn(() => new DenseSolver());
    const r = await runMonteCarloParallel({ ...dividerRequest, nativeOptions: { createRealSolver } }, { workers: 2 });
    expect(r.workersUsed).toBe(1);
    expect(createRealSolver).toHaveBeenCalled();
    expect(r.warnings.join(' ')).toMatch(/custom solver factories/);
  });

  it('restores the selected WASM backend or rejects the batch if a worker cannot load it', async () => {
    const dist = tempDir();
    for (const file of ['sparse_solver.mjs', 'sparse_solver.wasm']) {
      copyFileSync(resolve(import.meta.dirname, '..', 'wasm', 'dist', file), join(dist, file));
    }
    vi.stubEnv('SPICEHAPPY_WASM_DIST', dist);
    vi.stubEnv('SPICEHAPPY_DISABLE_WASM', '0');
    const backend = await loadNativeBackend();
    expect(backend.warning).toBeUndefined();
    const req = { ...dividerRequest, nativeOptions: { ...backend.options, denseFastThreshold: 0 } };
    vi.stubEnv('SPICEHAPPY_DISABLE_WASM', '1'); // ambient changes must not override the selected backend
    const one = runMonteCarlo(req);
    const two = await runMonteCarloParallel(req, { workers: 2 });
    expect(two.workersUsed).toBe(2);
    expect(two.samples).toEqual(one.samples);
    renameSync(join(dist, 'sparse_solver.mjs'), join(dist, 'unavailable.mjs'));
    await expect(runMonteCarloParallel(req, { workers: 2 })).rejects.toThrow(/MC worker failed to initialize.*WASM/);
    backend.dispose();
  }, 15_000);
});
