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
  /**
   * 噪声谱密度/积分 RMS 专用相对容差（%）。
   * 噪声量级横跨 nV/√Hz ~ mV/√Hz，共用 valueAbs 绝对下限会把 50× 的
   * 差异掩成 pass（审计 §4.1），因此噪声只做纯相对比较。
   */
  noiseRelPct: number;
}

export const DEFAULT_TOLERANCES: Tolerances = {
  gainDbAbs: 0.5,
  phaseAbsDeg: 5,
  freqRelPct: 5,
  valueRelPct: 1,
  valueAbs: 1e-6,
  noiseRelPct: 5,
};

/**
 * native 引擎（固定步长瞬态）专用绝对下限。外部求解器之间仍用
 * DEFAULT_TOLERANCES.valueAbs：固定步长积分误差本来就在 1e-4 量级，
 * 用 1e-6 会把"近零量在积分误差内"误判成 fail（审计 P1-3）。
 */
export const NATIVE_VALUE_ABS = 1e-4;

export interface CompareOptions {
  /**
   * native 参与的比较启用专用容差档（默认 true）：
   *  - valueAbs 下限抬到 NATIVE_VALUE_ABS；
   *  - 近零指标改用该变量在同一 plot 内的幅度量级做相对尺度（series scale），
   *    例如整流输出 `v(in).mean` 是 1.4e-6 vs 0 属于固定步长噪声，不应 fail。
   * 外部求解器之间的比较不受影响（只有一边是 native 才生效）。
   */
  nativeTolerance?: boolean;
}

export type MetricVerdict = 'pass' | 'warn' | 'fail' | 'skip' | 'not_comparable';

export interface MetricComparison {
  plot: string;
  variable: string;
  metric: string;
  ref: number | null;
  other: number | null;
  /** 差的规范化形式：dB/相位为绝对差；频率/幅值为相对差（%） */
  diff: number | null;
  /** 绝对差 |other - ref|（与 diff 并列报告，避免只看单一口径） */
  absDiff: number | null;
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

/** 带宽端点等价判定：容 1e-6 相对浮点尾差（同一积分决策视为同一带宽）。 */
function bandsClose(a: number, b: number): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));
}

function judgeDb(plot: string, variable: string, metric: string, ref: number, other: number, tol: Tolerances): MetricComparison {
  const diff = other - ref;
  const ok = Math.abs(diff) <= tol.gainDbAbs;
  return {
    plot, variable, metric,
    ref, other, diff, absDiff: Math.abs(diff),
    tolerance: `±${tol.gainDbAbs} dB`,
    verdict: ok ? 'pass' : 'fail',
  };
}

function judgePhase(plot: string, variable: string, metric: string, ref: number, other: number, tol: Tolerances): MetricComparison {
  // Wrap phase difference into (-180, 180] so +179° vs -179° is 2°, not 358°.
  let diff = ((other - ref + 180) % 360 + 360) % 360 - 180;
  if (diff <= -180) diff += 360;
  const ok = Math.abs(diff) <= tol.phaseAbsDeg;
  return {
    plot, variable, metric,
    ref, other, diff, absDiff: Math.abs(diff),
    tolerance: `±${tol.phaseAbsDeg}°`,
    verdict: ok ? 'pass' : 'fail',
  };
}

/** 单个指标级 not_comparable 条目（可见化，不允许静默丢弃） */
function notComparable(plot: string, variable: string, metric: string, note: string, ref: number | null = null, other: number | null = null): MetricComparison {
  return { plot, variable, metric, ref, other, diff: null, absDiff: null, tolerance: '-', verdict: 'not_comparable', note };
}

