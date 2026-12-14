import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { evaluateNativeGate, pairedTiming, parseBenchMode } from '../scripts/bench-native-gates.js';
import { commonSpeedRows, summarizeSpeed, timingStats } from '../bench/solver-comparison/timing.mjs';
import type { SimComparison, SimRunResult } from '../src/core/sim/contract.js';
import type { MetricComparison } from '../src/core/validate/compare.js';

function run(solver: 'native' | 'ngspice', options: Partial<SimRunResult> = {}): SimRunResult {
  return {
    solver, solverVersion: 'test', analysisId: 'tran:1', analysisType: 'tran', analysis: '.tran 1u 1m',
    origin: 'inline', ok: true, durationMs: solver === 'native' ? 5 : 30, exitCode: 0, timedOut: false,
    warnings: [], ...options,
  };
}
const native = [run('native')];
const ref = [run('ngspice')];
const voltages = { kind: 'voltage-outputs' as const, vars: ['v(out)'], maxDiffPct: 2 };
const all = { kind: 'all-metrics' as const };

function voltage(metric: string, options: Partial<MetricComparison> = {}): MetricComparison {
  return {
    plot: 'Transient Analysis', variable: 'v(out)', metric, ref: 5, other: 5.01, diff: 0.1996,
    absDiff: 0.01, tolerance: 'fixture', verdict: 'pass', ...options,
  };
}

function comparison(metrics: MetricComparison[], options: Partial<SimComparison> = {}): SimComparison {
  return { solver: 'native', analysisId: 'tran:1', verdict: 'pass', metrics, onlyInRef: [], onlyInOther: [], ...options };
}

const outputMetrics = () => ['mean', 'rms', 'final'].map((m) => voltage(m));

describe('native accuracy gate', () => {
  it('makes native-only and reference selection explicit', () => {
    expect(parseBenchMode([], undefined)).toEqual({ nativeOnly: false, reference: undefined });
    expect(parseBenchMode(['--ref=ltspice'], 'ngspice')).toEqual({ nativeOnly: false, reference: 'ltspice' });
    expect(parseBenchMode(['--native-only'], 'ngspice')).toEqual({ nativeOnly: true, reference: undefined });
    expect(() => parseBenchMode(['--ref=qspice'], undefined)).toThrow();
    expect(() => parseBenchMode(['--native-only', '--ref=ltspice'], undefined)).toThrow();
  });

  it('never treats missing/failing references as accuracy pass, or native-only as verified', () => {
    expect(evaluateNativeGate(native, [], [], all, false)).toMatchObject({ kind: 'fail', detail: expect.stringContaining('reference') });
    expect(evaluateNativeGate(native, [run('ngspice', { ok: false })], [], all, false).kind).toBe('fail');
    expect(evaluateNativeGate(native, [], [], all, true).kind).toBe('native-only');
    expect(evaluateNativeGate([], [], [], all, true).kind).toBe('fail');
    expect(evaluateNativeGate(native, [], [], { kind: 'convergence-only' }, false).kind).toBe('convergence-only');
  });

  it('requires all matching analysis IDs rather than accepting a single available comparison', () => {
    expect(evaluateNativeGate(native, [run('ngspice', { analysisId: 'tran:2' })], [comparison(outputMetrics())], all, false).kind).toBe('fail');
    expect(evaluateNativeGate(native, ref, [comparison([], { verdict: 'not_comparable' })], all, false).kind).toBe('fail');
    expect(evaluateNativeGate(native, ref, [comparison([])], all, false).kind).toBe('fail');
    expect(evaluateNativeGate(native, ref, [comparison(outputMetrics()), comparison(outputMetrics())], all, false).detail).toContain('duplicate');
    expect(evaluateNativeGate(native, ref, [comparison(outputMetrics(), { solver: 'ngspice' })], all, false).kind).toBe('fail');
    expect(evaluateNativeGate(native, ref, [comparison([voltage('mean'), voltage('rms', { verdict: 'fail' })])], all, false).kind).toBe('fail');
    const op = { analysisId: 'op:1', analysisType: 'op' as const, analysis: '.op' };
    expect(evaluateNativeGate([...native, run('native', op)], [...ref, run('ngspice', op)], [comparison(outputMetrics())], voltages, false).kind).toBe('fail');
  });

  it('checks every selected voltage metric using actual V and reference-scaled tolerance', () => {
    expect(evaluateNativeGate(native, ref, [comparison(outputMetrics())], voltages, false).kind).toBe('verified');
    expect(evaluateNativeGate(native, ref, [comparison([voltage('rms')])], voltages, false).kind).toBe('fail');
    expect(evaluateNativeGate(native, ref, [comparison(outputMetrics())], { ...voltages, vars: ['v(out)', 'v(out2)'] }, false).kind).toBe('fail');
    const invalid = [voltage('mean'), voltage('rms', { ref: NaN }), voltage('final')];
    expect(evaluateNativeGate(native, ref, [comparison(invalid)], voltages, false).kind).toBe('fail');
    // Legacy comparator .diff here expressed volts rather than percent: 0.01 <= 2 did not mean 1 mV vs 11 mV passed.
    const largeNearZeroError = [voltage('mean', { ref: 0.001, other: 0.011, diff: 0.01 }), voltage('rms'), voltage('final')];
    expect(evaluateNativeGate(native, ref, [comparison(largeNearZeroError)], voltages, false)).toMatchObject({
      kind: 'fail', detail: expect.stringContaining('1.000e-2 V > 1.000e-4 V'),
    });
    const underFloor = [voltage('mean', { ref: 0, other: 99e-6, verdict: 'fail' }), voltage('rms'), voltage('final')];
    expect(evaluateNativeGate(native, ref, [comparison(underFloor)], voltages, false).kind).toBe('verified');
  });

  it('rejects nonfinite/missing analytical OP results', () => {
    const check = { kind: 'analytical-op' as const, variable: 'v(out)', expected: 2.5, tolPct: 0.05 };
    const analytical = (value: number) => run('native', { analysisId: 'op:1', analysisType: 'op', analysis: '.op', metrics: {
      plots: [{
        plotname: 'Operating Point', kind: 'op',
        variables: { 'v(out)': { kind: 'op', min: value, max: value, final: value, mean: value, rms: value, riseTime1090: null } },
      }],
    } });
    expect(evaluateNativeGate([analytical(2.5)], [], [], check, false).kind).toBe('verified');
    expect(evaluateNativeGate([analytical(NaN)], [], [], check, false).kind).toBe('fail');
    expect(evaluateNativeGate([analytical(2.55)], [], [], check, false).kind).toBe('fail');
    expect(evaluateNativeGate(native, [], [], check, false).kind).toBe('fail');
  });

  it('reports a speedup only when both matched runs are valid and above timing resolution', () => {
    expect(pairedTiming(native, ref)).toEqual({ nativeMs: 5, referenceMs: 30, speedup: 6 });
    for (const options of [{ ok: false }, { timedOut: true }, { durationMs: 0 }, { durationMs: Infinity },
      { durationMs: -2 }, { analysisId: 'tran:2' }, { analysis: '.tran 2u 1m' }]) {
      expect(pairedTiming([run('native', options)], ref)).toBeNull();
    }
    expect(pairedTiming(native, [])).toBeNull();
    expect(pairedTiming([...native, ...native], [...ref, ...ref])).toBeNull();
  });

  it('rejects a mixed zero-plus-positive measurement rather than computing a multi-analysis speedup', () => {
    const op = { analysisId: 'op:1', analysisType: 'op' as const, analysis: '.op' };
    expect(pairedTiming([...native, run('native', op)], [...ref, run('ngspice', op)])).not.toBeNull();
    expect(pairedTiming([...native, run('native', { ...op, durationMs: 0 })], [...ref, run('ngspice', op)])).toBeNull();
    expect(pairedTiming([...native, run('native', op)], [...ref, run('ngspice', { ...op, durationMs: 0 })])).toBeNull();
  });
});

