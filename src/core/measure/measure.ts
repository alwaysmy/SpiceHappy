import type { RawPlot, Series } from '../raw/types.js';

/**
 * Measurement semantic layer: turns raw waveforms into the structured numbers
 * an LLM (or human) actually asks for — gain, bandwidth, phase margin proxy,
 * overshoot, rise time — so results never have to be eyeballed from raw data.
 */

export function db20(mag: number): number {
  return 20 * Math.log10(Math.max(mag, Number.MIN_VALUE));
}

/**
 * The plot axis (frequency/time) as a real array. LTspice stores the AC
 * frequency axis as a complex value with zero imaginary part, so unwrap it.
 */
function axisReal(plot: RawPlot): Float64Array | null {
  const axis = plot.series[0];
  if (!axis) return null;
  return axis.kind === 'real' ? axis.data : axis.re;
}

export function linearToDeg(phaseRad: number): number {
  return (phaseRad * 180) / Math.PI;
}

/** Magnitude (linear) of a series entry. */
export function magAt(s: Series, i: number): number {
  if (s.kind === 'real') return Math.abs(s.data[i] ?? 0);
  const re = s.re[i] ?? 0;
  const im = s.im[i] ?? 0;
  return Math.hypot(re, im);
}

export function phaseDegAt(s: Series, i: number): number {
  if (s.kind === 'real') return 0;
  return linearToDeg(Math.atan2(s.im[i] ?? 0, s.re[i] ?? 0));
}

/** Interpolated gain (dB) at a given axis position (e.g. frequency) on a log axis. */
export function gainDbAtAxis(plot: RawPlot, axisPos: number): number | null {
  const axis = axisReal(plot);
  const values = plot.series[1];
  if (!axis || !values) return null;
  const logPos = Math.log10(axisPos);
  for (let i = 1; i < plot.nPoints; i++) {
    const lo = Math.log10(axis[i - 1]!);
    const hi = Math.log10(axis[i]!);
    if (logPos >= Math.min(lo, hi) && logPos <= Math.max(lo, hi)) {
      const frac = (logPos - lo) / (hi - lo);
      const loDb = db20(magAt(values, i - 1));
      const hiDb = db20(magAt(values, i));
      return loDb + frac * (hiDb - loDb);
    }
  }
  return null;
}

export function findCrossing(
  plot: RawPlot,
  varIndex: number,
  targetDb: number,
  rising: boolean,
): number | null {
  const axis = axisReal(plot);
  const values = plot.series[varIndex];
  if (!axis || !values) return null;
  for (let i = 1; i < plot.nPoints; i++) {
    const prev = db20(magAt(values, i - 1));
    const curr = db20(magAt(values, i));
    const crossed = rising ? prev < targetDb && curr >= targetDb : prev > targetDb && curr <= targetDb;
    if (crossed) {
      // Log-interpolate on the dB curve.
      const frac = (targetDb - prev) / (curr - prev || Number.EPSILON);
      const logLo = Math.log10(axis[i - 1]!);
      const logHi = Math.log10(axis[i]!);
      return 10 ** (logLo + frac * (logHi - logLo));
    }
  }
  return null;
}

export interface AcMeasures {
  analysis: 'ac';
  peakGainDb: number;
  peakGainFreq: number;
  /** -3 dB bandwidth relative to the peak gain (Hz). */
  bandwidth3dB: number | null;
  /** Unity-gain (0 dB) crossing frequency (Hz). */
  unityGainFreq: number | null;
  /** Gain and phase at specific frequencies of interest. */
  gainDbAtDcEdge: number | null;
  phaseAtBandwidth: number | null;
}

export function measureAc(plot: RawPlot, varIndex = 1): AcMeasures | null {
  const axis = axisReal(plot);
  const values = plot.series[varIndex];
  if (!axis || !values) return null;
  let peakIdx = 0;
  let peakDb = -Infinity;
  let minDb = Infinity;
  for (let i = 0; i < plot.nPoints; i++) {
    const g = db20(magAt(values, i));
    if (g > peakDb) {
      peakDb = g;
      peakIdx = i;
    }
    if (g < minDb) minDb = g;
  }
  const target = peakDb - 3;
  // Bandwidth: -3dB point after the peak (high-side); if peak is at DC edge,
  // this is the classic LPF cutoff.
  const bw = findCrossingAfter(plot, varIndex, target, peakIdx);
  // 审计 §6: 初始增益高于 0dB 的低通响应是【下降】穿越——方向按初值自动判定；
  // 整段平坦（例如 0 dB 输入源）或始终在 0 dB 单侧（例如 0 dB 起点滚降的无源 LPF，
  // 浮点尾差 ±1e-15 dB 不应误触发紧贴起点的伪穿越）均不存在真实 0 dB 穿越。
  const crossesUnity =
    Number.isFinite(peakDb) &&
    Number.isFinite(minDb) &&
    peakDb - minDb >= 1e-6 &&
    peakDb > 1e-6 &&
    minDb < -1e-6;
  const unity = crossesUnity ? findCrossing(plot, varIndex, 0, db20(magAt(values, 0)) < 0) : null;
  return {
    analysis: 'ac',
    peakGainDb: peakDb,
    peakGainFreq: axis[peakIdx] ?? 0,
    bandwidth3dB: bw,
    unityGainFreq: unity,
    gainDbAtDcEdge: db20(magAt(values, 0)),
    phaseAtBandwidth: bw !== null ? phaseAtFreq(plot, bw, varIndex) : null,
  };
}

