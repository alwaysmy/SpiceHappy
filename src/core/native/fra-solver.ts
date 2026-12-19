/**
 * Native Time-Domain Frequency Response Analysis (FRA) solver.
 *
 * Directly compatible with LTspice 24 exported FRA netlists:
 *   - `@<name> <n+> <n-> [zm] [delay=...] [fstart=...] [fend=...] [oct=...|dec=...|lin=...|flist=...]
 *                         [fcoarse=...] [nmax=...] [pp0=...] [pp1=...] [f0=...] [f1=...]
 *                         [tavgmin=...] [tsettle=...] [acmag=...] [enabled=0|1]`
 *   - `&<name> <num+> <num-> <den+> <den->`
 *   - `.fra [startup]`
 *
 * Executes a single continuous transient simulation with per-frequency adaptive step
 * caps and exact breakpoint locking (`tStart`, `tMeasStart`, `tEnd`), computing
 * complex phasors on-the-fly via exact piecewise-linear analytic Fourier quadrature
 * on the raw unfiltered waveforms.
 */

import type { RawPlot, Series } from '../raw/types.js';
import { NativeCircuit, type NativeEngineOptions } from './circuit.js';
import type {
  NativeElement,
  NativeFraAnalyzer,
  NativeFraProbe,
  NativeFraSegment,
  NativeNetlist,
} from './netlist.js';
import type { TranFraHook } from './tran-solver.js';

export interface FraMarginSummary {
  analyzer: string;
  crossoverHz?: number;
  phaseMarginDeg?: number;
  gainMarginDb?: number;
  gainMarginHz?: number;
}

export interface FraRunResult {
  plots: RawPlot[];
  margins: FraMarginSummary[];
  warnings: string[];
}

interface FraScheduledPoint {
  freq: number;
  pp: number;
  amp: number;
  tStart: number;
  tMeasStart: number;
  tEnd: number;
  hMax: number;
}

const MAX_FRA_POINTS = 2000;
const INV_SQRT3 = 1 / Math.sqrt(3);
const GL_U1 = 0.5 * (1 - INV_SQRT3);
const GL_U2 = 0.5 * (1 + INV_SQRT3);

