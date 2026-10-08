import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { compareSolverMetrics, DEFAULT_TOLERANCES } from '../src/core/validate/compare.js';
import { extractMetrics } from '../src/core/validate/metrics.js';
import { parseRaw } from '../src/core/raw/parse.js';

const SMOKE = path.resolve(import.meta.dirname, '..', 'examples', 'smoke');

function metricsOf(file: string) {
  return extractMetrics(parseRaw(readFileSync(file)));
}

describe('cross-solver metric extraction', () => {
  it('extracts AC metrics for LTspice and ngspice with same keys', () => {
    const lt = metricsOf(path.join(SMOKE, 'ltspice', 'rc_ac.raw'));
    const ng = metricsOf(path.join(SMOKE, 'ngspice', 'rc_ac.raw'));
    const ltVars = Object.keys(lt.plots[0]!.variables);
    const ngVars = Object.keys(ng.plots[0]!.variables);
    // v(out) 必须双边都有（跨求解器主指标）
    expect(ltVars).toContain('v(out)');
    expect(ngVars).toContain('v(out)');
  });

  it('LTspice vs ngspice AC passes default tolerances', () => {
    const cmp = compareSolverMetrics('ltspice', 'ngspice', metricsOf(path.join(SMOKE, 'ltspice', 'rc_ac.raw')), metricsOf(path.join(SMOKE, 'ngspice', 'rc_ac.raw')));
    expect(cmp.verdict).toBe('pass');
    // v(out) 的 -3dB 带宽必须双边可比且通过（v(in) 是平坦源，bw 为 skip 属正常）
    const bw = cmp.metrics.find((m) => m.metric === 'bw3dB' && m.variable === 'v(out)');
    expect(bw?.verdict).toBe('pass');
  });

  it('transient mean/rms are time-weighted so both solvers agree', () => {
    const cmp = compareSolverMetrics('ltspice', 'ngspice', metricsOf(path.join(SMOKE, 'ltspice', 'rc_tran.raw')), metricsOf(path.join(SMOKE, 'ngspice', 'rc_tran.raw')));
    const meanChecks = cmp.metrics.filter((m) => m.metric === 'mean');
    expect(meanChecks.length).toBeGreaterThan(0);
    for (const m of meanChecks) expect(m.verdict).toBe('pass');
  });

  it('AC vs transient comparison is explicitly not_comparable (never pass)', () => {
    const cmp = compareSolverMetrics('ltspice', 'ngspice', metricsOf(path.join(SMOKE, 'ltspice', 'rc_ac.raw')), metricsOf(path.join(SMOKE, 'ngspice', 'rc_tran.raw')));
    // 图种类不同，无共同指标 → not_comparable（审计 §2.2：空比较不得 pass；
    // 2026-10 由 warn 升级为 not_comparable，语义更明确）
    expect(cmp.verdict).toBe('not_comparable');
  });

  it('tight tolerances turn small differences into failures', () => {
    // 两个求解器对本例结果逐位一致，无法用它验证失败路径；构造一个有已知差异的对比：
    // 参考用 LTspice 原始数据，另一方人为平移峰值增益 0.1dB。
    const lt = metricsOf(path.join(SMOKE, 'ltspice', 'rc_ac.raw'));
    const ng = metricsOf(path.join(SMOKE, 'ngspice', 'rc_ac.raw'));
    const shifted = JSON.parse(JSON.stringify(ng)) as typeof ng;
    const peer = shifted.plots[0]!.variables['v(out)'];
    if (peer && peer.kind === 'ac') peer.peakGainDb += 0.1;
    const cmp = compareSolverMetrics('ltspice', 'ngspice', lt, shifted, { ...DEFAULT_TOLERANCES, gainDbAbs: 0.01 });
    expect(cmp.metrics.some((m) => m.verdict === 'fail')).toBe(true);
    expect(cmp.verdict).toBe('fail');
  });
});

describe('noise metric extraction (cross-solver naming)', () => {
  const tmp = path.resolve(import.meta.dirname, 'fixtures', 'noise');
  it('maps LTspice v(onoise)/i(inoise) and ngspice *_spectrum to the same keys', () => {
    const lt = metricsOf(path.join(tmp, 'ltspice_rc_noise.raw')).plots.find((p) => p.kind === 'noise');
    const ng = metricsOf(path.join(tmp, 'ngspice_rc_noise.raw')).plots.find((p) => p.kind === 'noise');
    expect(Object.keys(lt?.variables ?? {})).toEqual(expect.arrayContaining(['onoise', 'inoise']));
    expect(Object.keys(ng?.variables ?? {})).toEqual(expect.arrayContaining(['onoise', 'inoise']));
  });

  it('noise spectra agree between solvers (RC thermal noise ~4.07nV/rthz input-referred)', () => {
    const lt = metricsOf(path.join(tmp, 'ltspice_rc_noise.raw'));
    const ng = metricsOf(path.join(tmp, 'ngspice_rc_noise.raw'));
    const cmp = compareSolverMetrics('ltspice', 'ngspice', lt, ng);
    expect(cmp.verdict).toBe('pass');
    const ngNoise = ng.plots.find((p) => p.kind === 'noise')!.variables['inoise'];
    if (ngNoise?.kind === 'noise') {
      // 1kΩ 电阻热噪声理论值 √(4kT·R) ≈ 4.07 nV/√Hz
      expect(ngNoise.densityAt1k).toBeGreaterThan(3.9e-9);
      expect(ngNoise.densityAt1k).toBeLessThan(4.2e-9);
    }
  });

  it('input-referred noise reports the ACTUAL integrated band (data starts at 1Hz)', () => {
    const ng = metricsOf(path.join(tmp, 'ngspice_rc_noise.raw')).plots.find((p) => p.kind === 'noise')!;
    const inoise = ng.variables['inoise'];
    if (inoise?.kind === 'noise') {
      // 声明带宽 0.1-10Hz，但 fixture 数据只覆盖 1Hz 起——审计 §4.2：实际积分
      // 范围必须如实上报，不得声称覆盖不存在的区间（2026-10 起不再返回声明值 0.1）。
      expect(inoise.integratedLo).toBeCloseTo(1, 9);
      expect(inoise.integratedHi).toBeCloseTo(10, 9);
    }
  });
});