function findCrossingAfter(plot: RawPlot, varIndex: number, targetDb: number, fromIdx: number): number | null {
  const axis = axisReal(plot);
  const values = plot.series[varIndex];
  if (!axis || !values) return null;
  for (let i = fromIdx + 1; i < plot.nPoints; i++) {
    const prev = db20(magAt(values, i - 1));
    const curr = db20(magAt(values, i));
    if (prev > targetDb && curr <= targetDb) {
      const frac = (targetDb - prev) / (curr - prev || Number.EPSILON);
      const logLo = Math.log10(axis[i - 1]!);
      const logHi = Math.log10(axis[i]!);
      return 10 ** (logLo + frac * (logHi - logLo));
    }
  }
  return null;
}

export function phaseAtFreq(plot: RawPlot, freq: number, varIndex = 1): number | null {
  const axis = axisReal(plot);
  const values = plot.series[varIndex];
  if (!axis || !values) return null;
  const logF = Math.log10(freq);
  for (let i = 1; i < plot.nPoints; i++) {
    const lo = Math.log10(axis[i - 1]!);
    const hi = Math.log10(axis[i]!);
    if (logF >= Math.min(lo, hi) && logF <= Math.max(lo, hi)) {
      const frac = (logF - lo) / (hi - lo || Number.EPSILON);
      const p0 = phaseDegAt(values, i - 1);
      let p1 = phaseDegAt(values, i);
      // 审计 §6: ±180° 卷绕段的线性插值会得 0°——先 unwrap 再插值
      if (p1 - p0 > 180) p1 -= 360;
      else if (p1 - p0 < -180) p1 += 360;
      const out = p0 + frac * (p1 - p0);
      // 归一化回 (-180, 180]
      let norm = out;
      while (norm > 180) norm -= 360;
      while (norm <= -180) norm += 360;
      return norm;
    }
  }
  return null;
}

export interface TranMeasures {
  analysis: 'tran';
  min: number;
  max: number;
  final: number;
  /** Overshoot of max above final, in percent of final span from min. */
  overshootPct: number | null;
  /** Time to rise from 10% to 90% of the final-step amplitude (s). */
  riseTime1090: number | null;
  /** 50% propagation delay from simulation start (s). */
  t50: number | null;
  mean: number;
  rms: number;
}

/** Shared by full waveform measurement and the native MC scalar fast path. */
export function timeWeightedMoments(
  t: Float64Array, data: Float64Array, n = data.length,
): Pick<TranMeasures, 'mean' | 'rms'> {
  // 时间加权均值/RMS（梯形积分）——不同求解器存的点数不同，算术平均不可跨求解器
  // 比对；积分形式与采样密度无关。时间轴非单调或零跨度时退化回算术平均。
  let sum = 0;
  let sumSq = 0;
  let totalDt = 0;
  let monotonic = true;
  for (let i = 1; i < n; i++) {
    const dt = t[i]! - t[i - 1]!;
    if (dt < 0) {
      monotonic = false;
      break;
    }
    sum += 0.5 * (data[i - 1]! + data[i]!) * dt;
    sumSq += 0.5 * (data[i - 1]! * data[i - 1]! + data[i]! * data[i]!) * dt;
    totalDt += dt;
  }
  const mean = monotonic && totalDt > 0 ? sum / totalDt : data[0] !== undefined ? avg(data, n) : 0;
  const rms = monotonic && totalDt > 0 ? Math.sqrt(sumSq / totalDt) : Math.sqrt(avgSq(data, n));
  return { mean, rms };
}

export interface TranTimeCache {
  dt: Float64Array;
  totalDt: number;
  monotonic: boolean;
  nPoints: number;
}

/** Precompute axis step widths once per plot for reuse across all series in `extractMetrics`. */
export function buildTranTimeCache(plot: RawPlot): TranTimeCache | null {
  const axis = plot.series[0];
  if (!axis || axis.kind !== 'real') return null;
  const n = plot.nPoints;
  const t = axis.data;
  const dt = new Float64Array(Math.max(0, n - 1));
  let totalDt = 0;
  let monotonic = true;
  for (let i = 1; i < n; i++) {
    const d = t[i]! - t[i - 1]!;
    if (d < 0) {
      monotonic = false;
      break;
    }
    dt[i - 1] = d;
    totalDt += d;
  }
  return { dt, totalDt, monotonic, nPoints: n };
}