function judgeFreq(plot: string, variable: string, metric: string, ref: number | null, other: number | null, tol: Tolerances): MetricComparison {
  if (ref === null && other === null) {
    return { plot, variable, metric, ref, other, diff: null, absDiff: null, tolerance: `±${tol.freqRelPct}%`, verdict: 'skip', note: 'both null' };
  }
  if (ref === null || other === null) {
    return { plot, variable, metric, ref, other, diff: null, absDiff: null, tolerance: `±${tol.freqRelPct}%`, verdict: 'warn', note: 'present in one solver only' };
  }
  if (!Number.isFinite(ref) || !Number.isFinite(other)) {
    return notComparable(plot, variable, metric, 'non-finite value', ref, other);
  }
  const diff = relPct(ref, other);
  return { plot, variable, metric, ref, other, diff, absDiff: Math.abs(other - ref), tolerance: `±${tol.freqRelPct}%`, verdict: diff <= tol.freqRelPct ? 'pass' : 'fail' };
}

function judgeValue(
  plot: string,
  variable: string,
  metric: string,
  ref: number,
  other: number,
  tol: Tolerances,
  /** 该变量的幅度量级（native 近零指标用；0 = 未启用尺度容差） */
  seriesScale = 0,
): MetricComparison {
  const absDiff = Math.abs(other - ref);
  // 近零量没有有意义的相对误差分母：用整段波形的幅度量级当尺度，
  // 否则 |ref|、|other| 都趋零时只剩绝对下限（1e-6，对固定步长积分过紧）。
  const magnitude = Math.max(Math.abs(ref), Math.abs(other), seriesScale);
  const limit = Math.max(tol.valueAbs, (tol.valueRelPct / 100) * magnitude);
  const scaledBySeries = seriesScale > Math.max(Math.abs(ref), Math.abs(other));
  // 以 series scale 判定的近零指标报告绝对差（与 ✓ 容差描述一致），
  // 其余沿用"相对差优先、近零用绝对差"的口径。
  const diff = scaledBySeries || magnitude <= tol.valueAbs ? absDiff : relPct(ref, other);
  return {
    plot, variable, metric,
    ref, other, diff, absDiff,
    tolerance: scaledBySeries
      ? `±${tol.valueRelPct}% of series ${seriesScale.toPrecision(3)} or ±${tol.valueAbs}`
      : `±${tol.valueRelPct}% or ±${tol.valueAbs}`,
    verdict: absDiff <= limit ? 'pass' : 'fail',
  };
}

/** 实数波形（tran/op/dc）的幅度量级：近零指标的比较尺度。 */
function seriesScaleOf(v: VarMetrics): number {
  if (v.kind !== 'tran' && v.kind !== 'op' && v.kind !== 'dc') return 0;
  return Math.max(Math.abs(v.min), Math.abs(v.max), Math.abs(v.mean), Math.abs(v.rms), Math.abs(v.final));
}

