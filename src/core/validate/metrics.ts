import { buildTranTimeCache, measureAc, measureTran, type TranTimeCache } from '../measure/measure.js';
import type { RawFile, RawPlot } from '../raw/types.js';

/**
 * 规范化测量集提取：把任意求解器的 raw 转成统一的、可跨求解器比对的标量指标。
 * AC 图 → 增益/带宽/相位类指标；Tran/OP 图 → 幅值/统计类指标。
 */

export type PlotKind = 'ac' | 'dc' | 'tran' | 'op' | 'noise' | 'other';

/**
 * 已知 plotname（小写、去首尾空白）→ 种类。白名单优先于任何分词推测：
 * 各求解器对同一分析的命名是固定的，显式枚举比启发式安全。
 * （历史 bug：`includes('ac')` 把 "DC transfer characteristic" 里的 "ac" 当成
 * 交流分析，于是 .dc 输出 dcGainDb/peakFreq 并让跨求解器比较两边同错地 pass。）
 */
const KNOWN_PLOTNAMES: Readonly<Record<string, PlotKind>> = {
  'operating point': 'op',
  'transfer function': 'op',
  'transient analysis': 'tran',
  'ac analysis': 'ac',
  'frequency response analysis': 'ac',
  'dc transfer characteristic': 'dc',
  'noise spectral density curves': 'noise',
  'integrated noise': 'other',
};

export function classifyPlot(plotname: string): PlotKind {
  const n = plotname.trim().toLowerCase();
  const known = KNOWN_PLOTNAMES[n];
  if (known !== undefined) return known;
  // ngspice 噪声分析附带 "Integrated Noise"（累计噪声）——语义与谱密度不同，
  // 归入 other 以免挤占 noise 类导致 1v1 配对失败（审计 §2.2 修复的配套分类）。
  if (n.includes('noise') && n.includes('integrated')) return 'other';
  if (n.includes('noise')) return 'noise';
  // 直流扫描必须先于 AC 判定：'DC transfer characteristic' 的 "characteristic" 含 "ac"。
  if (n.includes('dc transfer') || n.includes('dc sweep') || n.includes('dc characteristic')) return 'dc';
  if (n.includes('transient')) return 'tran';
  if (n.includes('operating')) return 'op';
  // AC 只认单词边界："characteristic"、"transient" 里的字母组合不是交流分析。
  if (/(^|[^a-z])ac([^a-z]|$)/.test(n)) return 'ac';
  return 'other';
}

/** 噪声谱变量名的跨求解器归一：LTspice v(onoise) ⇄ ngspice onoise_spectrum */
export function normalizeNoiseVar(name: string): string {
  const n = name.toLowerCase();
  if (n === 'v(onoise)' || n === 'onoise_spectrum' || n === 'onoise') return 'onoise';
  if (n === 'i(inoise)' || n === 'inoise_spectrum' || n === 'inoise') return 'inoise';
  if (n === 'v(inoise)') return 'inoise';
  return n;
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
  kind: 'tran' | 'op' | 'dc';
  min: number;
  max: number;
  final: number;
  mean: number;
  rms: number;
  riseTime1090: number | null;
}

/** 噪声谱指标：spot 密度 + 积分 RMS（输入归算噪声的积分必须声明带宽）。 */
export interface NoiseVarMetrics {
  kind: 'noise';
  /** 谱密度 @1kHz（与求解器无关的参考频点） */
  densityAt1k: number;
  /** 谱密度 @10Hz（低频平台） */
  densityAt10: number;
  /**
   * 积分 RMS（V 或 A）。输入归算噪声在全带会发散（过极点后上升），
   * 因此对 inoise 类变量默认只积 0.1..10Hz；输出噪声可取全带。
   */
  integratedRms: number;
  /** 积分所用带宽（Hz），随报告一起给出以免误读 */
  integratedLo: number;
  integratedHi: number;
}

export type VarMetrics = AcVarMetrics | RealVarMetrics | NoiseVarMetrics;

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
    // OP 图没有坐标轴变量——第 0 个序列就是数据（审计 §6：V(in) 曾被跳过）
    const firstVar = kind === 'op' ? 0 : 1;
    const timeCache = kind !== 'ac' && kind !== 'noise' ? buildTranTimeCache(plot) : null;
    for (let v = firstVar; v < plot.series.length; v++) {
      const rawName = plot.variables[v]?.name;
      if (!rawName) continue;
      if (kind === 'noise') {
        const norm = normalizeNoiseVar(rawName);
        // 只纳入总噪声（onoise/inoise）；器件分量不跨求解器比对
        if (norm !== 'onoise' && norm !== 'inoise') continue;
        variables[norm] = noiseMetricsOf(plot, v);
        continue;
      }
      const key = rawName.toLowerCase();
      variables[key] = kind === 'ac' ? acMetricsOf(plot, v) : realMetricsOf(plot, v, realKindOf(kind), timeCache);
    }
    plots.push({ plotname: plot.plotname, kind, variables });
  }
  return { plots };
}

