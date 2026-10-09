/**
 * 审计 §2.2 回归：空比较、坏数值与多 plot 不得得到 pass。
 *
 * 修复前行为（2026-10-03 审计复现）：
 *  1. 同为 tran，一边只有 v(a) 一边只有 v(b) → metrics:[] verdict:'pass'
 *  2. 共同变量指标全 NaN → 非有限值被静默跳过 → 'pass'
 *  3. 同类各两份 plot、第二份数值差 1000 倍 → .find() 各取第一份 → 'pass'
 *
 * 裁决契约：pass 必须由至少一项有效比较支撑；否则 not_comparable。
 */
import { describe, expect, it } from 'vitest';
import type { PlotMetrics, SolverMetrics, VarMetrics } from '../src/core/validate/metrics.js';
import { classifyPlot } from '../src/core/validate/metrics.js';
import { compareSolverMetrics } from '../src/core/validate/compare.js';

describe('plot 语义分类（噪声配套）', () => {
  it('谱密度 → noise；Integrated Noise → other（不同语义不挤占）', () => {
    expect(classifyPlot('Noise Spectral Density Curves')).toBe('noise');
    expect(classifyPlot('Noise Spectral Density - (V/Hz½ or A/Hz½)')).toBe('noise');
    expect(classifyPlot('Integrated Noise')).toBe('other');
  });
});

function tranVar(final: number): VarMetrics {
  return { kind: 'tran', min: final, max: final, final, mean: final, rms: Math.abs(final), riseTime1090: null };
}

function tranPlot(vars: Record<string, VarMetrics>, plotname = 'Transient Analysis'): PlotMetrics {
  return { plotname, kind: 'tran', variables: vars };
}

function noiseVar(d1k: number, rms: number): VarMetrics {
  return { kind: 'noise', densityAt1k: d1k, densityAt10: d1k, integratedRms: rms, integratedLo: 0.1, integratedHi: 10 };
}