export function measureTran(plot: RawPlot, varIndex = 1, timeCache?: TranTimeCache | null): TranMeasures | null {
  const axis = plot.series[0];
  const s = plot.series[varIndex];
  if (!axis || !s || axis.kind !== 'real' || s.kind !== 'real') return null;
  const data = s.data;
  const t = axis.data;
  const n = plot.nPoints;
  if (n <= 0) return null;

  const start = data[0]!;
  let min = start;
  let max = start;
  let mean: number;
  let rms: number;

  if (timeCache && timeCache.nPoints === n) {
    if (timeCache.monotonic && timeCache.totalDt > 0) {
      const dtArr = timeCache.dt;
      let sum = 0;
      let sumSq = 0;
      let prev = start;
      let prevSq = prev * prev;
      for (let i = 1; i < n; i++) {
        const v = data[i]!;
        if (v < min) min = v;
        if (v > max) max = v;
        const dt = dtArr[i - 1]!;
        const vSq = v * v;
        sum += 0.5 * (prev + v) * dt;
        sumSq += 0.5 * (prevSq + vSq) * dt;
        prev = v;
        prevSq = vSq;
      }
      mean = sum / timeCache.totalDt;
      rms = Math.sqrt(sumSq / timeCache.totalDt);
    } else {
      let sum = start;
      let sumSq = start * start;
      for (let i = 1; i < n; i++) {
        const v = data[i]!;
        if (v < min) min = v;
        if (v > max) max = v;
        sum += v;
        sumSq += v * v;
      }
      mean = sum / n;
      rms = Math.sqrt(sumSq / n);
    }
  } else {
    let sum = 0;
    let sumSq = 0;
    let totalDt = 0;
    let monotonic = true;
    let prev = start;
    let prevSq = prev * prev;
    for (let i = 1; i < n; i++) {
      const v = data[i]!;
      if (v < min) min = v;
      if (v > max) max = v;
      if (monotonic) {
        const dt = t[i]! - t[i - 1]!;
        if (dt < 0) {
          monotonic = false;
        } else {
          const vSq = v * v;
          sum += 0.5 * (prev + v) * dt;
          sumSq += 0.5 * (prevSq + vSq) * dt;
          totalDt += dt;
          prevSq = vSq;
        }
      }
      prev = v;
    }
    mean = monotonic && totalDt > 0 ? sum / totalDt : avg(data, n);
    rms = monotonic && totalDt > 0 ? Math.sqrt(sumSq / totalDt) : Math.sqrt(avgSq(data, n));
  }

  const final = data[n - 1]!;
  const span = max - min;

  // 10/90% rise time on the FINAL-STEP amplitude (first sample → last sample),
  // 与接口注释一致（审计 §6：旧实现用 min/max 振幅，[0,1,2,1] 波形给 1.6 而非 0.8）。
  const step = final - start;
  const scale = Math.max(span, Math.abs(start), Math.abs(final));
  const hasRisingStep = step > 0 && span > 0 && step > 1e-9 * scale;

  let t10: number | null = null;
  let t90: number | null = null;
  let t50: number | null = null;
  if (hasRisingStep) {
    // Rise/fall time is only meaningful for a monotonic final step. A periodic
    // waveform (sine, rectified current, ringing) crosses the levels many times;
    // reporting the first crossing would invent a number, so return null.
    let reversals = 0;
    let direction = 0;
    const eps = scale > 0 ? 1e-12 * scale : 0;
    for (let i = 1; i < n; i++) {
      const d = data[i]! - data[i - 1]!;
      if (Math.abs(d) <= eps) continue;
      const sign = d > 0 ? 1 : -1;
      if (direction === 0) direction = sign;
      else if (sign !== direction) {
        reversals++;
        direction = sign;
        if (reversals > 1) break;
      }
    }
    if (reversals <= 1) {
      const level10 = start + 0.1 * step;
      const level90 = start + 0.9 * step;
      const level50 = start + 0.5 * step;
      for (let i = 1; i < n; i++) {
        const prev = data[i - 1]!;
        const curr = data[i]!;
        if (t10 === null && prev < level10 && curr >= level10) t10 = interpTime(t, data, i, level10);
        if (t50 === null && prev < level50 && curr >= level50) t50 = interpTime(t, data, i, level50);
        if (t90 === null && prev < level90 && curr >= level90) t90 = interpTime(t, data, i, level90);
        if (t10 !== null && t50 !== null && t90 !== null) break;
      }
    }
  }
  const riseTime1090 = t10 !== null && t90 !== null && t90 > t10 ? t90 - t10 : null;

  return {
    analysis: 'tran',
    min,
    max,
    final,
    overshootPct: span > 0 && final > min ? ((max - final) / (final - min)) * 100 : null,
    riseTime1090,
    t50,
    mean,
    rms,
  };
}

function avg(data: Float64Array, n: number): number {
  let s = 0;
  for (let i = 0; i < n; i++) s += data[i]!;
  return s / n;
}

function avgSq(data: Float64Array, n: number): number {
  let s = 0;
  for (let i = 0; i < n; i++) s += data[i]! * data[i]!;
  return s / n;
}

function interpTime(t: Float64Array, v: Float64Array, i: number, level: number): number {
  const v0 = v[i - 1]!;
  const v1 = v[i]!;
  const frac = (level - v0) / (v1 - v0 || Number.EPSILON);
  return (t[i - 1] ?? 0) + frac * ((t[i] ?? 0) - (t[i - 1] ?? 0));
}
