/**
 * Analysis cards → native engine runs → solver-agnostic RawFile + metrics
 * (+ `.meas` evaluation, see native/meas.ts).
 *
 * Supported: .op, .tran, .ac (dec/oct/lin), .dc (1D/2D linear source & TEMP sweeps),
 * .tf, .noise, and .fra. `.pz` and >2D `.dc` are rejected explicitly.
 */

import type { RawFile, RawPlot, Series } from '../raw/types.js';
import { attachDeviceDiagnostics, diagnoseOperatingPoint, type OpDiagnostics } from '../diag/op-diag.js';
import type { SolverMetrics } from '../validate/metrics.js';
import { extractMetrics } from '../validate/metrics.js';
import { NativeCircuit, type NativeEngineOptions } from './circuit.js';
import { extractNativeDeviceOpDiag } from './device-diag.js';
import { runNativeFraAnalysis } from './fra-solver.js';
import type { TfOutVar } from './tf-noise-solver.js';
import { applyModTrapFilter } from './tran-solver.js';
import { extractComplexDeviceCurrents, extractRealDeviceCurrents } from './device-currents.js';
import { evaluateNativeMeasCards, parseNativeMeasCard, type NativeMeasurement } from './meas.js';
import { parseNativeNetlist, parseSpiceNumber, rescaleParsedForTemp, formatUnsupportedModelParamsError, nonDeliverableModelParamWarnings } from './netlist.js';
import { preprocessNativeNetlist, substituteNativeCardExprs } from './preprocess.js';

/** Single source of truth for native engine capabilities (consumed by MCP inspect). */
export const NATIVE_CAPABILITIES = {
  devices: ['R', 'C', 'L', 'K', 'T', 'V', 'I', 'E', 'G', 'F', 'H', 'D', 'Q', 'M (NMOS/PMOS/VDMOS)', 'J', 'Z', 'S', 'W', 'B', 'A (LTspice digital)', 'X (.subckt / .include / .lib)', '@ (LTspice FRA analyzer)', '& (LTspice FRA probe)'],
  analyses: ['.op', '.tran', '.ac', '.dc', '.tf', '.noise', '.fra'],
  sources: ['DC', 'AC', 'PULSE', 'SIN', 'PWL', 'EXP', 'SFFM'],
  features: [
    'recursive .include/.lib/.subckt expansion (UTF-8 & UTF-16LE), .param/{expr} evaluation (incl. mc/flat/gauss), .step param sweeps, nonlinear behavioral E/G/B (VALUE/TABLE/IF/LIMIT) with exact AD Jacobian, smooth VSWITCH/ISWITCH',
    'real discrete device parameters: D(Is,N,BV,IBV,Rs,Cjo,Vj,M,Tt,Fc,Tnom,Xti,Eg,Kf,Af), Q(NPN/PNP Gummel-Poon: Is,Bf,Br,Vaf,Var,Ikf,Ikr,Ise,Ne,Isc,Nc,Nf,Nr,Rb,Rc,Re,Cje,Vje,Mje,Cjc,Vjc,Mjc,Fc,Tf,Tr,Itf,Vtf,Xtf,Tnom,Xti,Eg,Xtb,Kf,Af), M(NMOS/PMOS Level=1 + LTspice VDMOS + Kf,Af), J/Z(NJF/PJF/NMF/PMF: Vto,Beta,Lambda,Alpha,B,Is,Rd,Rs,Pb,Cgs,Cgd,Fc,Tnom,Betatce,Vtotc,Kf,Af + AREA/M)',
    '.meas evaluation (tran/ac/dc/op) and .four harmonic & THD analysis',
    'AC small-signal linearization around DC operating point (D/Q/M/J/Z including junction & Meyer capacitances), .tf DC small-signal transfer function & Z_in/Z_out, .noise adjoint spectral density + integrated RMS (thermal, shot, 1/f flicker), and native time-domain .fra (@/& LTspice 24 compatible loop-gain & output-impedance FRA with stability margins)',
    '.temp / .options temp=<T> temperature scaling & .dc TEMP / 2D nested .dc sweeps for diodes, BJTs, MOSFETs, JFET/MESFET (Vto/Beta/Is/Cgs/Cgd/Pb) and resistors (TC1/TC2)',
    '4-stage DC convergence chain (Newton + pnjlim/fetlim -> Gmin stepping -> Source stepping -> PTC)',
    'LTE adaptive transient with breakpoint locking & step-halving retry',
  ],
  unsupported: [
    '.pz/.control',
    'MOSFET Level>=2 / BSIM3/4 without dialect import',
  ],
} as const;

export interface NativeDcSweepAxis {
  source: string;
  start: number;
  stop: number;
  step: number;
}

export type NativeAnalysis =
  | { kind: 'op' }
  | { kind: 'tran'; tstep: number; tstop: number; tstart: number; tmax: number | null; uic: boolean; startup: boolean }
  | { kind: 'ac'; scale: 'dec' | 'oct' | 'lin'; points: number; fstart: number; fstop: number }
  | { kind: 'dc'; source: string; start: number; stop: number; step: number; outer?: NativeDcSweepAxis }
  | { kind: 'tf'; outVar: TfOutVar; inSrc: string }
  | { kind: 'fra'; startup: boolean }
  | {
      kind: 'noise';
      outPos: string;
      outNeg: string;
      inSrc: string;
      scale: 'dec' | 'oct' | 'lin';
      points: number;
      fstart: number;
      fstop: number;
    };

export interface NativeRunOptions extends NativeEngineOptions {
  /** Compute operating-point diagnostics (including per-device regions) on `.op`. */
  diag?: boolean;
}

export interface NativeRunResult {
  analysis: NativeAnalysis;
  raw: RawFile;
  metrics: SolverMetrics;
  /** Scalar `.meas` results evaluated on this analysis (tran/ac/dc/op subset). */
  measurements: NativeMeasurement[];
  /** Operating-point diagnostics when `opts.diag === true` and `analysis.kind === 'op'`. */
  diag?: OpDiagnostics | null;
  warnings: string[];
}

const ANALYSIS_RE = /^\s*\.(op|tran|ac|dc|noise|tf|pz|fra)\b(.*)$/i;

function tokens(rest: string): string[] {
  return rest.replace(/,/g, ' ').split(/\s+/).filter(Boolean);
}

