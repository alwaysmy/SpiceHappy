import { measureAc, measureTran } from '../measure/measure.js';
import type { RawFile, RawPlot } from '../raw/types.js';

/**
 * 规范化测量集提取：把任意求解器的 raw 转成统一的、可跨求解器比对的标量指标。
 * AC 图 → 增益/带宽/相位类指标；Tran/OP 图 → 幅值/统计类指标。
 */

export type PlotKind = 'ac' | 'tran' | 'op' | 'other';

export function classifyPlot(plotname: string): PlotKind {
  const n = plotname.toLowerCase();
  if (n.includes('ac')) return 'ac';
  if (n.includes('transient')) return 'tran';
  if (n.includes('operating')) return 'op';
  return 'other';
}

export interface AcVarMetrics {
  kind: 'ac';
  dcGainDb: number | null;
  peakGainDb: number;
  peakFreq: number;
  bw3dB: number | null;
  unityGainFreq: number | null;
  phaseAtBw: number | null;
}

export interface RealVarMetrics {
  kind: 'tran' | 'op';
  min: number;
  max: number;
  final: number;
  mean: number;
  rms: number;
  riseTime1090: number | null;
}

export type VarMetrics = AcVarMetrics | RealVarMetrics;

export interface PlotMetrics {
  plotname: string;
  kind: PlotKind;
  /** key = 变量名小写（跨求解器大小写差异归一） */
  variables: Record<string, VarMetrics>;
}

export interface SolverMetrics {
  plots: PlotMetrics[];
}

/** 从解析后的 raw 提取全部可比对指标。 */
export function extractMetrics(raw: RawFile): SolverMetrics {
  const plots: PlotMetrics[] = [];
  for (const plot of raw.plots) {
    const kind = classifyPlot(plot.plotname);
    const variables: Record<string, VarMetrics> = {};
    for (let v = 1; v < plot.series.length; v++) {
      const name = plot.variables[v]?.name;
      if (!name) continue;
      const key = name.toLowerCase();
      variables[key] = kind === 'ac' ? acMetricsOf(plot, v) : realMetricsOf(plot, v, kind === 'op' ? 'op' : 'tran');
    }
    plots.push({ plotname: plot.plotname, kind, variables });
  }
  return { plots };
}

function acMetricsOf(plot: RawPlot, varIndex: number): AcVarMetrics {
  const m = measureAc(plot, varIndex);
  if (!m) {
    return { kind: 'ac', dcGainDb: NaN, peakGainDb: NaN, peakFreq: NaN, bw3dB: null, unityGainFreq: null, phaseAtBw: null };
  }
  return {
    kind: 'ac',
    dcGainDb: m.gainDbAtDcEdge,
    peakGainDb: m.peakGainDb,
    peakFreq: m.peakGainFreq,
    bw3dB: m.bandwidth3dB,
    unityGainFreq: m.unityGainFreq,
    phaseAtBw: m.phaseAtBandwidth,
  };
}

function realMetricsOf(plot: RawPlot, varIndex: number, kind: 'tran' | 'op'): RealVarMetrics {
  const m = measureTran(plot, varIndex);
  if (!m) {
    return { kind, min: NaN, max: NaN, final: NaN, mean: NaN, rms: NaN, riseTime1090: null };
  }
  return {
    kind,
    min: m.min,
    max: m.max,
    final: m.final,
    mean: m.mean,
    rms: m.rms,
    riseTime1090: m.riseTime1090,
  };
}
