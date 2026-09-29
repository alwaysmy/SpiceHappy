import type { PlotMetrics, SolverMetrics, VarMetrics } from './metrics.js';

/**
 * 跨求解器比对引擎（纯函数）。
 *
 * 容差分四类指标：
 *  - dB 量（增益）：绝对差 ≤ gainDbAbs
 *  - 相位：绝对差 ≤ phaseAbsDeg
 *  - 频率量（带宽/频率）：相对差 ≤ freqRelPct%
 *  - 幅值量（电压/电流）：绝对差 ≤ valueAbs 或相对差 ≤ valueRelPct%（取宽者）
 *
 * null 处理：两边都是 null → skip（一致地"不存在"）；只有一边 null → warn。
 */

export interface Tolerances {
  /** dB 绝对容差 */
  gainDbAbs: number;
  /** 相位绝对容差（度） */
  phaseAbsDeg: number;
  /** 频率量相对容差（%） */
  freqRelPct: number;
  /** 幅值量相对容差（%） */
  valueRelPct: number;
  /** 幅值量绝对下限（用于接近零的比较） */
  valueAbs: number;
}

export const DEFAULT_TOLERANCES: Tolerances = {
  gainDbAbs: 0.5,
  phaseAbsDeg: 5,
  freqRelPct: 5,
  valueRelPct: 1,
  valueAbs: 1e-6,
};

export type MetricVerdict = 'pass' | 'warn' | 'fail' | 'skip';

export interface MetricComparison {
  plot: string;
  variable: string;
  metric: string;
  ref: number | null;
  other: number | null;
  /** 差的规范化形式：dB/相位为绝对差；频率/幅值为相对差（%） */
  diff: number | null;
  /** 人类可读的容差描述 */
  tolerance: string;
  verdict: MetricVerdict;
  note?: string;
}

export interface SolverComparison {
  solver: string;
  verdict: MetricVerdict;
  metrics: MetricComparison[];
  /** 仅在参考求解器出现的变量 */
  onlyInRef: string[];
  /** 仅在对比求解器出现的变量 */
  onlyInOther: string[];
}

function relPct(a: number, b: number): number {
  const denom = Math.max(Math.abs(a), Math.abs(b));
  return denom === 0 ? 0 : (Math.abs(a - b) / denom) * 100;
}

function judgeDb(plot: string, variable: string, metric: string, ref: number, other: number, tol: Tolerances): MetricComparison {
  const diff = other - ref;
  const ok = Math.abs(diff) <= tol.gainDbAbs;
  return {
    plot, variable, metric,
    ref, other, diff,
    tolerance: `±${tol.gainDbAbs} dB`,
    verdict: ok ? 'pass' : 'fail',
  };
}

function judgePhase(plot: string, variable: string, metric: string, ref: number, other: number, tol: Tolerances): MetricComparison {
  const diff = other - ref;
  const ok = Math.abs(diff) <= tol.phaseAbsDeg;
  return {
    plot, variable, metric,
    ref, other, diff,
    tolerance: `±${tol.phaseAbsDeg}°`,
    verdict: ok ? 'pass' : 'fail',
  };
}

function judgeFreq(plot: string, variable: string, metric: string, ref: number | null, other: number | null, tol: Tolerances): MetricComparison {
  if (ref === null && other === null) {
    return { plot, variable, metric, ref, other, diff: null, tolerance: `±${tol.freqRelPct}%`, verdict: 'skip', note: 'both null' };
  }
  if (ref === null || other === null) {
    return { plot, variable, metric, ref, other, diff: null, tolerance: `±${tol.freqRelPct}%`, verdict: 'warn', note: 'present in one solver only' };
  }
  const diff = relPct(ref, other);
  return { plot, variable, metric, ref, other, diff, tolerance: `±${tol.freqRelPct}%`, verdict: diff <= tol.freqRelPct ? 'pass' : 'fail' };
}

function judgeValue(plot: string, variable: string, metric: string, ref: number, other: number, tol: Tolerances): MetricComparison {
  const absDiff = Math.abs(other - ref);
  const limit = Math.max(tol.valueAbs, (tol.valueRelPct / 100) * Math.max(Math.abs(ref), Math.abs(other)));
  const diff = Math.max(Math.abs(ref), Math.abs(other)) > tol.valueAbs ? relPct(ref, other) : absDiff;
  return {
    plot, variable, metric,
    ref, other, diff,
    tolerance: `±${tol.valueRelPct}% or ±${tol.valueAbs}`,
    verdict: absDiff <= limit ? 'pass' : 'fail',
  };
}