/** Parse one raw analysis card. Throws for unsupported analyses. */
export function parseNativeAnalysis(card: string): NativeAnalysis {
  const trimmed = card.replace(/(?:;|\s\$).*$/, '').trim();
  if (!trimmed) return { kind: 'op' };
  const m = ANALYSIS_RE.exec(trimmed);
  if (!m) throw new Error(`native backend cannot parse analysis card: ${trimmed}`);
  const kind = m[1]!.toLowerCase();
  const p = tokens(m[2]!);

  if (kind === 'op') return { kind: 'op' };

  if (kind === 'fra') {
    let startup = false;
    for (const tok of p) {
      const low = tok.toLowerCase();
      if (low === 'startup') {
        startup = true;
      } else {
        throw new Error(`.fra unsupported option '${tok}': ${trimmed}`);
      }
    }
    return { kind: 'fra', startup };
  }

  if (kind === 'tran') {
    const uic = p.some((t) => t.toLowerCase() === 'uic');
    const startup = p.some((t) => t.toLowerCase() === 'startup');
    const args = p.filter((t) => {
      const low = t.toLowerCase();
      return low !== 'uic' && low !== 'startup';
    });
    if (args.length < 1) throw new Error(`.tran needs at least tstop: ${trimmed}`);
    if (args.length > 4) {
      throw new Error(`native backend does not support extra .tran option(s) '${args.slice(4).join(' ')}': ${trimmed}`);
    }
    const tstop = args.length === 1 ? parseNativeNumber(args[0]!) : parseNativeNumber(args[1]!);
    const rawStep = args.length === 1 ? tstop / 200 : parseNativeNumber(args[0]!);
    const tstart = args[2] ? parseNativeNumber(args[2]) : 0;
    const tmax = args[3] ? parseNativeNumber(args[3]) : null;
    if (!(tstop > 0)) throw new Error(`.tran needs positive tstep/tstop: ${trimmed}`);
    if (!(rawStep >= 0)) throw new Error(`.tran needs positive tstep/tstop: ${trimmed}`);
    if (tmax !== null && !(tmax > 0)) throw new Error(`.tran tmax must be positive: ${trimmed}`);
    // SPICE3/LTspice allow `.tran 0 <tstop> <tstart> <tmax>` (0 means auto step from tmax or tstop/200)
    const tstep = rawStep > 0 ? rawStep : (tmax ?? tstop / 200);
    if (!(tstart >= 0)) throw new Error(`.tran tstart must be >= 0: ${trimmed}`);
    if (tstart >= tstop) throw new Error(`.tran tstart (${tstart}) must be smaller than tstop (${tstop}): ${trimmed}`);
    if (tmax !== null && !(tmax > 0)) throw new Error(`.tran tmax must be positive: ${trimmed}`);
    return { kind: 'tran', tstep, tstop, tstart, tmax, uic, startup };
  }

  if (kind === 'ac') {
    if (p.length < 4) throw new Error(`.ac needs <dec|oct|lin> <points> <fstart> <fstop>: ${trimmed}`);
    const scale = p[0]!.toLowerCase();
    if (scale !== 'dec' && scale !== 'oct' && scale !== 'lin') {
      throw new Error(`.ac scale must be dec, oct or lin: ${trimmed}`);
    }
    const points = Number.parseInt(p[1]!, 10);
    const fstart = parseNativeNumber(p[2]!);
    const fstop = parseNativeNumber(p[3]!);
    if (!Number.isFinite(points) || points < 1) throw new Error(`.ac points must be a positive integer: ${trimmed}`);
    if (!(fstart > 0) || !(fstop >= fstart)) throw new Error(`.ac needs 0 < fstart <= fstop: ${trimmed}`);
    return { kind: 'ac', scale, points, fstart, fstop };
  }

  if (kind === 'dc') {
    // .dc [lin] <src1> <start1> <stop1> <step1> [[lin] <src2> <start2> <stop2> <step2>]
    const parseSweepTuple = (startIdx: number): { axis: NativeDcSweepAxis; nextIdx: number } => {
      let idx = startIdx;
      const head = p[idx]?.toLowerCase();
      if (head === 'oct' || head === 'dec') {
        throw new Error(`native backend only supports linear .dc sweeps: ${trimmed}`);
      }
      if (head === 'lin') idx++;
      if (idx + 4 > p.length) {
        throw new Error(`.dc needs <source> <start> <stop> <step>: ${trimmed}`);
      }
      const src = p[idx]!.toUpperCase();
      const start = parseNativeNumber(p[idx + 1]!);
      const stop = parseNativeNumber(p[idx + 2]!);
      const step = parseNativeNumber(p[idx + 3]!);
      return { axis: { source: src, start, stop, step }, nextIdx: idx + 4 };
    };
    const first = parseSweepTuple(0);
    if (first.nextIdx < p.length) {
      const second = parseSweepTuple(first.nextIdx);
      if (second.nextIdx < p.length) {
        throw new Error(`native backend supports at most 2D .dc sweeps: ${trimmed}`);
      }
      if (second.axis.source === first.axis.source) {
        throw new Error(`.dc nested sweep cannot sweep '${first.axis.source}' twice: ${trimmed}`);
      }
      return {
        kind: 'dc',
        source: first.axis.source,
        start: first.axis.start,
        stop: first.axis.stop,
        step: first.axis.step,
        outer: second.axis,
      };
    }
    return {
      kind: 'dc',
      source: first.axis.source,
      start: first.axis.start,
      stop: first.axis.stop,
      step: first.axis.step,
    };
  }

  if (kind === 'tf') {
    const rawRest = m[2]!.trim();
    const vMatch = /^v\(\s*([^,\s)]+)\s*(?:,\s*([^,\s)]+)\s*)?\)\s+(\S+)\s*$/i.exec(rawRest);
    if (vMatch) {
      const n1 = vMatch[1]!.toLowerCase();
      const n2 = (vMatch[2] ?? '').toLowerCase();
      const pos = n1 === '0' || n1 === 'gnd' ? '' : n1;
      const neg = n2 === '0' || n2 === 'gnd' ? '' : n2;
      const label = neg ? `v(${pos || '0'},${neg})` : `v(${pos || '0'})`;
      return { kind: 'tf', outVar: { kind: 'v', pos, neg, label }, inSrc: vMatch[3]!.toUpperCase() };
    }
    const iMatch = /^i\(\s*([^\s)]+)\s*\)\s+(\S+)\s*$/i.exec(rawRest);
    if (iMatch) {
      const src = iMatch[1]!.toUpperCase();
      return { kind: 'tf', outVar: { kind: 'i', source: src, label: `i(${src.toLowerCase()})` }, inSrc: iMatch[2]!.toUpperCase() };
    }
    throw new Error(`.tf needs <v(out[,ref])|i(Vsrc)> <inSrc>: ${trimmed}`);
  }

  if (kind === 'noise') {
    const rawRest = m[2]!.trim();
    const vMatch = /^v\(\s*([^,\s)]+)\s*(?:,\s*([^,\s)]+)\s*)?\)\s+(.*)$/i.exec(rawRest);
    if (!vMatch) {
      throw new Error(`.noise needs v(out[,ref]) <inSrc> <dec|oct|lin> <pts> <fstart> <fstop>: ${trimmed}`);
    }
    const n1 = vMatch[1]!.toLowerCase();
    const n2 = (vMatch[2] ?? '').toLowerCase();
    const outPos = n1 === '0' || n1 === 'gnd' ? '' : n1;
    const outNeg = n2 === '0' || n2 === 'gnd' ? '' : n2;
    const restToks = tokens(vMatch[3]!);
    if (restToks.length !== 5) {
      throw new Error(`.noise needs v(out[,ref]) <inSrc> <dec|oct|lin> <pts> <fstart> <fstop>: ${trimmed}`);
    }
    const inSrc = restToks[0]!.toUpperCase();
    const scale = restToks[1]!.toLowerCase();
    if (scale !== 'dec' && scale !== 'oct' && scale !== 'lin') {
      throw new Error(`.noise scale must be dec, oct or lin: ${trimmed}`);
    }
    if (!/^\d+$/.test(restToks[2]!)) {
      throw new Error(`.noise points must be a positive integer: ${trimmed}`);
    }
    const points = Number.parseInt(restToks[2]!, 10);
    const fstart = parseNativeNumber(restToks[3]!);
    const fstop = parseNativeNumber(restToks[4]!);
    if (!Number.isFinite(points) || points < 1) throw new Error(`.noise points must be a positive integer: ${trimmed}`);
    if (!(fstart > 0) || !(fstop >= fstart)) throw new Error(`.noise needs 0 < fstart <= fstop: ${trimmed}`);
    return { kind: 'noise', outPos, outNeg, inSrc, scale, points, fstart, fstop };
  }

  throw new Error(`native backend does not support .${kind} yet — use an external solver`);
}

function parseNativeNumber(token: string): number {
  return parseSpiceNumber(token);
}