function compareVarMetrics(
  plot: string,
  variable: string,
  ref: VarMetrics,
  other: VarMetrics,
  tol: Tolerances,
  /** native 参与比较时为 true：近零实数指标用 series scale 容差 */
  scaleNearZero: boolean,
): MetricComparison[] {
  const out: MetricComparison[] = [];
  if (ref.kind === 'ac' && other.kind === 'ac') {
    // 指标缺失/非有限值必须可见（skip/not_comparable 条目），不得静默丢弃——
    // 否则"共同变量的指标全是 NaN"会退化为空比较（审计 §2.2）。
    const dcPair = [ref.dcGainDb, other.dcGainDb] as const;
    if (dcPair[0] === null && dcPair[1] === null) {
      out.push({ plot, variable, metric: 'dcGainDb', ref: null, other: null, diff: null, absDiff: null, tolerance: `±${tol.gainDbAbs} dB`, verdict: 'skip', note: 'both null' });
    } else if (dcPair[0] === null || dcPair[1] === null || !Number.isFinite(dcPair[0]!) || !Number.isFinite(dcPair[1]!)) {
      out.push(notComparable(plot, variable, 'dcGainDb', 'missing or non-finite', dcPair[0], dcPair[1]));
    } else {
      out.push(judgeDb(plot, variable, 'dcGainDb', dcPair[0], dcPair[1], tol));
    }
    if (Number.isFinite(ref.peakGainDb) && Number.isFinite(other.peakGainDb)) out.push(judgeDb(plot, variable, 'peakGainDb', ref.peakGainDb, other.peakGainDb, tol));
    else out.push(notComparable(plot, variable, 'peakGainDb', 'non-finite value', ref.peakGainDb, other.peakGainDb));
    out.push(judgeFreq(plot, variable, 'bw3dB', ref.bw3dB, other.bw3dB, tol));
    out.push(judgeFreq(plot, variable, 'unityGainFreq', ref.unityGainFreq, other.unityGainFreq, tol));
    const phPair = [ref.phaseAtBw, other.phaseAtBw] as const;
    if (phPair[0] !== null && phPair[1] !== null) {
      if (Number.isFinite(phPair[0]) && Number.isFinite(phPair[1])) out.push(judgePhase(plot, variable, 'phaseAtBw', phPair[0], phPair[1], tol));
      else out.push(notComparable(plot, variable, 'phaseAtBw', 'non-finite value', phPair[0], phPair[1]));
    } else if (!(phPair[0] === null && phPair[1] === null)) {
      out.push(notComparable(plot, variable, 'phaseAtBw', 'present in one solver only', phPair[0], phPair[1]));
    }
    return out;
  }
  if (ref.kind === 'noise' && other.kind === 'noise') {
    // 噪声比较契约（审计 §4.1/§4.2）：
    //  - 谱密度/积分 RMS 只做纯相对比较（noiseRelPct），不共用 valueAbs 绝对下限——
    //    噪声量级横跨多个数量级，绝对下限会把 50× 差异掩成 pass
    //  - 积分 RMS 要求两边实际积分带宽一致，否则不可比
    for (const key of ['densityAt1k', 'densityAt10'] as const) {
      const a = ref[key];
      const b = other[key];
      if (!Number.isFinite(a) || !Number.isFinite(b)) {
        out.push(notComparable(plot, variable, key, 'non-finite value', a, b));
        continue;
      }
      const rel = relPct(a, b);
      out.push({
        plot, variable, metric: key, ref: a, other: b,
        diff: rel, absDiff: Math.abs(b - a),
        tolerance: `±${tol.noiseRelPct}% (relative)`,
        verdict: rel <= tol.noiseRelPct ? 'pass' : 'fail',
      });
    }
    const a = ref.integratedRms;
    const b = other.integratedRms;
    if (!Number.isFinite(a) || !Number.isFinite(b)) {
      out.push(notComparable(plot, variable, 'integratedRms', 'non-finite value', a, b));
    } else if (!bandsClose(ref.integratedLo, other.integratedLo) || !bandsClose(ref.integratedHi, other.integratedHi)) {
      out.push(notComparable(
        plot, variable, 'integratedRms',
        `integration bands differ: ref=[${ref.integratedLo},${ref.integratedHi}] other=[${other.integratedLo},${other.integratedHi}]`,
        a, b,
      ));
    } else {
      const rel = relPct(a, b);
      out.push({
        plot, variable, metric: 'integratedRms', ref: a, other: b,
        diff: rel, absDiff: Math.abs(b - a),
        tolerance: `±${tol.noiseRelPct}% (relative, band [${ref.integratedLo},${ref.integratedHi}]Hz)`,
        verdict: rel <= tol.noiseRelPct ? 'pass' : 'fail',
      });
    }
    return out;
  }
  if (ref.kind === 'tran' || ref.kind === 'op' || ref.kind === 'dc') {
    if (other.kind !== 'tran' && other.kind !== 'op' && other.kind !== 'dc') {
      out.push({ plot, variable, metric: '(kind mismatch)', ref: null, other: null, diff: null, absDiff: null, tolerance: '-', verdict: 'warn', note: `${ref.kind} vs ${other.kind}` });
      return out;
    }
    const scale = scaleNearZero ? Math.max(seriesScaleOf(ref), seriesScaleOf(other)) : 0;
    for (const key of ['final', 'mean', 'rms', 'max', 'min'] as const) {
      const a = ref[key];
      const b = other[key];
      if (Number.isFinite(a) && Number.isFinite(b)) out.push(judgeValue(plot, variable, key, a, b, tol, scale));
      else out.push(notComparable(plot, variable, key, 'non-finite value', a, b));
    }
    if (ref.riseTime1090 !== null && other.riseTime1090 !== null) {
      out.push(judgeFreq(plot, variable, 'riseTime1090', ref.riseTime1090, other.riseTime1090, { ...tol, freqRelPct: 10 }));
    }
    return out;
  }
  out.push({ plot, variable, metric: '(kind mismatch)', ref: null, other: null, diff: null, absDiff: null, tolerance: '-', verdict: 'warn', note: `${ref.kind} vs ${other.kind}` });
  return out;
}