/** Build sorted, deduplicated frequency grid (Hz) for an `@` FRA analyzer. */
export function buildFraFrequencyGrid(analyzer: NativeFraAnalyzer): number[] {
  let raw: number[] = [];

  if (analyzer.flist && analyzer.flist.length > 0) {
    for (const f of analyzer.flist) {
      if (!Number.isFinite(f) || !(f > 0)) {
        throw new Error(`FRA analyzer @${analyzer.name}: flist contains non-positive frequency ${f}`);
      }
      raw.push(f);
    }
  } else {
    const fstart = analyzer.fstart ?? 100;
    const fend = analyzer.fend ?? 100e3;
    if (!(fstart > 0) || !(fend >= fstart)) {
      throw new Error(`FRA analyzer @${analyzer.name}: invalid frequency range fstart=${fstart}, fend=${fend}`);
    }
    if (fstart === fend) {
      raw = [fstart];
    } else if (analyzer.lin !== undefined) {
      const n = analyzer.lin;
      if (!Number.isInteger(n) || n < 2) {
        throw new Error(`FRA analyzer @${analyzer.name}: lin must be an integer >= 2 when fstart < fend (got ${n})`);
      }
      if (n > MAX_FRA_POINTS) {
        throw new Error(`FRA analyzer @${analyzer.name}: lin=${n} exceeds max ${MAX_FRA_POINTS} points`);
      }
      const step = (fend - fstart) / (n - 1);
      for (let i = 0; i < n; i++) raw.push(i === n - 1 ? fend : fstart + i * step);
    } else if (analyzer.dec !== undefined) {
      const ppd = analyzer.dec;
      if (!(ppd > 0)) throw new Error(`FRA analyzer @${analyzer.name}: dec must be positive`);
      const ratio = Math.pow(10, 1 / ppd);
      let f = fstart;
      while (f < fend * (1 - 1e-9)) {
        raw.push(f);
        if (raw.length >= MAX_FRA_POINTS) {
          throw new Error(`FRA analyzer @${analyzer.name}: frequency grid exceeds max ${MAX_FRA_POINTS} points`);
        }
        f *= ratio;
      }
      raw.push(fend);
    } else {
      const oct = analyzer.oct ?? 4;
      if (!(oct > 0)) throw new Error(`FRA analyzer @${analyzer.name}: oct must be positive`);
      const fcoarse = analyzer.fcoarse;
      if (fcoarse !== undefined && fcoarse > fstart && fcoarse < fend) {
        const coarseOct = Math.max(1, Math.min(2, oct * 0.5));
        const coarseRatio = Math.pow(2, 1 / coarseOct);
        let f = fstart;
        while (f < fcoarse * (1 - 1e-9)) {
          raw.push(f);
          if (raw.length >= MAX_FRA_POINTS) {
            throw new Error(`FRA analyzer @${analyzer.name}: frequency grid exceeds max ${MAX_FRA_POINTS} points`);
          }
          f *= coarseRatio;
        }
        const fineRatio = Math.pow(2, 1 / oct);
        f = fcoarse;
        while (f < fend * (1 - 1e-9)) {
          raw.push(f);
          if (raw.length >= MAX_FRA_POINTS) {
            throw new Error(`FRA analyzer @${analyzer.name}: frequency grid exceeds max ${MAX_FRA_POINTS} points`);
          }
          f *= fineRatio;
        }
        raw.push(fend);
      } else {
        const ratio = Math.pow(2, 1 / oct);
        let f = fstart;
        while (f < fend * (1 - 1e-9)) {
          raw.push(f);
          if (raw.length >= MAX_FRA_POINTS) {
            throw new Error(`FRA analyzer @${analyzer.name}: frequency grid exceeds max ${MAX_FRA_POINTS} points`);
          }
          f *= ratio;
        }
        raw.push(fend);
      }
    }
  }

  raw.sort((a, b) => a - b);
  const out: number[] = [];
  for (const f of raw) {
    if (out.length === 0 || (f - out[out.length - 1]!) / out[out.length - 1]! > 1e-9) {
      out.push(f);
    }
  }
  if (out.length > MAX_FRA_POINTS) {
    throw new Error(`FRA analyzer @${analyzer.name}: frequency grid (${out.length}) exceeds max ${MAX_FRA_POINTS} points`);
  }
  return out;
}

/** Peak-to-peak injection amplitude at frequency `f` (Hz). */
function fraPpAt(analyzer: NativeFraAnalyzer, f: number): number {
  const pp0 = analyzer.pp0 ?? 10e-3;
  if (!(pp0 > 0)) throw new Error(`FRA analyzer @${analyzer.name}: pp0 must be positive`);
  const { pp1, f0, f1 } = analyzer;
  if (pp1 !== undefined && pp1 > 0 && f0 !== undefined && f1 !== undefined && f0 > 0 && f1 > f0) {
    if (f <= f0) return pp0;
    if (f >= f1) return pp1;
    const alpha = Math.log(f / f0) / Math.log(f1 / f0);
    return pp0 + alpha * (pp1 - pp0);
  }
  return pp0;
}

/** Cycle cap `nmax` at frequency `f` (supports scalar `nmax` and piecewise `(f, n)` pairs). */
function fraNmaxAt(analyzer: NativeFraAnalyzer, f: number): number {
  const pairs = analyzer.nmaxPairs;
  if (pairs && pairs.length > 0) {
    if (f <= pairs[0]![0]) return Math.max(1, Math.round(pairs[0]![1]));
    if (f >= pairs[pairs.length - 1]![0]) return Math.max(1, Math.round(pairs[pairs.length - 1]![1]));
    for (let i = 0; i < pairs.length - 1; i++) {
      const [fa, na] = pairs[i]!;
      const [fb, nb] = pairs[i + 1]!;
      if (f >= fa && f <= fb) {
        if (fb <= fa || fa <= 0) return Math.max(1, Math.round(na));
        const alpha = Math.log(f / fa) / Math.log(fb / fa);
        return Math.max(1, Math.round(na + alpha * (nb - na)));
      }
    }
  }
  if (analyzer.nmax !== undefined && analyzer.nmax > 0) {
    return Math.max(1, Math.round(analyzer.nmax));
  }
  return 8;
}