function seriesVarType(name: string, data: Series): string {
  if (data.kind === 'complex') return 'complex';
  if (/^i[cbe dgs]?\(/i.test(name) || /^i[cbedgs]?\(/i.test(name)) return 'current';
  return 'voltage';
}

function rawPlot(
  title: string,
  plotname: string,
  command: string,
  axisName: string,
  axis: Float64Array | null,
  series: Array<{ name: string; data: Series }>,
  axisType = 'time',
): RawPlot {
  const variables = [
    ...(axis ? [{ name: axisName, type: axisType }] : []),
    ...series.map((s) => ({ name: s.name, type: seriesVarType(s.name, s.data) })),
  ];
  return {
    title,
    plotname,
    command,
    flags: ['real'],
    rawParams: {},
    variables,
    nPoints: axis ? axis.length : (series[0]?.data.kind === 'real' ? series[0].data.data.length : 0),
    series: [...(axis ? [{ kind: 'real' as const, data: axis }] : []), ...series.map((s) => s.data)],
  };
}

function nodeSeries(circuit: NativeCircuit, values: Record<string, Float64Array>): Array<{ name: string; data: Series }> {
  return circuit.nodes.map((n) => ({ name: `v(${n})`, data: { kind: 'real' as const, data: values[n]! } }));
}

function branchSeries(values: Record<string, Float64Array>): Array<{ name: string; data: Series }> {
  return Object.entries(values).map(([n, data]) => ({ name: `i(${n.toLowerCase()})`, data: { kind: 'real' as const, data } }));
}

function nodeSeriesComplex(
  circuit: NativeCircuit,
  values: Record<string, { re: Float64Array; im: Float64Array }>,
): Array<{ name: string; data: Series }> {
  return circuit.nodes.map((n) => ({
    name: `v(${n})`,
    data: { kind: 'complex' as const, re: values[n]!.re, im: values[n]!.im },
  }));
}

function branchSeriesComplex(
  values: Record<string, { re: Float64Array; im: Float64Array }>,
): Array<{ name: string; data: Series }> {
  return Object.entries(values).map(([n, v]) => ({
    name: `i(${n.toLowerCase()})`,
    data: { kind: 'complex' as const, re: v.re, im: v.im },
  }));
}

/**
 * Evaluate `.four <freq> [var ...]` on the last full transient period.
 *
 * Native has no solver-side FFT; this is a SPICE-compatible Fourier
 * post-processing step over native transient raw data. Results are exposed as
 * measurements (`four(v(out))_dc`, `_h1`, `_thd`, ...) so they are visible
 * without changing the RawFile contract.
 */
function evaluateNativeFourCards(cards: readonly string[], plot: RawPlot, warnings: string[]): NativeMeasurement[] {
  if (cards.length === 0) return [];
  const axis = plot.series[0];
  if (!axis || axis.kind !== 'real') {
    warnings.push('.four ignored: transient plot has no real time axis');
    return [];
  }
  const times = axis.data as Float64Array;
  const out: NativeMeasurement[] = [];
  for (const card of cards) {
    const parts = card.replace(/^\.four\b/i, '').trim().split(/\s+/).filter(Boolean);
    const freqTok = parts.shift();
    if (!freqTok) {
      warnings.push(`.four ignored (missing frequency): ${card}`);
      continue;
    }
    let f0: number;
    try {
      f0 = parseSpiceNumber(freqTok);
    } catch {
      warnings.push(`.four ignored (invalid frequency '${freqTok}'): ${card}`);
      continue;
    }
    if (!(f0 > 0)) {
      warnings.push(`.four ignored (frequency must be positive): ${card}`);
      continue;
    }
    const period = 1 / f0;
    const tEnd = times[times.length - 1]!;
    const tStart = tEnd - period;
    let i0 = 0;
    while (i0 < times.length - 1 && times[i0]! < tStart - period * 1e-6) i0++;
    const n = times.length - i0;
    if (n < 8 || times[i0]! > tStart + period * 0.05) {
      warnings.push(`.four ignored: transient does not contain a full period of ${f0} Hz (${card})`);
      continue;
    }
    const want = parts.length > 0 ? parts : plot.variables.filter((v) => /^v\(/i.test(v.name)).map((v) => v.name);
    // Uniformly resample [tStart, tEnd) via linear interpolation (standard SPICE .four
    // behavior) so adaptive non-uniform LTE timesteps never skew harmonic/THD weights.
    const nUniform = Math.max(64, Math.min(2048, n));
    const sampleIdx = new Int32Array(nUniform);
    const sampleFrac = new Float64Array(nUniform);
    let cursor = i0 > 0 && times[i0]! > tStart ? i0 - 1 : i0;
    for (let j = 0; j < nUniform; j++) {
      const tj = tStart + (j / nUniform) * period;
      while (cursor + 1 < times.length - 1 && times[cursor + 1]! < tj) cursor++;
      const t0 = times[cursor]!;
      const t1 = times[cursor + 1] ?? t0;
      const dt = t1 - t0;
      sampleIdx[j] = cursor;
      sampleFrac[j] = dt > 0 ? Math.max(0, Math.min(1, (tj - t0) / dt)) : 0;
    }
    // Precompute harmonic cos/sin tables once per .four card via Chebyshev recurrence.
    const cosTab = Array.from({ length: 10 }, () => new Float64Array(nUniform));
    const sinTab = Array.from({ length: 10 }, () => new Float64Array(nUniform));
    for (let j = 0; j < nUniform; j++) {
      const theta = (-2 * Math.PI * j) / nUniform;
      const c1 = Math.cos(theta);
      const s1 = Math.sin(theta);
      const twoC1 = 2 * c1;
      let cPrev = 1;
      let sPrev = 0;
      let cCurr = c1;
      let sCurr = s1;
      cosTab[1]![j] = c1;
      sinTab[1]![j] = s1;
      for (let k = 2; k <= 9; k++) {
        const cNext = twoC1 * cCurr - cPrev;
        const sNext = twoC1 * sCurr - sPrev;
        cosTab[k]![j] = cNext;
        sinTab[k]![j] = sNext;
        cPrev = cCurr;
        sPrev = sCurr;
        cCurr = cNext;
        sCurr = sNext;
      }
    }
    for (const varName of want) {
      const idx = plot.variables.findIndex((v) => v.name.toLowerCase() === varName.toLowerCase());
      const series = idx >= 0 ? plot.series[idx] : undefined;
      if (!series || series.kind !== 'real') {
        warnings.push(`.four ignored for '${varName}': variable not found in transient plot`);
        continue;
      }
      const x = series.data as Float64Array;
      const re = new Float64Array(10);
      const im = new Float64Array(10);
      let dc = 0;
      for (let j = 0; j < nUniform; j++) {
        const si = sampleIdx[j]!;
        const f = sampleFrac[j]!;
        const x0 = x[si]!;
        const x1 = x[si + 1] ?? x0;
        const xj = x0 + f * (x1 - x0);
        dc += xj;
        for (let k = 1; k <= 9; k++) {
          re[k]! += xj * cosTab[k]![j]!;
          im[k]! += xj * sinTab[k]![j]!;
        }
      }
      dc /= nUniform;
      out.push({ name: `four(${varName})_dc`, value: dc, analysisType: 'tran', card });
      const mags: number[] = [];
      for (let k = 1; k <= 9; k++) {
        const mag = (2 / nUniform) * Math.hypot(re[k]!, im[k]!);
        mags.push(mag);
        out.push({ name: `four(${varName})_h${k}`, value: mag, analysisType: 'tran', card });
      }
      const thd = mags[0]! > 0 ? Math.hypot(...mags.slice(1)) / mags[0]! : 0;
      out.push({ name: `four(${varName})_thd`, value: thd, analysisType: 'tran', card });
    }
  }
  return out;
}

/** Preflight shared by normal runs and MC, including direct OP/TRAN solves. */
export function validateNativeAnalysis(
  parsed: ReturnType<typeof parseNativeNetlist>,
  analysis: NativeAnalysis,
  opts: NativeEngineOptions = {},
): string[] {
  const warnings = [...new Set(parsed.warnings)];
  // Defense in depth: parseNativeNetlist is already strict by default, but a
  // caller that parsed leniently (offline override) must still go through the
  // analysis-aware check so the error names the analysis type.
  const paramErrors = (parsed.modelParamIssues ?? []).filter((issue) => issue.kind !== 'annotation-param');
  if (paramErrors.length > 0) {
    if (opts.allowUnsupportedModelParams !== true) {
      throw new Error(formatUnsupportedModelParamsError(paramErrors, analysis.kind));
    }
    for (const warning of nonDeliverableModelParamWarnings(paramErrors)) {
      if (!warnings.includes(warning)) warnings.push(warning);
    }
  }
  const icSpecified = parsed.ic.nodeVoltages.size > 0 || parsed.ic.inductorCurrents.size > 0;
  if (icSpecified) {
    if (analysis.kind === 'tran' && !analysis.uic && !analysis.startup && parsed.ic.inductorCurrents.size > 0) {
      throw new Error(
        'native backend: .ic i(L) requires UIC on the .tran card (e.g. `.tran <tstep> <tstop> UIC`); ' +
          'inductor initial currents are only applied with UIC',
      );
    }
    if (analysis.kind !== 'tran') {
      warnings.push('.ic ignored: only a transient analysis uses initial conditions');
    }
  }
  if (parsed.nodeset.size > 0 && analysis.kind === 'tran' && (analysis.uic || analysis.startup)) {
    warnings.push(
      analysis.uic
        ? '.nodeset ignored: UIC transient skips the DC operating point (nodeset is a DC initial guess only)'
        : '.nodeset ignored: startup transient skips the DC operating point (nodeset is a DC initial guess only)',
    );
  }
  if (parsed.nodeset.size > 0 && analysis.kind === 'ac') {
    warnings.push('.nodeset only seeds the DC operating point prior to AC linearization (no effect on linear circuits)');
  }
  return warnings;
}

/** Run one analysis card against a parsed netlist using the native engine. */
export function runNativeAnalysisOn(
  parsed: ReturnType<typeof parseNativeNetlist>,
  card: string,
  opts: NativeRunOptions = {},
): NativeRunResult {
  const analysis = parseNativeAnalysis(card);
  const warnings = validateNativeAnalysis(parsed, analysis, opts);

  if (analysis.kind === 'fra') {
    const fraRes = runNativeFraAnalysis(parsed, card, analysis.startup, opts);
    warnings.push(...fraRes.warnings);
    const raw: RawFile = {
      dialect: 'ngspice',
      encoding: 'utf8',
      rawType: 'ascii',
      plots: fraRes.plots,
    };
    const metrics = extractMetrics(raw);
    const measurements: NativeMeasurement[] = [];
    for (const m of fraRes.margins) {
      if (m.crossoverHz !== undefined) {
        measurements.push({ name: `fra_fc_${m.analyzer}`, value: m.crossoverHz, analysisType: 'fra', card });
      }
      if (m.phaseMarginDeg !== undefined) {
        measurements.push({ name: `fra_pm_${m.analyzer}`, value: m.phaseMarginDeg, analysisType: 'fra', card });
      }
      if (m.gainMarginDb !== undefined) {
        measurements.push({ name: `fra_gm_${m.analyzer}`, value: m.gainMarginDb, analysisType: 'fra', card });
      }
      if (m.gainMarginHz !== undefined) {
        measurements.push({ name: `fra_gm_hz_${m.analyzer}`, value: m.gainMarginHz, analysisType: 'fra', card });
      }
    }
    if (parsed.meas.length > 0 && raw.plots.length > 0) {
      if (raw.plots.length === 1) {
        measurements.push(...evaluateNativeMeasCards(parsed.meas, raw.plots[0]!, 'fra', warnings));
      } else {
        // Multi-analyzer FRA: dispatch each `.meas` card to the first plot that defines its variables.
        for (const measCard of parsed.meas) {
          let lastErr: unknown;
          let matched = false;
          for (const plot of raw.plots) {
            try {
              measurements.push(...evaluateNativeMeasCards([measCard], plot, 'fra', warnings));
              matched = true;
              break;
            } catch (err) {
              lastErr = err;
            }
          }
          if (!matched && lastErr !== undefined) throw lastErr;
        }
      }
    }
    if (parsed.four.length > 0) {
      warnings.push('.four ignored: only transient analyses are supported');
    }
    return { analysis, raw, metrics, measurements, warnings };
  }

  // LTspice `.tran startup`: ramp independent DC sources linearly 0 -> Vdc/Idc over 20 us,
  // starting from zero initial state (UIC-equivalent), matching fra-solver.ts semantics.
  const circuitNetlist =
    analysis.kind === 'tran' && analysis.startup
      ? {
          ...parsed,
          elements: parsed.elements.map((el) =>
            (el.kind === 'V' || el.kind === 'I') && !el.source && el.value !== 0
              ? { ...el, source: { kind: 'startup_ramp' as const, dcValue: el.value, rampTime: 20e-6 } }
              : el,
          ),
        }
      : parsed;

  const circuit = new NativeCircuit(circuitNetlist, opts);
  try {
    let raw: RawFile;
    let diag: OpDiagnostics | null | undefined;

    if (analysis.kind === 'op') {
      const dc = circuit.solveDc();
      const opVoltArrays: Record<string, Float64Array> = {};
      for (const n of circuit.nodes) opVoltArrays[n] = Float64Array.of(dc.voltages[n]!);
      const existingBranches = new Set(Object.keys(dc.branchCurrents).map((k) => `i(${k.toLowerCase()})`));
      const deviceCurrents = extractRealDeviceCurrents(circuit, opVoltArrays, existingBranches);
      const series: Array<{ name: string; data: Series }> = [
        ...circuit.nodes.map((n) => ({ name: `v(${n})`, data: { kind: 'real' as const, data: opVoltArrays[n]! } })),
        ...Object.entries(dc.branchCurrents).map(([n, v]) => ({
          name: `i(${n.toLowerCase()})`,
          data: { kind: 'real' as const, data: Float64Array.of(v) },
        })),
        ...deviceCurrents,
      ];
      const plot: RawPlot = {
        title: 'Operating Point',
        plotname: 'Operating Point',
        command: '.op',
        flags: ['real'],
        rawParams: {},
        variables: series.map((s) => ({ name: s.name, type: seriesVarType(s.name, s.data) })),
        nPoints: 1,
        series: series.map((s) => s.data),
      };
      raw = { dialect: 'ngspice', encoding: 'utf8', rawType: 'ascii', plots: [plot] };
      if (opts.diag === true) {
        const base = diagnoseOperatingPoint(raw);
        diag = base ? attachDeviceDiagnostics(base, extractNativeDeviceOpDiag(circuit, dc.voltages)) : null;
      }
    } else if (analysis.kind === 'tran') {
      // SPICE .tran 语义：tmax 钳制固定步长（min(tstep,tmax)）；tstart 之后才输出采样。
      // 内部仍从 0 积分（固定步长没有稳态捷径），因此指标/波形只覆盖 [tstart, tstop]。
      const tranMethod = parsed.tranMethod ?? 'trap';
      const result = circuit.solveTran(analysis.tstop, analysis.tstep, tranMethod, {
        uic: analysis.uic || analysis.startup,
        ...(analysis.tstart > 0 ? { tstart: analysis.tstart } : {}),
        ...(analysis.tmax !== null ? { tmax: analysis.tmax } : {}),
        ...(tranMethod === 'modtrap' ? { deferModTrap: true } : {}),
      });
      warnings.push(...result.warnings);
      const existingBranches = new Set(Object.keys(result.branchCurrents).map((k) => `i(${k.toLowerCase()})`));
      const deviceCurrents = extractRealDeviceCurrents(
        circuit,
        result.voltages,
        existingBranches,
        result.times,
        result.capCurrents,
        result.nlCapCurrents,
      );
      const allSeries = [...nodeSeries(circuit, result.voltages), ...branchSeries(result.branchCurrents), ...deviceCurrents];
      if (tranMethod === 'modtrap') {
        const outLen = result.times.length;
        for (const s of allSeries) {
          if (s.data.kind === 'real') applyModTrapFilter(s.data.data, outLen);
        }
      }
      const plot = rawPlot(
        'Transient Analysis',
        'Transient Analysis',
        card,
        'time',
        result.times,
        allSeries,
      );
      raw = { dialect: 'ngspice', encoding: 'utf8', rawType: 'ascii', plots: [plot] };
    } else if (analysis.kind === 'ac') {
      const result = circuit.acSweep(analysis.fstart, analysis.fstop, analysis.points, analysis.scale);
      const existingBranches = new Set(Object.keys(result.branchCurrents).map((k) => `i(${k.toLowerCase()})`));
      const deviceCurrents = extractComplexDeviceCurrents(circuit, result.voltages, result.freqs, existingBranches);
      const plot = rawPlot(
        'AC Analysis',
        'AC Analysis',
        card,
        'frequency',
        result.freqs,
        [...nodeSeriesComplex(circuit, result.voltages), ...branchSeriesComplex(result.branchCurrents), ...deviceCurrents],
        'frequency',
      );
      raw = { dialect: 'ngspice', encoding: 'utf8', rawType: 'ascii', plots: [plot] };
    } else if (analysis.kind === 'tf') {
      const tf = circuit.solveTf(analysis.outVar, analysis.inSrc);
      const tfVars = [
        { name: 'transfer_function', type: 'notype' },
        { name: `output_impedance_at_${tf.outVarLabel}`, type: 'impedance' },
        { name: `input_impedance_at_${tf.inSrcLabel}`, type: 'impedance' },
      ];
      const plot: RawPlot = {
        title: 'Transfer Function',
        plotname: 'Transfer Function',
        command: card,
        flags: ['real'],
        rawParams: {},
        variables: tfVars,
        nPoints: 1,
        series: [
          { kind: 'real', data: Float64Array.of(tf.transferFunction) },
          { kind: 'real', data: Float64Array.of(tf.outputImpedance) },
          { kind: 'real', data: Float64Array.of(tf.inputImpedance) },
        ],
      };
      raw = { dialect: 'ngspice', encoding: 'utf8', rawType: 'ascii', plots: [plot] };
    } else if (analysis.kind === 'noise') {
      const noise = circuit.noiseSweep(
        analysis.outPos,
        analysis.outNeg,
        analysis.inSrc,
        analysis.fstart,
        analysis.fstop,
        analysis.points,
        analysis.scale,
      );
      const inDensType = noise.inSrcIsCurrent ? 'current-density' : 'voltage-density';
      const inTotType = noise.inSrcIsCurrent ? 'current' : 'voltage';
      const specPlot: RawPlot = {
        title: 'Noise Spectral Density Curves',
        plotname: 'Noise Spectral Density Curves',
        command: card,
        flags: ['real'],
        rawParams: {},
        variables: [
          { name: 'frequency', type: 'frequency' },
          { name: 'onoise_spectrum', type: 'voltage-density' },
          { name: 'inoise_spectrum', type: inDensType },
        ],
        nPoints: noise.freqs.length,
        series: [
          { kind: 'real', data: noise.freqs },
          { kind: 'real', data: noise.onoiseSpectrum },
          { kind: 'real', data: noise.inoiseSpectrum },
        ],
      };
      const integPlot: RawPlot = {
        title: 'Integrated Noise',
        plotname: 'Integrated Noise',
        command: card,
        flags: ['real'],
        rawParams: {},
        variables: [
          { name: 'onoise_total', type: 'voltage' },
          { name: 'inoise_total', type: inTotType },
        ],
        nPoints: 1,
        series: [
          { kind: 'real', data: Float64Array.of(noise.onoiseTotal) },
          { kind: 'real', data: Float64Array.of(noise.inoiseTotal) },
        ],
      };
      raw = { dialect: 'ngspice', encoding: 'utf8', rawType: 'ascii', plots: [specPlot, integPlot] };
    } else {
      // DC sweep: 1D or 2D nested linear sweep over independent V/I sources and/or TEMP
      const buildDcAxis = (spec: NativeDcSweepAxis): Float64Array => {
        if (!Number.isFinite(spec.start) || !Number.isFinite(spec.stop) || !Number.isFinite(spec.step) || spec.step === 0) {
          throw new Error('.dc step must be non-zero and start/stop/step must be finite');
        }
        const span = (spec.stop - spec.start) / spec.step;
        if (span < -1e-9) throw new Error('.dc start/stop/step have inconsistent signs');
        const points = Math.max(1, Math.floor(Math.max(0, span) + 1e-9) + 1);
        if (points > 100_000) throw new Error(`.dc needs ${points} points; increase the step`);
        const ax = new Float64Array(points);
        for (let i = 0; i < points; i++) ax[i] = spec.start + spec.step * i;
        if (spec.source === 'TEMP' && (ax[0]! <= -273.15 || ax[points - 1]! <= -273.15)) {
          throw new Error(`invalid .dc TEMP sweep range [${spec.start}, ${spec.stop}] °C (must be > -273.15 °C)`);
        }
        return ax;
      };

      const axis1 = buildDcAxis(analysis);
      const axis2 = analysis.outer ? buildDcAxis(analysis.outer) : null;
      const n1 = axis1.length;
      const n2 = axis2 ? axis2.length : 1;
      const totalPoints = n1 * n2;
      if (totalPoints > 100_000) throw new Error(`.dc needs ${totalPoints} points; increase the step`);

      const src1 = analysis.source;
      const src2 = analysis.outer?.source ?? null;
      const axisName = src1 === 'TEMP' ? 'temp-sweep' : src1.toLowerCase();
      const axisType = src1 === 'TEMP' ? 'temperature' : src1.startsWith('I') ? 'current' : 'voltage';

      let plotAxis: Float64Array;
      let voltages: Record<string, Float64Array>;
      let branchCurrents: Record<string, Float64Array>;
      let deviceCurrents: Array<{ name: string; data: Series }>;

      if (src2 === null && src1 !== 'TEMP') {
        plotAxis = axis1;
        const sweepRes = circuit.solveDcSweep(src1, axis1);
        voltages = sweepRes.voltages;
        branchCurrents = sweepRes.branchCurrents;
        const existingBranches = new Set(Object.keys(branchCurrents).map((k) => `i(${k.toLowerCase()})`));
        deviceCurrents = extractRealDeviceCurrents(circuit, voltages, existingBranches);
      } else if (src2 === null && src1 === 'TEMP') {
        plotAxis = axis1;
        voltages = {};
        for (const node of circuit.nodes) voltages[node] = new Float64Array(n1);
        branchCurrents = {};
        const devOrder: string[] = [];
        const devData = new Map<string, Float64Array>();
        for (let i = 0; i < n1; i++) {
          const cT = new NativeCircuit(rescaleParsedForTemp(parsed, axis1[i]!), opts);
          try {
            const dc = cT.solveDc();
            const opVoltArrays: Record<string, Float64Array> = {};
            for (const node of cT.nodes) {
              const v = dc.voltages[node]!;
              voltages[node]![i] = v;
              opVoltArrays[node] = Float64Array.of(v);
            }
            for (const [bName, val] of Object.entries(dc.branchCurrents)) {
              let arr = branchCurrents[bName];
              if (!arr) {
                arr = new Float64Array(n1);
                branchCurrents[bName] = arr;
              }
              arr[i] = val;
            }
            const existingBranches = new Set(Object.keys(dc.branchCurrents).map((k) => `i(${k.toLowerCase()})`));
            const subDev = extractRealDeviceCurrents(cT, opVoltArrays, existingBranches);
            for (const s of subDev) {
              if (s.data.kind !== 'real') continue;
              let arr = devData.get(s.name);
              if (!arr) {
                arr = new Float64Array(n1);
                devData.set(s.name, arr);
                devOrder.push(s.name);
              }
              arr[i] = s.data.data[0]!;
            }
          } finally {
            cT.dispose();
          }
        }
        deviceCurrents = devOrder.map((name) => ({ name, data: { kind: 'real' as const, data: devData.get(name)! } }));
      } else if (src1 !== 'TEMP' && src2 !== 'TEMP') {
        // 2D nested source × source sweep: outer = src2, inner = src1
        plotAxis = new Float64Array(totalPoints);
        voltages = {};
        for (const node of circuit.nodes) voltages[node] = new Float64Array(totalPoints);
        branchCurrents = {};
        for (let j = 0; j < n2; j++) {
          const off = j * n1;
          plotAxis.set(axis1, off);
          const sub = circuit.solveDcSweep(src1, axis1, { name: src2!, value: axis2![j]! });
          for (const node of circuit.nodes) voltages[node]!.set(sub.voltages[node]!, off);
          for (const [bName, vals] of Object.entries(sub.branchCurrents)) {
            let arr = branchCurrents[bName];
            if (!arr) {
              arr = new Float64Array(totalPoints);
              branchCurrents[bName] = arr;
            }
            arr.set(vals, off);
          }
        }
        const existingBranches = new Set(Object.keys(branchCurrents).map((k) => `i(${k.toLowerCase()})`));
        deviceCurrents = extractRealDeviceCurrents(circuit, voltages, existingBranches);
      } else if (src2 === 'TEMP') {
        // 2D nested sweep: outer = TEMP, inner = src1
        plotAxis = new Float64Array(totalPoints);
        voltages = {};
        for (const node of circuit.nodes) voltages[node] = new Float64Array(totalPoints);
        branchCurrents = {};
        const devOrder: string[] = [];
        const devData = new Map<string, Float64Array>();
        for (let j = 0; j < n2; j++) {
          const off = j * n1;
          plotAxis.set(axis1, off);
          const cT = new NativeCircuit(rescaleParsedForTemp(parsed, axis2![j]!), opts);
          try {
            const sub = cT.solveDcSweep(src1, axis1);
            for (const node of cT.nodes) voltages[node]!.set(sub.voltages[node]!, off);
            for (const [bName, vals] of Object.entries(sub.branchCurrents)) {
              let arr = branchCurrents[bName];
              if (!arr) {
                arr = new Float64Array(totalPoints);
                branchCurrents[bName] = arr;
              }
              arr.set(vals, off);
            }
            const existingBranches = new Set(Object.keys(sub.branchCurrents).map((k) => `i(${k.toLowerCase()})`));
            const subDev = extractRealDeviceCurrents(cT, sub.voltages, existingBranches);
            for (const s of subDev) {
              if (s.data.kind !== 'real') continue;
              let arr = devData.get(s.name);
              if (!arr) {
                arr = new Float64Array(totalPoints);
                devData.set(s.name, arr);
                devOrder.push(s.name);
              }
              arr.set(s.data.data, off);
            }
          } finally {
            cT.dispose();
          }
        }
        deviceCurrents = devOrder.map((name) => ({ name, data: { kind: 'real' as const, data: devData.get(name)! } }));
      } else {
        // 2D nested sweep: inner = TEMP, outer = src2
        // Build one NativeCircuit per temperature i, warm-start sweep across outer src2, scatter to j*n1 + i
        plotAxis = new Float64Array(totalPoints);
        voltages = {};
        for (const node of circuit.nodes) voltages[node] = new Float64Array(totalPoints);
        branchCurrents = {};
        const devOrder: string[] = [];
        const devData = new Map<string, Float64Array>();
        for (let i = 0; i < n1; i++) {
          const tVal = axis1[i]!;
          const cT = new NativeCircuit(rescaleParsedForTemp(parsed, tVal), opts);
          try {
            const sub = cT.solveDcSweep(src2!, axis2!);
            const existingBranches = new Set(Object.keys(sub.branchCurrents).map((k) => `i(${k.toLowerCase()})`));
            const subDev = extractRealDeviceCurrents(cT, sub.voltages, existingBranches);
            for (let j = 0; j < n2; j++) {
              const idx = j * n1 + i;
              plotAxis[idx] = tVal;
              for (const node of cT.nodes) voltages[node]![idx] = sub.voltages[node]![j]!;
              for (const [bName, vals] of Object.entries(sub.branchCurrents)) {
                let arr = branchCurrents[bName];
                if (!arr) {
                  arr = new Float64Array(totalPoints);
                  branchCurrents[bName] = arr;
                }
                arr[idx] = vals[j]!;
              }
              for (const s of subDev) {
                if (s.data.kind !== 'real') continue;
                let arr = devData.get(s.name);
                if (!arr) {
                  arr = new Float64Array(totalPoints);
                  devData.set(s.name, arr);
                  devOrder.push(s.name);
                }
                arr[idx] = s.data.data[j]!;
              }
            }
          } finally {
            cT.dispose();
          }
        }
        deviceCurrents = devOrder.map((name) => ({ name, data: { kind: 'real' as const, data: devData.get(name)! } }));
      }

      const plot = rawPlot(
        'DC transfer characteristic',
        'DC transfer characteristic',
        card,
        axisName,
        plotAxis,
        [...nodeSeries(circuit, voltages), ...branchSeries(branchCurrents), ...deviceCurrents],
        axisType,
      );
      raw = { dialect: 'ngspice', encoding: 'utf8', rawType: 'ascii', plots: [plot] };
    }

    const metrics = extractMetrics(raw);
    // `.meas` cards are part of the netlist text; evaluate them on this plot.
    // Unsupported syntax throws (fail-closed); a valid measure whose event is
    // absent becomes a warning and is omitted (see native/meas.ts).
    if ((analysis.kind === 'tf' || analysis.kind === 'noise') && parsed.meas.length > 0) {
      warnings.push(`.meas ignored: not supported on .${analysis.kind} analyses`);
    }
    const measurements =
      analysis.kind === 'tf' || analysis.kind === 'noise'
        ? []
        : evaluateNativeMeasCards(parsed.meas, raw.plots[0]!, analysis.kind, warnings);
    if (parsed.four.length > 0) {
      if (analysis.kind !== 'tran') {
        warnings.push('.four ignored: only transient analyses are supported');
      } else {
        measurements.push(...evaluateNativeFourCards(parsed.four, raw.plots[0]!, warnings));
      }
    }
    return { analysis, raw, metrics, measurements, warnings, ...(diag !== undefined ? { diag } : {}) };
  } finally {
    circuit.dispose();
  }
}

export interface NativeStepSpec {
  param: string;
  values: number[];
  isTemp?: boolean;
}

/** Parse `.step [lin|oct|dec] param <name> ...` or `.step [lin|oct|dec] temp ...` cards from a netlist. */
export function parseNativeStepCards(netlistText: string): NativeStepSpec[] {
  const specs: NativeStepSpec[] = [];
  for (const raw of netlistText.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.replace(/(?:;|\s\$).*$/, '').trim();
    if (!/^\.step\b/i.test(line)) continue;
    const toks = tokens(line.replace(/^\.step\b/i, ''));
    if (toks.length < 3) throw new Error(`malformed .step directive: ${line}`);
    let idx = 0;
    let mode: 'lin' | 'oct' | 'dec' = 'lin';
    const first = toks[0]!.toLowerCase();
    if (first === 'lin' || first === 'oct' || first === 'dec') {
      mode = first;
      idx++;
    }
    const kindTok = toks[idx]?.toLowerCase();
    let param: string;
    let isTemp = false;
    if (kindTok === 'temp') {
      isTemp = true;
      param = 'temp';
      idx++;
    } else if (kindTok === 'param') {
      idx++;
      const pName = toks[idx]?.toLowerCase();
      if (!pName) throw new Error(`malformed .step param name: ${line}`);
      param = pName;
      idx++;
    } else {
      throw new Error(`native backend only supports '.step param ...' or '.step temp ...' (got '${line}')`);
    }
    if (toks[idx]?.toLowerCase() === 'list') {
      const vals = toks.slice(idx + 1).map((t) => parseSpiceNumber(t));
      if (vals.length === 0) throw new Error(`.step ${isTemp ? 'temp' : `param ${param}`} list has no values: ${line}`);
      if (isTemp && vals.some((v) => !Number.isFinite(v) || v <= -273.15)) {
        throw new Error(`invalid .step temp value (must be > -273.15 °C): ${line}`);
      }
      specs.push({ param, values: vals, ...(isTemp ? { isTemp: true } : {}) });
      continue;
    }
    if (toks.length - idx < 3) {
      throw new Error(`.step ${isTemp ? 'temp' : `param ${param}`} needs <start> <stop> <step>: ${line}`);
    }
    const start = parseSpiceNumber(toks[idx]!);
    const stop = parseSpiceNumber(toks[idx + 1]!);
    const stepArg = parseSpiceNumber(toks[idx + 2]!);
    const values: number[] = [];
    if (mode === 'lin') {
      if (stepArg === 0) throw new Error(`.step increment must be non-zero: ${line}`);
      const inc = (stop >= start ? Math.abs(stepArg) : -Math.abs(stepArg));
      const count = Math.floor((stop - start) / inc + 1e-9) + 1;
      if (count > 50_000) throw new Error(`.step produces ${count} points (limit 50,000): ${line}`);
      for (let i = 0; i < count; i++) values.push(start + inc * i);
    } else {
      if (!(start > 0) || !(stop > 0) || !(stepArg > 0)) {
        throw new Error(`.step ${mode} requires positive start, stop, and points: ${line}`);
      }
      const base = mode === 'oct' ? 2 : 10;
      const span = Math.log(stop / start) / Math.log(base);
      const count = Math.max(1, Math.round(Math.abs(span) * stepArg));
      if (count > 50_000) throw new Error(`.step produces ${count + 1} points (limit 50,000): ${line}`);
      for (let i = 0; i <= count; i++) {
        values.push(start * Math.pow(stop / start, i / count));
      }
    }
    if (isTemp && values.some((v) => !Number.isFinite(v) || v <= -273.15)) {
      throw new Error(`invalid .step temp range (must be > -273.15 °C): ${line}`);
    }
    specs.push({ param, values, ...(isTemp ? { isTemp: true } : {}) });
  }
  return specs;
}

/** Parse netlist text, then run one analysis card (supporting `.step param` sweeps). */
export function runNativeAnalysis(
  netlistText: string,
  card: string,
  opts: NativeRunOptions = {},
): NativeRunResult {
  const stepSpecs = parseNativeStepCards(netlistText);
  if (stepSpecs.length === 0) {
    let resolvedCard = card;
    if (card.includes('{')) {
      const resolvedParams = new Map<string, number>();
      preprocessNativeNetlist(netlistText, {
        ...(opts.baseDir ? { baseDir: opts.baseDir } : {}),
        outParams: resolvedParams,
      });
      resolvedCard = substituteNativeCardExprs(card, resolvedParams, 1);
    }
    // Parse leniently so the analysis-aware check in runNativeAnalysisOn can name
    // the analysis type in the fail-closed error (parseNativeNetlist itself is strict).
    const parsed = parseNativeNetlist(netlistText, { allowUnsupportedModelParams: true, ...(opts.baseDir ? { baseDir: opts.baseDir } : {}) });
    return runNativeAnalysisOn(parsed, resolvedCard, opts);
  }

  // Build Cartesian product of `.step param` values
  let combos: Array<Array<[string, number]>> = [[]];
  for (const spec of stepSpecs) {
    const next: Array<Array<[string, number]>> = [];
    for (const prev of combos) {
      for (const v of spec.values) next.push([...prev, [spec.param, v]]);
    }
    combos = next;
    if (combos.length > 50_000) {
      throw new Error(`.step combinations (${combos.length}) exceed native limit of 50,000`);
    }
  }

  const allPlots: RawPlot[] = [];
  const allMeasurements: NativeMeasurement[] = [];
  const warningSet = new Set<string>();
  let firstAnalysis: NativeAnalysis | null = null;
  let firstDiag: OpDiagnostics | null | undefined;

  const tempStepParams = new Set(stepSpecs.filter((s) => s.isTemp).map((s) => s.param));
  for (let s = 0; s < combos.length; s++) {
    const overrides = new Map<string, number>();
    let stepTempC: number | undefined;
    for (const [k, v] of combos[s]!) {
      if (tempStepParams.has(k)) stepTempC = v;
      else overrides.set(k, v);
    }
    const stepParams = new Map<string, number>();
    const preprocessed = preprocessNativeNetlist(netlistText, {
      ...(opts.baseDir ? { baseDir: opts.baseDir } : {}),
      ...(overrides.size > 0 ? { paramOverrides: overrides } : {}),
      rngSeed: s + 1,
      outParams: stepParams,
    });
    const resolvedCard = card.includes('{') ? substituteNativeCardExprs(card, stepParams, s + 1) : card;
    const parsedBase = parseNativeNetlist(preprocessed, {
      allowUnsupportedModelParams: true,
      ignoreStep: true,
    });
    const parsed = stepTempC !== undefined ? rescaleParsedForTemp(parsedBase, stepTempC) : parsedBase;
    const res = runNativeAnalysisOn(parsed, resolvedCard, opts);
    if (firstAnalysis === null) firstAnalysis = res.analysis;
    if (firstDiag === undefined && res.diag !== undefined) firstDiag = res.diag;
    for (const p of res.raw.plots) {
      for (const [k, v] of combos[s]!) p.rawParams[k] = String(v);
      allPlots.push(p);
    }
    allMeasurements.push(...res.measurements);
    for (const w of res.warnings) warningSet.add(w);
  }
  if (opts.diag && combos.length > 1 && firstDiag !== undefined) {
    warningSet.add(`diag reflects first .step combination only (${combos.length} total steps)`);
  }

  const raw: RawFile = { dialect: 'ngspice', encoding: 'utf8', rawType: 'ascii', plots: allPlots };
  const metrics = extractMetrics(raw);
  return {
    analysis: firstAnalysis!,
    raw,
    metrics,
    measurements: allMeasurements,
    warnings: [...warningSet],
    ...(firstDiag !== undefined ? { diag: firstDiag } : {}),
  };
}

export interface NativeEligibilityResult {
  supported: boolean;
  reason?: string;
}

/**
 * Authoritative preflight for `-s auto` routing. Mirrors `runNativeAnalysis`:
 * handles `.step param` expansion, `{param}` card/measure substitution,
 * `validateNativeAnalysis`, `NativeCircuit` dry-run construction (behavioral
 * expression compilation & ref binding), and per-analysis semantic checks.
 */
export function checkNativeEligibility(
  netlistText: string,
  analysisCard: string | null,
  extraMeasures: readonly string[] = [],
  opts: { baseDir?: string; nativeOptions?: NativeEngineOptions } = {},
): NativeEligibilityResult {
  if (/^\s*\.control\b/im.test(netlistText)) {
    return { supported: false, reason: '.control block is not supported by native backend' };
  }
  if (/^\s*\.options?\b.*\b(?:reltol|abstol|vntol|trtol|gmin|chgtol)\s*=/im.test(netlistText)) {
    return { supported: false, reason: 'explicit solver tolerance .options (reltol/abstol/vntol/trtol/gmin/chgtol) are not supported by native backend' };
  }
  try {
    const stepSpecs = parseNativeStepCards(netlistText);
    const resolvedParams = new Map<string, number>();
    const parseOpts = {
      ...(opts.baseDir ? { baseDir: opts.baseDir } : {}),
      ...(opts.nativeOptions?.allowUnsupportedModelParams ? { allowUnsupportedModelParams: true } : {}),
    };

    let parsed: ReturnType<typeof parseNativeNetlist>;
    if (stepSpecs.length > 0) {
      let totalCombos = 1;
      const firstOverrides = new Map<string, number>();
      let firstTempC: number | undefined;
      for (const spec of stepSpecs) {
        totalCombos *= spec.values.length;
        if (totalCombos > 50_000) {
          return { supported: false, reason: `.step combinations (${totalCombos}) exceed native limit of 50,000` };
        }
        if (spec.isTemp) firstTempC = spec.values[0]!;
        else firstOverrides.set(spec.param, spec.values[0]!);
      }
      const preprocessed = preprocessNativeNetlist(netlistText, {
        ...(opts.baseDir ? { baseDir: opts.baseDir } : {}),
        ...(firstOverrides.size > 0 ? { paramOverrides: firstOverrides } : {}),
        rngSeed: 1,
        outParams: resolvedParams,
      });
      const parsedBase = parseNativeNetlist(preprocessed, {
        ...parseOpts,
        ignoreStep: true,
      });
      parsed = firstTempC !== undefined ? rescaleParsedForTemp(parsedBase, firstTempC) : parsedBase;
    } else {
      const needsParamMap =
        (analysisCard !== null && analysisCard.includes('{')) ||
        extraMeasures.some((m) => m.includes('{'));
      if (needsParamMap) {
        preprocessNativeNetlist(netlistText, {
          ...(opts.baseDir ? { baseDir: opts.baseDir } : {}),
          outParams: resolvedParams,
        });
      }
      parsed = parseNativeNetlist(netlistText, parseOpts);
    }

    for (const card of parsed.meas) parseNativeMeasCard(card);
    for (const card of extraMeasures) {
      const resolvedMeas = card.includes('{') ? substituteNativeCardExprs(card, resolvedParams, 1) : card;
      parseNativeMeasCard(resolvedMeas);
    }

    const analysis =
      analysisCard !== null
        ? parseNativeAnalysis(analysisCard.includes('{') ? substituteNativeCardExprs(analysisCard, resolvedParams, 1) : analysisCard)
        : null;

    if (analysis !== null) {
      validateNativeAnalysis(parsed, analysis, opts.nativeOptions ?? {});
    }

    // Dry-run circuit construction validates behavioral expressions, K/F/H bindings,
    // and branch current references before committing `-s auto` to native.
    const circuit = new NativeCircuit(parsed, opts.nativeOptions ?? {});

    if (analysis !== null) {
      if (analysis.kind === 'tran') {
        const dtEff = analysis.tmax !== null ? Math.min(analysis.tstep, analysis.tmax) : analysis.tstep;
        const steps = Math.max(1, Math.round(analysis.tstop / dtEff));
        if (steps > 5_000_000) {
          return { supported: false, reason: `transient needs ${steps} steps (exceeds native limit)` };
        }
      } else if (analysis.kind === 'ac') {
        if (circuit.totalBehDdt > 0 || circuit.totalBehIdt > 0) {
          return { supported: false, reason: '.ac does not support time-derivative/integral behavioral operators (ddt/idt/sdt)' };
        }
      } else if (analysis.kind === 'dc') {
        const sourceNames = new Set(
          parsed.elements.filter((e) => e.kind === 'V' || e.kind === 'I').map((e) => e.name.toUpperCase()),
        );
        const axes: NativeDcSweepAxis[] = [
          { source: analysis.source, start: analysis.start, stop: analysis.stop, step: analysis.step },
          ...(analysis.outer ? [analysis.outer] : []),
        ];
        let totalPoints = 1;
        for (const ax of axes) {
          const up = ax.source.toUpperCase();
          if (up !== 'TEMP' && !sourceNames.has(up)) {
            return { supported: false, reason: `.dc sweep source '${ax.source}' is not an independent V/I source` };
          }
          if (!Number.isFinite(ax.start) || !Number.isFinite(ax.stop) || !Number.isFinite(ax.step) || ax.step === 0) {
            return { supported: false, reason: '.dc step must be finite and non-zero' };
          }
          const span = (ax.stop - ax.start) / ax.step;
          if (span < -1e-9) return { supported: false, reason: '.dc start/stop/step have inconsistent signs' };
          const pts = Math.floor(Math.max(0, span) + 1e-9) + 1;
          if (pts > 100_000) return { supported: false, reason: `.dc needs ${pts} points (exceeds native limit)` };
          if (up === 'TEMP' && (ax.start <= -273.15 || ax.stop <= -273.15)) {
            return { supported: false, reason: 'invalid .dc TEMP sweep range' };
          }
          totalPoints *= pts;
        }
        if (totalPoints > 100_000) {
          return { supported: false, reason: `.dc needs ${totalPoints} points (exceeds native limit)` };
        }
      } else if (analysis.kind === 'tf' || analysis.kind === 'noise') {
        const inUp = analysis.inSrc.toUpperCase();
        const hasIn = parsed.elements.some((e) => (e.kind === 'V' || e.kind === 'I') && e.name.toUpperCase() === inUp);
        if (!hasIn) {
          return { supported: false, reason: `.${analysis.kind} input source '${analysis.inSrc}' not found` };
        }
        const nodeSet = new Set(circuit.nodes);
        const checkNode = (nm: string): boolean => nm === '' || nm === '0' || nm === 'gnd' || nodeSet.has(nm.toLowerCase());
        if (analysis.kind === 'tf') {
          if (analysis.outVar.kind === 'v') {
            if (!checkNode(analysis.outVar.pos) || (analysis.outVar.neg !== null && !checkNode(analysis.outVar.neg))) {
              return { supported: false, reason: '.tf output node not found in circuit' };
            }
          } else {
            const outUp = analysis.outVar.source.toUpperCase();
            const hasOutBranch = parsed.elements.some((e) => (e.kind === 'V' || e.kind === 'L') && e.name.toUpperCase() === outUp);
            if (!hasOutBranch) {
              return { supported: false, reason: `.tf output current source '${analysis.outVar.source}' has no DC branch row` };
            }
          }
        } else {
          if (!checkNode(analysis.outPos) || (analysis.outNeg !== null && !checkNode(analysis.outNeg))) {
            return { supported: false, reason: '.noise output node not found in circuit' };
          }
        }
      } else if (analysis.kind === 'fra') {
        if (!(parsed.fraAnalyzers ?? []).some((a) => a.enabled)) {
          return { supported: false, reason: '.fra requires at least one enabled @ analyzer' };
        }
      }
    }

    return { supported: true };
  } catch (err) {
    return { supported: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