/** 非 AC/噪声图一律按实数波形处理；op/dc 只影响指标语义（riseTime 等）。 */
function realKindOf(kind: PlotKind): 'tran' | 'op' | 'dc' {
  if (kind === 'op') return 'op';
  if (kind === 'dc') return 'dc';
  return 'tran';
}

/** 噪声谱：spot 密度 + 积分（输入归算噪声仅积 0.1..10Hz，避免发散）。 */
function noiseMetricsOf(plot: RawPlot, varIndex: number): NoiseVarMetrics {
  const axis = plot.series[0];
  const s = plot.series[varIndex];
  if (!axis || !s || axis.kind !== 'real' || s.kind !== 'real' || plot.nPoints < 2) {
    return { kind: 'noise', densityAt1k: NaN, densityAt10: NaN, integratedRms: NaN, integratedLo: NaN, integratedHi: NaN };
  }
  const f = axis.data;
  const isInputReferred = (plot.variables[varIndex]?.name ?? '').toLowerCase().includes('inoise');
  // 输入归算噪声过极点后随频率上升，全带积分发散 → 固定 0.1..10Hz（DC 应用惯例）；
  // 输出噪声全带积分（自然滚降）。实际积分范围受数据覆盖约束，如实用报。
  const wantLo = isInputReferred ? 0.1 : (f[0] ?? 0.1);
  const wantHi = isInputReferred ? 10 : (f[plot.nPoints - 1] ?? 1e6);

  const spot = (target: number): number => {
    for (let i = 1; i < plot.nPoints; i++) {
      if (f[i - 1]! <= target && f[i]! >= target) {
        const t = (Math.log10(target) - Math.log10(f[i - 1]!)) / (Math.log10(f[i]!) - Math.log10(f[i - 1]!));
        const a = s.data[i - 1]!;
        const b = s.data[i]!;
        return Math.sqrt(Math.max(0, a * a + t * (b * b - a * a)));
      }
    }
    return NaN;
  };

  // 梯形积分按 [lo, hi] 逐段裁剪：跨界段插值截断，带宽外一分不多（审计 §4.2：
  // 旧实现只查端点，左端点恰为 hi 的下一段被整段积入，0.1-10Hz 积出了 sqrt(99.9)）。
  const actualLo = Math.max(wantLo, f[0]!);
  const actualHi = Math.min(wantHi, f[plot.nPoints - 1]!);
  const psdAt = (freq: number): number => {
    // 在平方域对 f 线性插值（与段内梯形一致）
    for (let i = 1; i < plot.nPoints; i++) {
      if (f[i - 1]! <= freq && freq <= f[i]!) {
        const t = (freq - f[i - 1]!) / (f[i]! - f[i - 1]!);
        const a = s.data[i - 1]!;
        const b = s.data[i]!;
        return a * a + t * (b * b - a * a);
      }
    }
    return freq < f[0]! ? s.data[0]! ** 2 : s.data[plot.nPoints - 1]! ** 2;
  };
  let acc = 0;
  for (let i = 1; i < plot.nPoints; i++) {
    const segLo = Math.max(f[i - 1]!, actualLo);
    const segHi = Math.min(f[i]!, actualHi);
    if (segHi <= segLo) continue;
    const p0 = psdAt(segLo);
    const p1 = psdAt(segHi);
    acc += 0.5 * (p0 + p1) * (segHi - segLo);
  }
  return {
    kind: 'noise',
    densityAt1k: spot(1000),
    densityAt10: spot(10),
    integratedRms: Math.sqrt(acc),
    integratedLo: actualLo,
    integratedHi: actualHi,
  };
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

function realMetricsOf(
  plot: RawPlot,
  varIndex: number,
  kind: 'tran' | 'op' | 'dc',
  timeCache?: TranTimeCache | null,
): RealVarMetrics {
  const m = measureTran(plot, varIndex, timeCache);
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
    // 直流扫描/工作点没有"上升时间"语义（横轴是扫描变量，不是时间）。
    riseTime1090: kind === 'dc' ? null : m.riseTime1090,
  };
}