/** Build exact time-domain sweep schedule for one `@` analyzer. */
function buildFraSchedule(
  analyzer: NativeFraAnalyzer,
  freqs: readonly number[],
  effectiveDelay: number,
): { points: FraScheduledPoint[]; segments: NativeFraSegment[]; tstop: number } {
  const points: FraScheduledPoint[] = [];
  const segments: NativeFraSegment[] = [];
  let cursor = effectiveDelay;

  for (let k = 0; k < freqs.length; k++) {
    const freq = freqs[k]!;
    const period = 1 / freq;
    const pp = fraPpAt(analyzer, freq);
    const amp = 0.5 * pp;

    let nSettle: number;
    if (analyzer.tsettle !== undefined) {
      nSettle = analyzer.tsettle <= 0 ? 0 : Math.max(1, Math.ceil(analyzer.tsettle * freq));
    } else {
      nSettle = 2;
    }

    const nCap = fraNmaxAt(analyzer, freq);
    const nWant =
      analyzer.tavgmin > 0
        ? Math.max(2, Math.ceil(analyzer.tavgmin * freq))
        : Math.max(2, Math.min(nCap, 4));
    const nMeas = Math.max(1, Math.min(nCap, nWant));

    const tStart = cursor;
    const tMeasStart = tStart + nSettle * period;
    const tEnd = tMeasStart + nMeas * period;
    const hMax = period / 64;

    points.push({ freq, pp, amp, tStart, tMeasStart, tEnd, hMax });
    segments.push({ tStart, tEnd, freq, amp });
    cursor = tEnd;
  }

  return { points, segments, tstop: cursor };
}

/**
 * Accumulate exact analytic Fourier integrals on a linear segment `[a, b]`
 * of signal `y(t)` against `cos(w*(t - tStart))` and `sin(w*(t - tStart))`.
 *
 * Uses 2-point Gauss-Legendre when `w*(b - a) < 1e-3` to avoid catastrophic
 * cancellation, and exact integration-by-parts closed form otherwise.
 */
function accumLinearFourier(
  a: number,
  b: number,
  ya: number,
  yb: number,
  tStart: number,
  omega: number,
  reOut: Float64Array,
  imOut: Float64Array,
  idx: number,
): void {
  const h = b - a;
  if (!(h > 0)) return;
  const dTheta = omega * h;
  const thetaA = omega * (a - tStart);

  if (dTheta < 1e-3) {
    const dy = yb - ya;
    const y1 = ya + GL_U1 * dy;
    const y2 = ya + GL_U2 * dy;
    const th1 = thetaA + GL_U1 * dTheta;
    const th2 = thetaA + GL_U2 * dTheta;
    const halfH = 0.5 * h;
    // Re(Y) ~ integral y*sin(w*tau), Im(Y) ~ integral y*cos(w*tau)
    reOut[idx]! += halfH * (y1 * Math.sin(th1) + y2 * Math.sin(th2));
    imOut[idx]! += halfH * (y1 * Math.cos(th1) + y2 * Math.cos(th2));
    return;
  }

  const thetaB = omega * (b - tStart);
  const sinA = Math.sin(thetaA);
  const cosA = Math.cos(thetaA);
  const sinB = Math.sin(thetaB);
  const cosB = Math.cos(thetaB);
  const invW = 1 / omega;
  const slopeOverW2 = (yb - ya) / (omega * omega * h);

  const intCos = (yb * sinB - ya * sinA) * invW + slopeOverW2 * (cosB - cosA);
  const intSin = (-yb * cosB + ya * cosA) * invW + slopeOverW2 * (sinB - sinA);

  reOut[idx]! += intSin;
  imOut[idx]! += intCos;
}

