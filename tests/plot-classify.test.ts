/**
 * 审计 P1-1 回归：plot 分类必须显式。
 *
 * 修复前（2026-10-19 v0.2.0 审计实测）：
 *  - `classifyPlot()` 用 `plotname.toLowerCase().includes('ac')`；
 *    "DC transfer characteristic" 里的 "characteristic" 含 "ac" →
 *    `.dc` 被标成 AC，输出 `dcGainDb=-6466 dB`、`peakFreq=扫描端点` 等垃圾指标，
 *    跨求解器比较两边同错 → verdict=pass（fail-open）。
 *
 * 契约：已知 plotname 走白名单；`dc transfer` 先于 AC 判定；AC 只认单词边界
 * （`characteristic`/`transient` 里的字母组合不是交流分析）。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyPlot, extractMetrics } from '../src/core/validate/metrics.js';
import { compareSolverMetrics } from '../src/core/validate/compare.js';
import { parseRaw } from '../src/core/raw/parse.js';
import { runNativeAnalysis } from '../src/core/native/analyze.js';
import type { PlotMetrics } from '../src/core/validate/metrics.js';

const SMOKE = path.resolve(import.meta.dirname, '..', 'examples', 'smoke');
const NOISE = path.resolve(import.meta.dirname, 'fixtures', 'noise');

function metricsOf(file: string): PlotMetrics[] {
  return extractMetrics(parseRaw(readFileSync(file))).plots;
}

function onlyPlot(plots: PlotMetrics[]): PlotMetrics {
  expect(plots).toHaveLength(1);
  return plots[0]!;
}

describe('classifyPlot: explicit classification', () => {
  it('classifies "DC transfer characteristic" as dc (regression: "characteristic" contains "ac")', () => {
    expect(classifyPlot('DC transfer characteristic')).toBe('dc');
    expect(classifyPlot('DC Transfer Characteristic')).toBe('dc');
  });

  it('classifies the plotnames real solvers emit', () => {
    expect(classifyPlot('Operating Point')).toBe('op');
    expect(classifyPlot('Transient Analysis')).toBe('tran');
    expect(classifyPlot('AC Analysis')).toBe('ac');
    expect(classifyPlot('Noise Spectral Density Curves')).toBe('noise');
    expect(classifyPlot('Noise Spectral Density - (V/Hz½ or A/Hz½)')).toBe('noise');
    // ngspice 的累计噪声语义不同：不挤占 noise 类
    expect(classifyPlot('Integrated Noise')).toBe('other');
  });

  it('only matches AC at a word boundary', () => {
    expect(classifyPlot('AC Transfer Function')).toBe('ac');
    expect(classifyPlot('ac analysis')).toBe('ac');
    // 含 "ac" 子串但不是 AC 分析
    expect(classifyPlot('Some characteristic plot')).toBe('other');
    expect(classifyPlot('DC sweep - batch characteristic')).not.toBe('ac');
  });

  it('classifies .dc-like fallbacks as dc', () => {
    expect(classifyPlot('DC transfer characteristic (sweep 2)')).toBe('dc');
    expect(classifyPlot('DC Sweep')).toBe('dc');
  });
});

describe('extractMetrics: real solver raws', () => {
  it('.ac raw → ac', () => {
    const plot = onlyPlot(metricsOf(path.join(SMOKE, 'ngspice', 'rc_ac.raw')));
    expect(plot.kind).toBe('ac');
    const vout = plot.variables['v(out)']!;
    expect(vout.kind).toBe('ac');
  });

  it('.tran raw → tran', () => {
    for (const solver of ['ltspice', 'ngspice']) {
      const plot = onlyPlot(metricsOf(path.join(SMOKE, solver, 'rc_tran.raw')));
      expect(plot.kind).toBe('tran');
      expect(plot.variables['v(out)']!.kind).toBe('tran');
    }
  });

  it('.op raw → op', () => {
    const plot = onlyPlot(metricsOf(path.join(SMOKE, 'ltspice', 'rc_tran.op.raw')));
    expect(plot.kind).toBe('op');
  });

  it('.noise raw → noise (integrated noise stays other)', () => {
    const ng = metricsOf(path.join(NOISE, 'ngspice_rc_noise.raw'));
    expect(ng.map((p) => p.kind)).toEqual(['noise', 'other']);
    const lt = onlyPlot(metricsOf(path.join(NOISE, 'ltspice_rc_noise.raw')));
    expect(lt.kind).toBe('noise');
  });
});

describe('.dc run produces dc metrics, not AC metrics', () => {
  const net = '* dc sweep\nV1 in 0 0\nR1 in out 1k\nR2 out 0 1k\n';

  it('native .dc → kind=dc with real sweep metrics only', () => {
    const result = runNativeAnalysis(net, '.dc V1 0 2 0.5');
    const plot = onlyPlot(result.metrics.plots);
    expect(plot.plotname).toBe('DC transfer characteristic');
    expect(plot.kind).toBe('dc');

    const vout = plot.variables['v(out)'];
    expect(vout?.kind).toBe('dc');
    // 修复前这里会挂上 AC 指标（dcGainDb/peakFreq/bw3dB…）
    for (const acMetric of ['dcGainDb', 'peakGainDb', 'peakFreq', 'bw3dB', 'unityGainFreq', 'phaseAtBw']) {
      expect(vout).not.toHaveProperty(acMetric);
    }
    if (vout?.kind === 'dc') {
      expect(vout.min).toBeCloseTo(0, 12);
      expect(vout.max).toBeCloseTo(1, 12);
      expect(vout.final).toBeCloseTo(1, 12);
      // 横轴是扫描变量，没有"上升时间"语义
      expect(vout.riseTime1090).toBeNull();
    }
  });

  it('dc-kind plots are paired and compared on the real-metric path', () => {
    // 用 native .dc 的指标与人工平移 0.1% 的同构指标比较，确认 kind 配对正确。
    const base = onlyPlot(runNativeAnalysis(net, '.dc V1 0 2 0.5').metrics.plots);
    const shifted: PlotMetrics = JSON.parse(JSON.stringify(base)) as PlotMetrics;
    const vout = shifted.variables['v(out)']!;
    if (vout.kind === 'dc') vout.final *= 1.001;
    const cmp = compareSolverMetrics('native', 'ngspice', { plots: [base] }, { plots: [shifted] });
    expect(cmp.verdict).toBe('pass');
  });
});
