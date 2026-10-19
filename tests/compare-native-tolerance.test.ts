/**
 * 审计 P1-2 / P1-3 回归：native（固定步长）的初值与近零量容差。
 *
 * 修复前（2026-10-19 v0.2.0 审计实测）：
 *  - `.tran … UIC` 的 t=0 采样是全零状态：5 V 源节点 `v(in)[0]=0`，
 *    `v(in).min` 0 vs 5、`i(v1).max` 0 vs -3.4e-5 → RC UIC 比较 verdict=fail；
 *  - 比较器对近零量用 1e-6 绝对下限：整流案例 `v(in).mean` native≈0 vs ngspice 1.4e-6
 *    → fail（固定步长积分误差量级本就在 1e-4）。
 *
 * 契约：native 参与的比较启用专用容差档（valueAbs 1e-4 + 近零量用 series scale），
 * 外部求解器之间的比较保持 DEFAULT_TOLERANCES 不变；比较失败必须出现在顶层 warnings。
 */
import { describe, expect, it } from 'vitest';
import type { RealVarMetrics, SolverMetrics } from '../src/core/validate/metrics.js';
import { compareSolverMetrics, DEFAULT_TOLERANCES } from '../src/core/validate/compare.js';
import { comparisonWarnings, simulate } from '../src/core/sim/execute.js';
import type { SimResult } from '../src/core/sim/contract.js';
import { SOLVERS } from '../src/solvers/registry.js';
import type { SpiceHappyConfig } from '../src/config.js';

function realVar(final: number, min: number, max: number): RealVarMetrics {
  return { kind: 'tran', min, max, final, mean: (min + max) / 2, rms: Math.max(Math.abs(min), Math.abs(max)), riseTime1090: null };
}

function tranMetrics(vars: Record<string, RealVarMetrics>): SolverMetrics {
  return { plots: [{ plotname: 'Transient Analysis', kind: 'tran', variables: vars }] };
}

describe('native near-zero tolerance profile', () => {
  // 整流器 v(in)：正弦源均值应为 0，native 固定步长给出 ~1e-6 的积分残差。
  const ref = tranMetrics({ 'v(in)': realVar(-2.1e-14, -5, 5) });
  const other = tranMetrics({ 'v(in)': { ...realVar(1.4e-6, -5.0, 5.0), mean: 1.395e-6 } });

  it('native vs external: near-zero mean passes via series scale', () => {
    const cmp = compareSolverMetrics('native', 'ngspice', ref, other);
    expect(cmp.verdict).toBe('pass');
    const mean = cmp.metrics.find((m) => m.metric === 'mean')!;
    expect(mean.verdict).toBe('pass');
    expect(mean.tolerance).toMatch(/series/);
  });

  it('external vs external: the same numbers still fail (external comparisons are not relaxed)', () => {
    const cmp = compareSolverMetrics('ltspice', 'ngspice', ref, other);
    expect(cmp.verdict).toBe('fail');
    expect(cmp.metrics.find((m) => m.metric === 'mean')!.verdict).toBe('fail');
  });

  it('native profile can be disabled explicitly', () => {
    const cmp = compareSolverMetrics('native', 'ngspice', ref, other, DEFAULT_TOLERANCES, { nativeTolerance: false });
    expect(cmp.verdict).toBe('fail');
  });

  it('a genuinely wrong near-zero mean still fails for native', () => {
    const bad = tranMetrics({ 'v(in)': { ...realVar(0.2, -5, 5), mean: 0.2 } });
    const cmp = compareSolverMetrics('native', 'ngspice', ref, bad);
    expect(cmp.verdict).toBe('fail');
  });

  it('native valueAbs floor is 1e-4 for absolute near-zero quantities', () => {
    // 5e-5 的绝对差：外部 1e-6 下限判 fail，native 档（1e-4）判 pass
    const a = tranMetrics({ 'v(x)': realVar(0, 0, 1e-9) });
    const b = tranMetrics({ 'v(x)': realVar(5e-5, 5e-5, 1e-9) });
    expect(compareSolverMetrics('ltspice', 'ngspice', a, b).verdict).toBe('fail');
    expect(compareSolverMetrics('native', 'ngspice', a, b).verdict).toBe('pass');
  });
});