/** Complex division `(ar + j*ai) / (br + j*bi)` with zero-denominator guard (`NaN` instead of silent `0`). */
function complexDiv(ar: number, ai: number, br: number, bi: number): [number, number] {
  if (!Number.isFinite(ar) || !Number.isFinite(ai) || !Number.isFinite(br) || !Number.isFinite(bi)) {
    return [Number.NaN, Number.NaN];
  }
  const denom = br * br + bi * bi;
  if (!(denom > 1e-300)) return [Number.NaN, Number.NaN];
  return [(ar * br + ai * bi) / denom, (ai * br - ar * bi) / denom];
}

/** Wrap angle in degrees into `(-180, 180]`. */
function wrapDeg(deg: number): number {
  let d = ((deg + 180) % 360 + 360) % 360 - 180;
  if (d <= -180) d += 360;
  return d;
}

/** Extract 0 dB gain crossover (Phase Margin) and 0 deg phase crossover (Gain Margin) from `-L(jw)`. */
function extractLoopMargins(
  analyzerName: string,
  freqs: Float64Array,
  gainRe: Float64Array,
  gainIm: Float64Array,
): FraMarginSummary {
  const out: FraMarginSummary = { analyzer: analyzerName };
  const n = freqs.length;
  if (n < 2) return out;

  const magDb = new Float64Array(n);
  const phaseDeg = new Float64Array(n);
  const valid = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const gr = gainRe[i]!;
    const gi = gainIm[i]!;
    if (!Number.isFinite(gr) || !Number.isFinite(gi)) continue;
    valid[i] = 1;
    const mag = Math.hypot(gr, gi);
    magDb[i] = mag > 1e-30 ? 20 * Math.log10(mag) : -600;
    phaseDeg[i] = wrapDeg((Math.atan2(gi, gr) * 180) / Math.PI);
  }

  // First downward 0 dB crossing -> crossover frequency & Phase Margin.
  // Because gain = V(n+)/V(n-) = -L(jw), wrapped phase at 0 dB in (-180, 180] IS directly Phase Margin!
  for (let i = 0; i < n - 1; i++) {
    if (!valid[i] || !valid[i + 1]) continue;
    const g0 = magDb[i]!;
    const g1 = magDb[i + 1]!;
    if (g0 >= 0 && g1 <= 0 && g0 > g1) {
      const alpha = g0 / (g0 - g1);
      const logF = Math.log10(freqs[i]!) + alpha * (Math.log10(freqs[i + 1]!) - Math.log10(freqs[i]!));
      out.crossoverHz = Math.pow(10, logF);
      // Shortest-arc phase interpolation
      let dp = phaseDeg[i + 1]! - phaseDeg[i]!;
      if (dp > 180) dp -= 360;
      if (dp < -180) dp += 360;
      out.phaseMarginDeg = wrapDeg(phaseDeg[i]! + alpha * dp);
      break;
    }
  }

  // Gain margin: where phase of -L(jw) crosses 0 deg (i.e. L(jw) crosses -180 deg)
  for (let i = 0; i < n - 1; i++) {
    if (!valid[i] || !valid[i + 1]) continue;
    const p0 = phaseDeg[i]!;
    const p1 = phaseDeg[i + 1]!;
    if (p0 === 0) {
      out.gainMarginHz = freqs[i]!;
      out.gainMarginDb = -magDb[i]!;
      break;
    }
    // Avoid wrap jumps across +/-180 deg
    if (p0 > 0 && p1 <= 0 && p0 - p1 < 180) {
      const alpha = p0 / (p0 - p1);
      const logF = Math.log10(freqs[i]!) + alpha * (Math.log10(freqs[i + 1]!) - Math.log10(freqs[i]!));
      out.gainMarginHz = Math.pow(10, logF);
      const gAtCross = magDb[i]! + alpha * (magDb[i + 1]! - magDb[i]!);
      out.gainMarginDb = -gAtCross;
      break;
    }
  }

  return out;
}