describe('solver comparison successful-sample timing', () => {
  it('rebuilds legacy primary timing from successful samples and requires common successful cases', () => {
    const cases = [
      { circuit: 'good', solver: 'native', attempts: 3, okRuns: 3, samples: [0.1, 0.3, 0.2] },
      { circuit: 'good', solver: 'ngspice', attempts: 3, okRuns: 3, samples: [3, 3, 3] },
      { circuit: 'mixed', solver: 'native', attempts: 3, okRuns: 2, samples: [0.01, 40, 50] },
      { circuit: 'mixed', solver: 'ngspice', attempts: 3, okRuns: 3, samples: [3, 3, 3] },
      { circuit: 'bad', solver: 'native', attempts: 3, okRuns: 0, samples: [0.01, 0.02, 0.03] },
    ];
    const speed = cases.map((r) => ({ ...r, layer: 'end-to-end', analysis: 'tran' }));
    const rawRuns = speed.flatMap((r) => r.samples.map((ms, index) => ({
      circuit: r.circuit, solver: r.solver, ms, index, ok: index >= r.attempts - r.okRuns,
    })));
    const rows = summarizeSpeed({ speed, rawRuns });
    expect(rows.map((r: { medianMs: number | null }) => r.medianMs)).toEqual([0.2, 3, 45, 3, null]);
    expect(commonSpeedRows(rows, ['native', 'ngspice']).map((r: { circuit: string }) => r.circuit)).toEqual(['good', 'good']);
    expect(summarizeSpeed({ speed })[2].medianMs).toBeNull();
    expect(timingStats([null, Infinity, -1])).toEqual({ medianMs: null, minMs: null, sampleCount: 0 });
  });

  it('recomputes the published native median on the immutable archive (two fail-fast cases are excluded)', () => {
    const data = JSON.parse(readFileSync(new URL('../bench/solver-comparison/results.json', import.meta.url), 'utf8'));
    const rows = summarizeSpeed(data);
    const common = commonSpeedRows(rows, ['ltspice', 'ngspice', 'native']);
    const nativeRows = common.filter((r: { solver: string }) => r.solver === 'native');
    expect(nativeRows).toHaveLength(13);
    expect(timingStats(nativeRows.map((r: { medianMs: number | null }) => r.medianMs)).medianMs).toBe(8.418);
    expect(rows.find((r: { circuit: string; solver: string }) => r.circuit === 'mos_inverter' && r.solver === 'native').medianMs).toBeNull();
  });
});