function compareVarMetrics(plot: string, variable: string, ref: VarMetrics, other: VarMetrics, tol: Tolerances): MetricComparison[] {
  const out: MetricComparison[] = [];
  if (ref.kind === 'ac' && other.kind === 'ac') {
    if (ref.dcGainDb !== null && other.dcGainDb !== null && Number.isFinite(ref.dcGainDb) && Number.isFinite(other.dcGainDb)) {
      out.push(judgeDb(plot, variable, 'dcGainDb', ref.dcGainDb, other.dcGainDb, tol));
    }
    if (Number.isFinite(ref.peakGainDb) && Number.isFinite(other.peakGainDb)) out.push(judgeDb(plot, variable, 'peakGainDb', ref.peakGainDb, other.peakGainDb, tol));
    out.push(judgeFreq(plot, variable, 'bw3dB', ref.bw3dB, other.bw3dB, tol));
    out.push(judgeFreq(plot, variable, 'unityGainFreq', ref.unityGainFreq, other.unityGainFreq, tol));
    if (ref.phaseAtBw !== null && other.phaseAtBw !== null) {
      out.push(judgePhase(plot, variable, 'phaseAtBw', ref.phaseAtBw, other.phaseAtBw, tol));
    }
    return out;
  }
  if (ref.kind === 'noise' && other.kind === 'noise') {
    // 噪声谱：密度用相对容差，积分 RMS 用相对容差
    for (const key of ['densityAt1k', 'densityAt10', 'integratedRms'] as const) {
      const a = ref[key];
      const b = other[key];
      if (Number.isFinite(a) && Number.isFinite(b)) out.push(judgeValue(plot, variable, key, a, b, tol));
    }
    return out;
  }
  if (ref.kind === 'tran' || ref.kind === 'op') {
    if (other.kind !== 'tran' && other.kind !== 'op') {
      out.push({ plot, variable, metric: '(kind mismatch)', ref: null, other: null, diff: null, tolerance: '-', verdict: 'warn', note: `${ref.kind} vs ${other.kind}` });
      return out;
    }
    for (const key of ['final', 'mean', 'rms', 'max', 'min'] as const) {
      const a = ref[key];
      const b = other[key];
      if (Number.isFinite(a) && Number.isFinite(b)) out.push(judgeValue(plot, variable, key, a, b, tol));
    }
    if (ref.riseTime1090 !== null && other.riseTime1090 !== null) {
      out.push(judgeFreq(plot, variable, 'riseTime1090', ref.riseTime1090, other.riseTime1090, { ...tol, freqRelPct: 10 }));
    }
    return out;
  }
  out.push({ plot, variable, metric: '(kind mismatch)', ref: null, other: null, diff: null, tolerance: '-', verdict: 'warn', note: `${ref.kind} vs ${other.kind}` });
  return out;
}

function worst(a: MetricVerdict, b: MetricVerdict): MetricVerdict {
  const rank: Record<MetricVerdict, number> = { fail: 3, warn: 2, pass: 1, skip: 0 };
  return rank[a] >= rank[b] ? a : b;
}

/** 比对一个求解器与参考求解器的全部规范化指标。 */
export function compareSolverMetrics(
  referenceSolver: string,
  otherSolver: string,
  ref: SolverMetrics,
  other: SolverMetrics,
  tol: Tolerances = DEFAULT_TOLERANCES,
): SolverComparison {
  const metrics: MetricComparison[] = [];
  const onlyInRef: string[] = [];
  const onlyInOther: string[] = [];
  let verdict: MetricVerdict = 'pass';

  // 按 plot kind 配对（各取第一个同类 plot）
  const refKinds = new Set(ref.plots.map((p) => p.kind));
  const otherKinds = new Set(other.plots.map((p) => p.kind));
  const sharedKinds = [...refKinds].filter((k) => k !== 'other' && otherKinds.has(k));

  for (const kind of sharedKinds) {
    const rp = ref.plots.find((p) => p.kind === kind);
    const op = other.plots.find((p) => p.kind === kind);
    if (!rp || !op) continue;
    const refVars = new Set(Object.keys(rp.variables));
    const otherVars = new Set(Object.keys(op.variables));
    for (const v of refVars) if (!otherVars.has(v)) onlyInRef.push(v);
    for (const v of otherVars) if (!refVars.has(v)) onlyInOther.push(v);
    for (const v of refVars) {
      if (!otherVars.has(v)) continue;
      const rv = rp.variables[v];
      const ov = op.variables[v];
      if (!rv || !ov) continue;
      for (const mc of compareVarMetrics(rp.plotname || kind, v, rv, ov, tol)) {
        metrics.push(mc);
        verdict = worst(verdict, mc.verdict);
      }
    }
  }

  void referenceSolver;
  void otherSolver;
  // 没有任何共同可比指标（例如一边 AC 一边 tran）时给 warn，避免"空比对=pass"的假阳性
  if (metrics.length === 0 && sharedKinds.length === 0) {
    // 两边图种类不同（如 AC vs tran），无法比对——warn 而非静默 pass
    verdict = 'warn';
  }
  return { solver: otherSolver, verdict, metrics, onlyInRef, onlyInOther };
}