/** Run native time-domain `.fra` analysis across all enabled `@<name>` analyzers. */
export function runNativeFraAnalysis(
  parsed: NativeNetlist,
  card: string,
  startup: boolean,
  opts: NativeEngineOptions = {},
): FraRunResult {
  const analyzers = parsed.fraAnalyzers ?? [];
  if (analyzers.length === 0) {
    throw new Error('native backend: .fra requires at least one @<name> FRA analyzer element in the netlist');
  }
  const active = analyzers.filter((a) => a.enabled);
  if (active.length === 0) {
    throw new Error('native backend: .fra found no enabled @<name> analyzer (all have enabled=0)');
  }
  const probes: readonly NativeFraProbe[] = parsed.fraProbes ?? [];

  const plots: RawPlot[] = [];
  const margins: FraMarginSummary[] = [];
  const warnings: string[] = [];

  const allFraElementIndices = new Set<number>();
  for (const a of analyzers) {
    if (a.sourceElementIndex !== undefined) allFraElementIndices.add(a.sourceElementIndex);
  }

  for (const analyzer of active) {
    const freqs = buildFraFrequencyGrid(analyzer);
    // Decouple startup ramp (20 us) from user delay: never shrink rampTime below 20 us.
    const rampTime = startup ? 20e-6 : 0;
    const effectiveDelay = Math.max(analyzer.delay, rampTime);
    const { points, segments, tstop } = buildFraSchedule(analyzer, freqs, effectiveDelay);

    // Clone elements using exact `sourceElementIndex` so user-named sources (e.g. `I__FRA_Z`)
    // can never be hijacked or duplicated by string-name matching.
    const clonedElements: NativeElement[] = parsed.elements.map((el, elIdx) => {
      if (analyzer.sourceElementIndex !== undefined ? elIdx === analyzer.sourceElementIndex : el.name === analyzer.sourceName) {
        return { ...el, source: { kind: 'fra_sweep', segments } };
      }
      if (allFraElementIndices.has(elIdx)) {
        const { source: _omit, ...rest } = el;
        return { ...rest, value: 0 };
      }
      if (startup && (el.kind === 'V' || el.kind === 'I') && !el.source && el.value !== 0) {
        return { ...el, source: { kind: 'startup_ramp', dcValue: el.value, rampTime } };
      }
      return el;
    });

    const fraNetlist: NativeNetlist = {
      ...parsed,
      elements: clonedElements,
    };

    const circuit = new NativeCircuit(fraNetlist, opts);
    try {
      const nodeIdx = new Map<string, number>();
      for (let i = 0; i < circuit.nodes.length; i++) nodeIdx.set(circuit.nodes[i]!, i);

      const resolveNode = (name: string): number => {
        if (!name || name === '0' || name === 'gnd') return -1;
        const idx = nodeIdx.get(name);
        if (idx === undefined) {
          throw new Error(`FRA analyzer/probe references unknown node '${name}'`);
        }
        return idx;
      };

      const aPosIdx = resolveNode(analyzer.nPos);
      const aNegIdx = resolveNode(analyzer.nNeg);

      const probeSpecs = probes.map((p) => ({
        name: p.name,
        numPos: resolveNode(p.numPos),
        numNeg: resolveNode(p.numNeg),
        denPos: resolveNode(p.denPos),
        denNeg: resolveNode(p.denNeg),
      }));

      // Track every unique non-ground node index we need to demodulate
      const trackedSet = new Set<number>();
      if (aPosIdx >= 0) trackedSet.add(aPosIdx);
      if (aNegIdx >= 0) trackedSet.add(aNegIdx);
      for (const ps of probeSpecs) {
        if (ps.numPos >= 0) trackedSet.add(ps.numPos);
        if (ps.numNeg >= 0) trackedSet.add(ps.numNeg);
        if (ps.denPos >= 0) trackedSet.add(ps.denPos);
        if (ps.denNeg >= 0) trackedSet.add(ps.denNeg);
      }
      const trackedNodes = [...trackedSet];
      const trackedSlot = new Map<number, number>();
      for (let i = 0; i < trackedNodes.length; i++) trackedSlot.set(trackedNodes[i]!, i);

      const nFreq = points.length;
      const nTracked = trackedNodes.length;
      // Flat [freqIdx * nTracked + slot] Fourier accumulators + centered first moment `accMom`
      // for exact 2x2 continuous-time OLS joint linear-drift + fundamental demodulation
      // (eliminates pure linear DC drift exactly while rejecting high-frequency switching ripple).
      const accRe = new Float64Array(nFreq * nTracked);
      const accIm = new Float64Array(nFreq * nTracked);
      const accMom = new Float64Array(nFreq * nTracked);
      const coveredTime = new Float64Array(nFreq);

      // Build exact breakpoints: rampTime, delay, and for each frequency tStart, tMeasStart, tEnd
      const extraBreakpoints: number[] = [];
      if (rampTime > 0 && rampTime < tstop) extraBreakpoints.push(rampTime);
      if (effectiveDelay > 0 && effectiveDelay < tstop) extraBreakpoints.push(effectiveDelay);
      for (let k = 0; k < nFreq; k++) {
        const pt = points[k]!;
        if (pt.tStart > 0 && pt.tStart < tstop) extraBreakpoints.push(pt.tStart);
        if (pt.tMeasStart > 0 && pt.tMeasStart < tstop) extraBreakpoints.push(pt.tMeasStart);
        if (pt.tEnd > 0 && pt.tEnd < tstop) extraBreakpoints.push(pt.tEnd);
      }

      // Dynamic step cap lookup with monotonic cursor (fast O(1) amortized)
      let segCursor = 0;
      const segmentHMax = (t: number): number => {
        if (t < effectiveDelay) {
          if (rampTime > 0 && t < rampTime) return rampTime / 20;
          return Math.max(effectiveDelay / 50, points[0]!.hMax);
        }
        while (segCursor < nFreq - 1 && t >= points[segCursor]!.tEnd) segCursor++;
        while (segCursor > 0 && t < points[segCursor]!.tStart) segCursor--;
        return points[segCursor]!.hMax;
      };

      // Monotonic cursor for onAcceptedStep Fourier accumulation
      let accCursor = 0;
      const onAcceptedStep: TranFraHook['onAcceptedStep'] = (tPrev, tNext, vPrev, vNext) => {
        if (!(tNext > tPrev)) return;
        const span = tNext - tPrev;
        const invSpan = 1 / span;

        while (accCursor < nFreq && points[accCursor]!.tEnd <= tPrev) accCursor++;
        let k = accCursor;
        while (k < nFreq) {
          const pt = points[k]!;
          if (pt.tStart >= tNext) break;
          const a = Math.max(tPrev, pt.tMeasStart);
          const b = Math.min(tNext, pt.tEnd);
          if (b > a) {
            const hSeg = b - a;
            coveredTime[k] = coveredTime[k]! + hSeg;
            const alphaA = (a - tPrev) * invSpan;
            const alphaB = (b - tPrev) * invSpan;
            const omega = 2 * Math.PI * pt.freq;
            const tMid = 0.5 * (pt.tMeasStart + pt.tEnd);
            const ua = a - tMid;
            const ub = b - tMid;
            const hOver6 = hSeg / 6;
            const base = k * nTracked;
            for (let s = 0; s < nTracked; s++) {
              const ni = trackedNodes[s]!;
              const vp = vPrev[ni]!;
              const vn = vNext[ni]!;
              const ya = alphaA === 0 ? vp : vp + alphaA * (vn - vp);
              const yb = alphaB === 1 ? vn : vp + alphaB * (vn - vp);
              const off = base + s;
              accumLinearFourier(a, b, ya, yb, pt.tStart, omega, accRe, accIm, off);
              // Exact integral of (t - tMid) * y(t) dt on linear segment [a, b]
              accMom[off] = accMom[off]! + hOver6 * (2 * ua * ya + ua * yb + ub * ya + 2 * ub * yb);
            }
          }
          k++;
        }
      };

      // Estimate adaptive step budget generously across all frequencies AND any switching sources
      let estSteps = 5000;
      for (let k = 0; k < nFreq; k++) {
        const pt = points[k]!;
        estSteps += Math.ceil((pt.tEnd - pt.tStart) / pt.hMax) * 6;
      }
      let minPulsePer = Infinity;
      for (const el of clonedElements) {
        if ((el.kind === 'V' || el.kind === 'I') && el.source) {
          if (el.source.kind === 'pulse' && Number.isFinite(el.source.per) && el.source.per > 0) {
            if (el.source.per < minPulsePer) minPulsePer = el.source.per;
            estSteps = Math.max(estSteps, Math.ceil(tstop / el.source.per) * 24);
          } else if (el.source.kind === 'sin' && Number.isFinite(el.source.freq) && el.source.freq > 0) {
            estSteps = Math.max(estSteps, Math.ceil(tstop * el.source.freq) * 48);
          }
        }
      }
      const maxAdaptiveSteps = Math.max(200_000, Math.min(20_000_000, estSteps));
      const minSegHMax = points[points.length - 1]!.hMax;
      const defaultEdge = Number.isFinite(minPulsePer)
        ? Math.min(minPulsePer * 0.01, minSegHMax)
        : minSegHMax;

      // Keep transient output buffer tiny (FRA consumes raw waveforms via onAcceptedStep).
      // Default to Gear2 (BDF2) for FRA: L-stable against trap ringing on current-driven
      // inductors (`zm` mode) and switching stages while maintaining 2nd-order O(h^2) accuracy.
      const dtGrid = tstop / 200;
      const tranMethod = parsed.tranMethod === 'be' ? 'be' : parsed.tranMethod === 'trap' ? 'trap' : 'gear';
      const tranRes = circuit.solveTran(tstop, dtGrid, tranMethod, {
        uic: startup,
        tstart: tstop * 0.99,
        deferModTrap: true,
        fraHook: {
          extraBreakpoints,
          forceAdaptive: true,
          segmentHMax,
          maxAdaptiveSteps,
          defaultEdge,
          onAcceptedStep,
        },
      });
      warnings.push(...tranRes.warnings);

      // Assemble LTspice-compatible complex RawPlot
      const freqAxis = new Float64Array(nFreq);
      const primaryRe = new Float64Array(nFreq);
      const primaryIm = new Float64Array(nFreq);
      const stimRe = new Float64Array(nFreq);
      const stimIm = new Float64Array(nFreq);

      const probeReList = probeSpecs.map(() => new Float64Array(nFreq));
      const probeImList = probeSpecs.map(() => new Float64Array(nFreq));

      const phasorAt = (k: number, nodeIndex: number, win: number, omega: number): [number, number] => {
        if (nodeIndex < 0) return [0, 0];
        if (!(win > 0)) return [Number.NaN, Number.NaN];
        const slot = trackedSlot.get(nodeIndex)!;
        const off = k * nTracked + slot;
        const isVal = accRe[off]!;
        const icVal = accIm[off]!;
        const iuVal = accMom[off]!;
        // Exact 2x2 continuous-time OLS solution for y(tau) = c0 + c1*(tau-W/2) + a*sin(w*tau) + b*cos(w*tau)
        // over integer cycles W = 2*pi*N/w:
        //   b = (2/W) * I_c
        //   a = ((2/W) * I_s + (24 / (w * W^3)) * I_u) / (1 - 24 / (w * W)^2)
        const wW = omega * win;
        const corr = 24 / (wW * wW);
        const denom = 1 - corr;
        const a = denom > 1e-6
          ? ((2 / win) * isVal + (24 / (omega * win * win * win)) * iuVal) / denom
          : (2 / win) * isVal;
        const b = (2 / win) * icVal;
        return [a, b];
      };

      let uncoveredPoints = 0;
      let zeroDenomPrimary = 0;
      const zeroDenomProbes = new Int32Array(probeSpecs.length);

      for (let k = 0; k < nFreq; k++) {
        const pt = points[k]!;
        const win = pt.tEnd - pt.tMeasStart;
        const omega = 2 * Math.PI * pt.freq;
        freqAxis[k] = pt.freq;
        stimRe[k] = pt.pp;
        stimIm[k] = 0;

        if (!(win > 0) || coveredTime[k]! < 0.95 * win) {
          uncoveredPoints++;
          primaryRe[k] = Number.NaN;
          primaryIm[k] = Number.NaN;
          for (let p = 0; p < probeSpecs.length; p++) {
            probeReList[p]![k] = Number.NaN;
            probeImList[p]![k] = Number.NaN;
          }
          continue;
        }

        const [vpRe, vpIm] = phasorAt(k, aPosIdx, win, omega);
        const [vnRe, vnIm] = phasorAt(k, aNegIdx, win, omega);

        if (analyzer.mode === 'zm') {
          // Z = (V(n+) - V(n-)) / I_inj, where I_inj = amp + j*0
          const dvRe = vpRe - vnRe;
          const dvIm = vpIm - vnIm;
          primaryRe[k] = pt.amp > 0 ? dvRe / pt.amp : Number.NaN;
          primaryIm[k] = pt.amp > 0 ? dvIm / pt.amp : Number.NaN;
        } else {
          // Loop gain = V(n+) / V(n-) (matches LTspice 24 exact sign & convention)
          const [gr, gi] = complexDiv(vpRe, vpIm, vnRe, vnIm);
          if (!Number.isFinite(gr)) zeroDenomPrimary++;
          primaryRe[k] = gr;
          primaryIm[k] = gi;
        }

        for (let p = 0; p < probeSpecs.length; p++) {
          const ps = probeSpecs[p]!;
          const [npRe, npIm] = phasorAt(k, ps.numPos, win, omega);
          const [nnRe, nnIm] = phasorAt(k, ps.numNeg, win, omega);
          const [dpRe, dpIm] = phasorAt(k, ps.denPos, win, omega);
          const [dnRe, dnIm] = phasorAt(k, ps.denNeg, win, omega);
          const [pr, pi] = complexDiv(npRe - nnRe, npIm - nnIm, dpRe - dnRe, dpIm - dnIm);
          if (!Number.isFinite(pr)) zeroDenomProbes[p] = zeroDenomProbes[p]! + 1;
          probeReList[p]![k] = pr;
          probeImList[p]![k] = pi;
        }
      }

      if (uncoveredPoints > 0) {
        warnings.push(`FRA analyzer @${analyzer.name}: ${uncoveredPoints}/${nFreq} frequency point(s) had incomplete transient measurement window coverage`);
      }
      if (zeroDenomPrimary > 0) {
        warnings.push(`FRA analyzer @${analyzer.name}: near-zero denominator phasor at ${zeroDenomPrimary}/${nFreq} frequency point(s)`);
      }
      for (let p = 0; p < probeSpecs.length; p++) {
        if (zeroDenomProbes[p]! > 0) {
          warnings.push(`FRA probe &${probeSpecs[p]!.name}: near-zero denominator phasor at ${zeroDenomProbes[p]}/${nFreq} frequency point(s)`);
        }
      }

      if (analyzer.mode === 'loop') {
        margins.push(extractLoopMargins(analyzer.name, freqAxis, primaryRe, primaryIm));
      }

      const primaryVarName = analyzer.mode === 'zm' ? `impedance_${analyzer.name}` : `gain_${analyzer.name}`;
      const primaryVarType = analyzer.mode === 'zm' ? 'impedance' : 'gain';
      const stimVarName = analyzer.mode === 'zm' ? `I(stimulus_${analyzer.name})` : `V(stimulus_${analyzer.name})`;
      const stimVarType = analyzer.mode === 'zm' ? 'current' : 'voltage';

      const variables: Array<{ name: string; type: string }> = [
        { name: 'frequency', type: 'frequency' },
        { name: primaryVarName, type: primaryVarType },
        { name: stimVarName, type: stimVarType },
      ];
      const series: Series[] = [
        { kind: 'real', data: freqAxis },
        { kind: 'complex', re: primaryRe, im: primaryIm },
        { kind: 'complex', re: stimRe, im: stimIm },
      ];

      for (let p = 0; p < probeSpecs.length; p++) {
        variables.push({ name: `probe_${probeSpecs[p]!.name}`, type: 'gain' });
        series.push({ kind: 'complex', re: probeReList[p]!, im: probeImList[p]! });
      }

      plots.push({
        title: `Frequency Response Analysis (@${analyzer.name})`,
        plotname: 'Frequency Response Analysis',
        command: card,
        flags: ['complex', 'forward'],
        rawParams: {},
        variables,
        nPoints: nFreq,
        series,
      });
    } finally {
      circuit.dispose();
    }
  }

  return { plots, margins, warnings };
}