describe('compare 裁决契约（审计 §2.2）', () => {
  it('场景1：同为 tran 但变量不相交 → not_comparable（修复前为 pass）', () => {
    const ref: SolverMetrics = { plots: [tranPlot({ 'v(a)': tranVar(1) })] };
    const other: SolverMetrics = { plots: [tranPlot({ 'v(b)': tranVar(1) })] };
    const cmp = compareSolverMetrics('ltspice', 'ngspice', ref, other);
    expect(cmp.metrics.filter((m) => m.verdict === 'pass' || m.verdict === 'fail')).toHaveLength(0);
    expect(cmp.verdict).toBe('not_comparable');
    expect(cmp.onlyInRef).toContain('v(a)');
    expect(cmp.onlyInOther).toContain('v(b)');
  });

  it('场景2：共同变量全部指标 NaN → not_comparable，且 skip 条目可见（修复前静默 pass）', () => {
    const ref: SolverMetrics = { plots: [tranPlot({ 'v(out)': tranVar(NaN) })] };
    const other: SolverMetrics = { plots: [tranPlot({ 'v(out)': tranVar(NaN) })] };
    const cmp = compareSolverMetrics('ltspice', 'ngspice', ref, other);
    expect(cmp.verdict).toBe('not_comparable');
    // 每个非有限指标都有可见条目，而非静默消失
    const nc = cmp.metrics.filter((m) => m.verdict === 'not_comparable');
    expect(nc.length).toBeGreaterThanOrEqual(5); // final/mean/rms/max/min
    expect(nc.every((m) => /non-finite/i.test(m.note ?? ''))).toBe(true);
  });

  it('场景3：同类多 plot → 显式 not_comparable，不再静默取第一份（修复前 pass）', () => {
    const ref: SolverMetrics = { plots: [tranPlot({ 'v(out)': tranVar(1) }, 'Transient Analysis step 1'), tranPlot({ 'v(out)': tranVar(1) }, 'Transient Analysis step 2')] };
    const other: SolverMetrics = { plots: [tranPlot({ 'v(out)': tranVar(1) }), tranPlot({ 'v(out)': tranVar(1000) })] };
    const cmp = compareSolverMetrics('ltspice', 'ngspice', ref, other);
    expect(cmp.verdict).toBe('not_comparable');
    const binding = cmp.metrics.find((m) => m.metric === '(plot binding)');
    expect(binding).toBeDefined();
    expect(binding!.note).toMatch(/multiple tran plots/);
  });

  it('单侧缺变量（部分重叠，方言差异）→ 共同信号仍可比，缺失保持可见', () => {
    const ref: SolverMetrics = { plots: [tranPlot({ 'v(out)': tranVar(1), 'i(r1)': tranVar(2) })] };
    const other: SolverMetrics = { plots: [tranPlot({ 'v(out)': tranVar(1) })] };
    const cmp = compareSolverMetrics('ltspice', 'ngspice', ref, other);
    // v(out) 存在有效且一致的比较 → 可 pass；i(r1) 是 LTspice 方言差异，可见即可
    expect(cmp.verdict).toBe('pass');
    expect(cmp.onlyInRef).toEqual(['i(r1)']);
  });

  it('ngspice "Integrated Noise" 归类 other，不与谱密度 plot 挤占 noise 类', () => {
    // 真实 fixture 行为：LTspice 一个谱密度 plot vs ngspice 谱密度+积分两个 plot，
    // 积分图分类为 other 后，noise 类仍是干净的 1v1。
    const lt: SolverMetrics = { plots: [{ plotname: 'Noise Spectral Density - (V/Hz½)', kind: 'noise', variables: { onoise: noiseVar(4e-9, 3e-6) } }] };
    const ng: SolverMetrics = {
      plots: [
        { plotname: 'Noise Spectral Density Curves', kind: 'noise', variables: { onoise: noiseVar(4e-9, 3e-6) } },
        { plotname: 'Integrated Noise', kind: 'other', variables: {} },
      ],
    };
    const cmp = compareSolverMetrics('ltspice', 'ngspice', lt, ng);
    expect(cmp.verdict).toBe('pass');
    expect(cmp.metrics.some((m) => m.metric === '(plot binding)')).toBe(false);
  });

  it('一边 AC 一边 tran（无共同分析种类）→ not_comparable', () => {
    const ref: SolverMetrics = { plots: [tranPlot({ 'v(out)': tranVar(1) })] };
    const ac: PlotMetrics = {
      plotname: 'AC Analysis', kind: 'ac',
      variables: { 'v(out)': { kind: 'ac', dcGainDb: 0, peakGainDb: 0, peakFreq: 1, bw3dB: null, unityGainFreq: null, phaseAtBw: null } },
    };
    const other: SolverMetrics = { plots: [ac] };
    const cmp = compareSolverMetrics('ltspice', 'ngspice', ref, other);
    expect(cmp.verdict).toBe('not_comparable');
  });

  it('噪声指标单侧 NaN → 该指标 not_comparable 而非静默消失', () => {
    const ref: SolverMetrics = { plots: [{ plotname: 'Noise', kind: 'noise', variables: { onoise: noiseVar(4e-9, 3e-6) } }] };
    const other: SolverMetrics = { plots: [{ plotname: 'Noise', kind: 'noise', variables: { onoise: noiseVar(NaN, NaN) } }] };
    const cmp = compareSolverMetrics('ltspice', 'ngspice', ref, other);
    expect(cmp.verdict).toBe('not_comparable');
    const keys = cmp.metrics.filter((m) => m.verdict === 'not_comparable').map((m) => m.metric).sort();
    expect(keys).toEqual(['densityAt10', 'densityAt1k', 'integratedRms']);
  });

  it('正向对照：有效且一致的 tran 指标 → pass', () => {
    const ref: SolverMetrics = { plots: [tranPlot({ 'v(out)': tranVar(1) })] };
    const other: SolverMetrics = { plots: [tranPlot({ 'v(out)': tranVar(1.001) })] };
    const cmp = compareSolverMetrics('ltspice', 'ngspice', ref, other);
    expect(cmp.verdict).toBe('pass');
    expect(cmp.metrics.filter((m) => m.verdict === 'pass').length).toBeGreaterThanOrEqual(5);
  });

  it('数值真的不一致 → fail（假阳性修复不得误伤真失败）', () => {
    const ref: SolverMetrics = { plots: [tranPlot({ 'v(out)': tranVar(1) })] };
    const other: SolverMetrics = { plots: [tranPlot({ 'v(out)': tranVar(5) })] };
    const cmp = compareSolverMetrics('ltspice', 'ngspice', ref, other);
    expect(cmp.verdict).toBe('fail');
  });
});
