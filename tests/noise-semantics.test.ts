/**
 * 审计 §4.1/§4.2 回归：噪声比较与积分的物理语义。
 *
 * 修复前行为（2026-10-03 审计复现）：
 *  - 噪声密度沿用 valueAbs=1e-6 绝对下限：4e-9 与 2e-7（50×）连同同比例积分 RMS 全部 pass
 *  - 积分只查段端点：声明 0.1-10Hz、数据 [0.1,1,10,100] 恒定密度 1，
 *    返回 sqrt(99.9)=9.995（左端点恰为 10 的下一段被整段积入），理论应为 sqrt(9.9)=3.146
 *
 * 契约：积分按带宽逐段裁剪（跨界段插值截断）；实际积分范围如实上报；
 * 噪声密度/积分只做纯相对比较；积分带宽不一致 → 不可比。
 */
import { describe, expect, it } from 'vitest';
import type { RawFile, RawPlot } from '../src/core/raw/types.js';
import { extractMetrics } from '../src/core/validate/metrics.js';
import { compareSolverMetrics, DEFAULT_TOLERANCES } from '../src/core/validate/compare.js';

function noisePlot(freq: number[], density: number[], varName = 'inoise_spectrum'): RawPlot {
  return {
    title: 't', plotname: 'Noise Spectral Density Curves', flags: ['real'], rawParams: {},
    variables: [{ name: 'frequency', type: 'frequency' }, { name: varName, type: 'voltage-density' }],
    nPoints: freq.length,
    series: [
      { kind: 'real', data: Float64Array.from(freq) },
      { kind: 'real', data: Float64Array.from(density) },
    ],
  };
}

function inoiseMetrics(freq: number[], density: number[]) {
  const raw: RawFile = { dialect: 'ngspice', encoding: 'utf8', rawType: 'ascii', plots: [noisePlot(freq, density)] };
  const m = extractMetrics(raw);
  const v = m.plots[0]!.variables['inoise'];
  if (!v || v.kind !== 'noise') throw new Error('inoise metrics missing');
  return v;
}

describe('噪声积分带宽裁剪（审计 §4.2）', () => {
  it('声明 0.1-10Hz、数据延伸到 100Hz → 恰积 [0.1,10]，rms=sqrt(9.9)', () => {
    const v = inoiseMetrics([0.1, 1, 10, 100], [1, 1, 1, 1]);
    expect(v.integratedLo).toBeCloseTo(0.1, 12);
    expect(v.integratedHi).toBeCloseTo(10, 12);
    expect(v.integratedRms).toBeCloseTo(Math.sqrt(9.9), 9);
  });

  it('数据只从 1Hz 开始 → 实际积分范围如实上报为 [1,10]', () => {
    const v = inoiseMetrics([1, 3, 10], [1, 1, 1]);
    expect(v.integratedLo).toBeCloseTo(1, 12);
    expect(v.integratedHi).toBeCloseTo(10, 12);
    expect(v.integratedRms).toBeCloseTo(3, 9); // sqrt(9)
  });

  it('非恒定密度在跨界段被插值截断，不是整段丢/整段收', () => {
    // 密度平方随 f 线性: psd(f)=f → ∫0.1..10 f df = (100-0.01)/2 = 49.995
    const v = inoiseMetrics([0.1, 10, 100], [Math.sqrt(0.1), Math.sqrt(10), 10]);
    expect(v.integratedRms).toBeCloseTo(Math.sqrt(49.995), 6);
  });
});

describe('噪声相对容差与带宽门（审计 §4.1）', () => {
  function cmpWith(a: ReturnType<typeof inoiseMetrics>, b: ReturnType<typeof inoiseMetrics>) {
    const ref = { plots: [{ plotname: 'Noise', kind: 'noise' as const, variables: { inoise: a } }] };
    const other = { plots: [{ plotname: 'Noise', kind: 'noise' as const, variables: { inoise: b } }] };
    return compareSolverMetrics('ltspice', 'ngspice', ref, other, DEFAULT_TOLERANCES);
  }

  it('50× 密度差异（4e-9 vs 2e-7）→ fail（修复前 pass）', () => {
    const a = noiseMetricsFixture(4e-9, 3e-6);
    const b = noiseMetricsFixture(2e-7, 3e-6); // 密度@1k/@10 差 50×，rms 故意相同
    const cmp = cmpWith(a, b);
    const d1k = cmp.metrics.find((m) => m.metric === 'densityAt1k')!;
    expect(d1k.verdict).toBe('fail');
    expect(d1k.tolerance).toMatch(/relative/i);
    const d10 = cmp.metrics.find((m) => m.metric === 'densityAt10')!;
    expect(d10.verdict).toBe('fail');
  });

  it('同比例积分 RMS 差异 → fail（修复前被 valueAbs 掩盖）', () => {
    const a = noiseMetricsFixture(4e-9, 3e-6);
    const b = noiseMetricsFixture(4e-9, 1.5e-4); // rms 差 50×
    const cmp = cmpWith(a, b);
    const rms = cmp.metrics.find((m) => m.metric === 'integratedRms')!;
    expect(rms.verdict).toBe('fail');
  });

  it('积分带宽不一致 → 不可比（带可见原因）', () => {
    const a = noiseMetricsFixture(4e-9, 3e-6);
    const b = { ...noiseMetricsFixture(4e-9, 3e-6), integratedLo: 1, integratedHi: 100 };
    const cmp = cmpWith(a, b);
    const rms = cmp.metrics.find((m) => m.metric === 'integratedRms')!;
    expect(rms.verdict).toBe('not_comparable');
    expect(rms.note).toMatch(/bands differ/);
  });

  it('正向对照：密度差 0.25% → pass（相对容差不被绝对下限干扰）', () => {
    const a = noiseMetricsFixture(4.07e-9, 3e-6);
    const b = noiseMetricsFixture(4.08e-9, 3.01e-6);
    const cmp = cmpWith(a, b);
    for (const m of cmp.metrics) expect(m.verdict).toBe('pass');
  });
});

function noiseMetricsFixture(d1k: number, rms: number) {
  return { kind: 'noise' as const, densityAt1k: d1k, densityAt10: d1k, integratedRms: rms, integratedLo: 0.1, integratedHi: 10 };
}