function worst(a: MetricVerdict, b: MetricVerdict): MetricVerdict {
  const rank: Record<MetricVerdict, number> = { fail: 5, not_comparable: 4, warn: 3, pass: 2, skip: 1 };
  return rank[a] >= rank[b] ? a : b;
}

const INITIAL_VERDICT: MetricVerdict = 'skip';

/**
 * 比对一个求解器与参考求解器的全部规范化指标。
 *
 * 裁决契约（审计 §2.2 回归）：
 *  - pass 必须由至少一项有效（有限值、同语义）的通过比较支撑；空比较不得 pass。
 *  - 无共同分析种类 / 无共同变量 / 全部指标非有限 → not_comparable。
 *  - 同 kind 多 plot（step/参数扫描产物）当前不支持按步号绑定 → 显式 not_comparable，
 *    不允许静默各取第一个 plot。
 *  - 单侧缺失变量（onlyInRef/onlyInOther）→ 至少 warn，保证可见。
 *  - native（固定步长）参与时启用专用容差档（`CompareOptions.nativeTolerance`），
 *    外部求解器之间的比较保持 DEFAULT_TOLERANCES 不变。
 */
export function compareSolverMetrics(
  referenceSolver: string,
  otherSolver: string,
  ref: SolverMetrics,
  other: SolverMetrics,
  tol: Tolerances = DEFAULT_TOLERANCES,
  opts: CompareOptions = {},
): SolverComparison {
  const metrics: MetricComparison[] = [];
  const onlyInRef: string[] = [];
  const onlyInOther: string[] = [];
  let verdict: MetricVerdict = INITIAL_VERDICT;

  const nativePair = opts.nativeTolerance !== false
    && (referenceSolver.trim().toLowerCase() === 'native' || otherSolver.trim().toLowerCase() === 'native');
  const effectiveTol: Tolerances = nativePair
    ? { ...tol, valueAbs: Math.max(tol.valueAbs, NATIVE_VALUE_ABS) }
    : tol;

  const refKinds = new Set(ref.plots.map((p) => p.kind));
  const otherKinds = new Set(other.plots.map((p) => p.kind));
  const sharedKinds = [...refKinds].filter((k) => k !== 'other' && otherKinds.has(k));

  for (const kind of sharedKinds) {
    const refPlots = ref.plots.filter((p) => p.kind === kind);
    const otherPlots = other.plots.filter((p) => p.kind === kind);
    if (refPlots.length > 1 || otherPlots.length > 1) {
      metrics.push(notComparable(
        kind, '*', '(plot binding)',
        `multiple ${kind} plots (ref=${refPlots.length}, other=${otherPlots.length}); step/param binding not supported yet — refusing silent first-plot pick`,
      ));
      verdict = worst(verdict, 'not_comparable');
      continue;
    }
    const rp = refPlots[0];
    const op = otherPlots[0];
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
      for (const mc of compareVarMetrics(rp.plotname || kind, v, rv, ov, effectiveTol, nativePair)) {
        metrics.push(mc);
        verdict = worst(verdict, mc.verdict);
      }
    }
  }

  const validComparisons = metrics.filter((m) => m.verdict === 'pass' || m.verdict === 'fail').length;
  if (validComparisons === 0) {
    // 没有任何有效比较：种类不同 / 变量不相交 / 全部非有限值 → 明确不可比较，绝不 pass。
    // （单侧多出的变量（如 LTspice 默认保存的 i(c1)/i(r1)）属于方言差异：
    //   通过 onlyInRef/onlyInOther 保持可见，但不把有效的共同信号比较压成失败。）
    verdict = worst(verdict, 'not_comparable');
  }
  return { solver: otherSolver, verdict, metrics, onlyInRef, onlyInOther };
}