describe('comparison failures surface in top-level warnings', () => {
  const failed: SimResult['comparisons'] = [
    {
      analysisId: 'tran#1',
      solver: 'ngspice',
      verdict: 'fail',
      onlyInRef: [],
      onlyInOther: [],
      metrics: [
        { plot: 'Transient Analysis', variable: 'v(out)', metric: 'mean', ref: 1, other: 2, diff: 100, absDiff: 1, tolerance: '±1%', verdict: 'fail' },
        { plot: 'Transient Analysis', variable: 'v(out)', metric: 'final', ref: 1, other: 1, diff: 0, absDiff: 0, tolerance: '±1%', verdict: 'pass' },
      ],
    },
  ];

  it('summarises each failed comparison with the failing metric names', () => {
    const warnings = comparisonWarnings(failed);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/comparison failed for tran#1/);
    expect(warnings[0]).toMatch(/v\(out\)\.mean/);
    expect(warnings[0]).toMatch(/1 metric/);
  });

  it('no warning when every comparison passes', () => {
    const passed = failed.map((c) => ({ ...c, verdict: 'pass' as const, metrics: c.metrics.map((m) => ({ ...m, verdict: 'pass' as const })) }));
    expect(comparisonWarnings(passed)).toEqual([]);
  });
});

const ngspiceInfo = await SOLVERS.ngspice.detect({} as SpiceHappyConfig);
const realDescribe = ngspiceInfo.available && ngspiceInfo.exePath ? describe : describe.skip;

const RC_UIC = '* rc uic\nV1 in 0 DC 5\nR1 in out 1k\nC1 out 0 1u\n';
const RECTIFIER = [
  '* diode rectifier',
  'V1 in 0 SIN(0 5 1k)',
  'R1 in d 100',
  'D1 d out DM',
  'C1 out 0 1u',
  'R2 out 0 1k',
  '.model DM D(Is=1e-14 N=1)',
  '',
].join('\n');

function nativeRealVars(result: SimResult): Record<string, RealVarMetrics> {
  const native = result.runs.find((r) => r.solver === 'native')!;
  const plot = native.metrics!.plots[0]!;
  const vars: Record<string, RealVarMetrics> = {};
  for (const [name, value] of Object.entries(plot.variables)) {
    if (value.kind === 'tran' || value.kind === 'op' || value.kind === 'dc') vars[name] = value;
  }
  return vars;
}

realDescribe('native ↔ ngspice: UIC t=0 and near-zero metrics (real ngspice)', () => {
  it('RC UIC: native t=0 is the consistent initial state and the comparison passes', async () => {
    const result = await simulate({
      circuit: { kind: 'netlist-text', name: 'rc_uic.cir', text: RC_UIC },
      solvers: ['native', 'ngspice'],
      analyses: ['.tran 10u 5m UIC'],
    });
    expect(result.status).toBe('ok');
    const vars = nativeRealVars(result);
    expect(vars['v(in)']!.min).toBeCloseTo(5, 9);
    expect(vars['v(out)']!.min).toBeCloseTo(0, 9);
    expect(result.comparisons).toHaveLength(1);
    const cmp = result.comparisons![0]!;
    expect(cmp.verdict).toBe('pass');
    expect(cmp.metrics.filter((m) => m.verdict === 'fail')).toEqual([]);
    expect(result.warnings.filter((w) => /comparison failed/i.test(w))).toEqual([]);
  }, 60_000);

  it('rectifier: near-zero v(in).mean no longer fails the comparison', async () => {
    const result = await simulate({
      circuit: { kind: 'netlist-text', name: 'rect.cir', text: RECTIFIER },
      solvers: ['native', 'ngspice'],
      analyses: ['.tran 10u 3m'],
    });
    expect(result.status).toBe('ok');
    const cmp = result.comparisons![0]!;
    expect(cmp.verdict).toBe('pass');
    expect(cmp.metrics.filter((m) => m.verdict === 'fail')).toEqual([]);
    // 近零量仍逐条可见：v(in).mean 按 series scale 判 pass
    const mean = cmp.metrics.find((m) => m.variable === 'v(in)' && m.metric === 'mean');
    expect(mean?.verdict).toBe('pass');
  }, 60_000);

  it('.dc sweep: both sides classify as dc and compare on real sweep metrics', async () => {
    const net = '* dc sweep\nV1 in 0 0\nR1 in out 1k\nR2 out 0 1k\n';
    const result = await simulate({
      circuit: { kind: 'netlist-text', name: 'dc.cir', text: net },
      solvers: ['native', 'ngspice'],
      analyses: ['.dc V1 0 2 0.5'],
    });
    expect(result.status).toBe('ok');
    for (const run of result.runs) {
      expect(run.metrics!.plots[0]!.kind).toBe('dc');
      const vout = run.metrics!.plots[0]!.variables['v(out)']!;
      expect(vout.kind).toBe('dc');
      for (const acMetric of ['dcGainDb', 'peakGainDb', 'peakFreq', 'bw3dB']) {
        expect(vout).not.toHaveProperty(acMetric);
      }
    }
    const cmp = result.comparisons![0]!;
    expect(cmp.verdict).toBe('pass');
    expect(cmp.metrics.some((m) => m.metric === 'final')).toBe(true);
  }, 60_000);
});
