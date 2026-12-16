/**
 * Analysis cards → native engine runs → solver-agnostic RawFile + metrics
 * (+ `.meas` evaluation, see native/meas.ts).
 *
 * Supported: .op, .tran, .ac (dec/oct/lin), .dc (single source sweep).
 * `.noise/.tf/.pz` and multi-dimensional `.dc` are rejected explicitly.
 */

import type { RawFile, RawPlot, Series } from '../raw/types.js';
import type { SolverMetrics } from '../validate/metrics.js';
import { extractMetrics } from '../validate/metrics.js';
import { NativeCircuit, type NativeEngineOptions } from './circuit.js';
import { evaluateNativeMeasCards, type NativeMeasurement } from './meas.js';
import { parseNativeNetlist, parseSpiceNumber, formatUnsupportedModelParamsError, nonDeliverableModelParamWarnings } from './netlist.js';

/** Single source of truth for native engine capabilities (consumed by MCP inspect). */
export const NATIVE_CAPABILITIES = {
  devices: ['R', 'C', 'L', 'K', 'T', 'V', 'I', 'E', 'G', 'F', 'H', 'D', 'Q', 'M (NMOS/PMOS/VDMOS)', 'J', 'Z', 'S', 'W', 'B', 'A (LTspice digital)', 'X (.subckt / .include / .lib)'],
  analyses: ['.op', '.tran', '.ac', '.dc'],
  sources: ['DC', 'AC', 'PULSE', 'SIN', 'PWL', 'EXP', 'SFFM'],
  features: [
    'recursive .include/.lib/.subckt expansion, .param/{expr} evaluation, nonlinear behavioral E/G/B (VALUE/TABLE/IF/LIMIT) with exact AD Jacobian, smooth VSWITCH/ISWITCH',
    'real discrete device parameters: D(Is,N,BV,IBV,Rs,Cjo,Vj,M,Tt,Fc,Tnom,Xti,Eg), Q(NPN/PNP,Is,Bf,Br,Vaf,Nf,Nr,Cje,Vje,Mje,Tf,Cjc,Vjc,Mjc,Tr,Fc,Tnom,Xti,Eg,Xtb), M(NMOS/PMOS,Level=1,Vto,Kp,Lambda,W,L,Ld,Gamma,Phi,Tox,Cgso,Cgdo,Cgbo,Cbd,Cbs,Pb,Mj,Fc,Is,Tnom)',
    '.meas evaluation (tran/ac/dc/op) and .four harmonic & THD analysis',
    'AC small-signal linearization around DC operating point (D/Q/M including junction & Meyer capacitances)',
    '.temp / .options temp=<T> temperature scaling for diodes, BJTs, MOSFETs and resistors (TC1/TC2)',
    '4-stage DC convergence chain (Newton + pnjlim/fetlim -> Gmin stepping -> Source stepping -> PTC)',
    'LTE adaptive transient with breakpoint locking & step-halving retry',
  ],
  unsupported: [
    '.noise/.tf/.pz/.control/.step',
    'BJT Rb/Rc/Re/Ikf/Ise/Isc, MOSFET Level>=2 / BSIM3/4 without dialect import, JFET/MESFET temp & caps',
  ],
} as const;

export type NativeAnalysis =
  | { kind: 'op' }
  | { kind: 'tran'; tstep: number; tstop: number; tstart: number; tmax: number | null; uic: boolean }
  | { kind: 'ac'; scale: 'dec' | 'oct' | 'lin'; points: number; fstart: number; fstop: number }
  | { kind: 'dc'; source: string; start: number; stop: number; step: number };

export interface NativeRunResult {
  analysis: NativeAnalysis;
  raw: RawFile;
  metrics: SolverMetrics;
  /** Scalar `.meas` results evaluated on this analysis (tran/ac/dc/op subset). */
  measurements: NativeMeasurement[];
  warnings: string[];
}

const ANALYSIS_RE = /^\s*\.(op|tran|ac|dc|noise|tf|pz)\b(.*)$/i;

function tokens(rest: string): string[] {
  return rest.replace(/,/g, ' ').split(/\s+/).filter(Boolean);
}

/** Parse one raw analysis card. Throws for unsupported analyses. */
export function parseNativeAnalysis(card: string): NativeAnalysis {
  const trimmed = card.trim();
  if (!trimmed) return { kind: 'op' };
  const m = ANALYSIS_RE.exec(trimmed);
  if (!m) throw new Error(`native backend cannot parse analysis card: ${trimmed}`);
  const kind = m[1]!.toLowerCase();
  const p = tokens(m[2]!);

  if (kind === 'op') return { kind: 'op' };

  if (kind === 'tran') {
    const uic = p.some((t) => t.toLowerCase() === 'uic');
    const args = p.filter((t) => t.toLowerCase() !== 'uic');
    if (args.length < 1) throw new Error(`.tran needs at least tstop: ${trimmed}`);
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
    return { kind: 'tran', tstep, tstop, tstart, tmax, uic };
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
    // .dc [lin] <source> <start> <stop> <step>
    const args = p[0]?.toLowerCase() === 'lin' ? p.slice(1) : p;
    if (args.length < 4) throw new Error(`.dc needs <source> <start> <stop> <step>: ${trimmed}`);
    if (args[0]!.toLowerCase() === 'oct' || args[0]!.toLowerCase() === 'dec') {
      throw new Error(`native backend only supports linear .dc sweeps: ${trimmed}`);
    }
    return {
      kind: 'dc',
      source: args[0]!.toUpperCase(),
      start: parseNativeNumber(args[1]!),
      stop: parseNativeNumber(args[2]!),
      step: parseNativeNumber(args[3]!),
    };
  }

  throw new Error(`native backend does not support .${kind} yet — use an external solver`);
}

function parseNativeNumber(token: string): number {
  return parseSpiceNumber(token);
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
    ...series.map((s) => ({ name: s.name, type: s.data.kind === 'complex' ? 'complex' : 'voltage' })),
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
    // Precompute harmonic cos/sin tables once per .four card via Chebyshev recurrence
    // (shared across all variables instead of 9*N*V transcendentals).
    const cosTab = Array.from({ length: 10 }, () => new Float64Array(n));
    const sinTab = Array.from({ length: 10 }, () => new Float64Array(n));
    for (let j = 0; j < n; j++) {
      const theta = (-2 * Math.PI * j) / n;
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
      for (let j = 0; j < n; j++) {
        const xj = x[i0 + j]!;
        dc += xj;
        for (let k = 1; k <= 9; k++) {
          re[k]! += xj * cosTab[k]![j]!;
          im[k]! += xj * sinTab[k]![j]!;
        }
      }
      dc /= n;
      out.push({ name: `four(${varName})_dc`, value: dc, analysisType: 'tran', card });
      const mags: number[] = [];
      for (let k = 1; k <= 9; k++) {
        const mag = (2 / n) * Math.hypot(re[k]!, im[k]!);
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
    if (analysis.kind === 'tran' && !analysis.uic && parsed.ic.inductorCurrents.size > 0) {
      throw new Error(
        'native backend: .ic i(L) requires UIC on the .tran card (e.g. `.tran <tstep> <tstop> UIC`); ' +
          'inductor initial currents are only applied with UIC',
      );
    }
    if (analysis.kind !== 'tran') {
      warnings.push('.ic ignored: only a transient analysis uses initial conditions');
    }
  }
  if (parsed.nodeset.size > 0 && analysis.kind === 'tran' && analysis.uic) {
    warnings.push('.nodeset ignored: UIC transient skips the DC operating point (nodeset is a DC initial guess only)');
  }
  if (parsed.nodeset.size > 0 && analysis.kind === 'ac') {
    warnings.push('.nodeset has no effect on AC analysis (small-signal solve around zero bias)');
  }
  return warnings;
}

/** Run one analysis card against a parsed netlist using the native engine. */
export function runNativeAnalysisOn(
  parsed: ReturnType<typeof parseNativeNetlist>,
  card: string,
  opts: NativeEngineOptions = {},
): NativeRunResult {
  const analysis = parseNativeAnalysis(card);
  const warnings = validateNativeAnalysis(parsed, analysis, opts);
  const circuit = new NativeCircuit(parsed, opts);
  try {
    let raw: RawFile;

    if (analysis.kind === 'op') {
      const dc = circuit.solveDc();
      const series: Array<{ name: string; data: Series }> = [
        ...circuit.nodes.map((n) => ({ name: `v(${n})`, data: { kind: 'real' as const, data: Float64Array.of(dc.voltages[n]!) } })),
        ...Object.entries(dc.branchCurrents).map(([n, v]) => ({
          name: `i(${n.toLowerCase()})`,
          data: { kind: 'real' as const, data: Float64Array.of(v) },
        })),
      ];
      const plot: RawPlot = {
        title: 'Operating Point',
        plotname: 'Operating Point',
        command: '.op',
        flags: ['real'],
        rawParams: {},
        variables: series.map((s) => ({ name: s.name, type: 'voltage' })),
        nPoints: 1,
        series: series.map((s) => s.data),
      };
      raw = { dialect: 'ngspice', encoding: 'utf8', rawType: 'ascii', plots: [plot] };
    } else if (analysis.kind === 'tran') {
      // SPICE .tran 语义：tmax 钳制固定步长（min(tstep,tmax)）；tstart 之后才输出采样。
      // 内部仍从 0 积分（固定步长没有稳态捷径），因此指标/波形只覆盖 [tstart, tstop]。
      const result = circuit.solveTran(analysis.tstop, analysis.tstep, 'trap', {
        uic: analysis.uic,
        ...(analysis.tstart > 0 ? { tstart: analysis.tstart } : {}),
        ...(analysis.tmax !== null ? { tmax: analysis.tmax } : {}),
      });
      warnings.push(...result.warnings);
      const plot = rawPlot(
        'Transient Analysis',
        'Transient Analysis',
        card,
        'time',
        result.times,
        [...nodeSeries(circuit, result.voltages), ...branchSeries(result.branchCurrents)],
      );
      raw = { dialect: 'ngspice', encoding: 'utf8', rawType: 'ascii', plots: [plot] };
    } else if (analysis.kind === 'ac') {
      const result = circuit.acSweep(analysis.fstart, analysis.fstop, analysis.points, analysis.scale);
      const plot = rawPlot(
        'AC Analysis',
        'AC Analysis',
        card,
        'frequency',
        result.freqs,
        [...nodeSeriesComplex(circuit, result.voltages), ...branchSeriesComplex(result.branchCurrents)],
        'frequency',
      );
      raw = { dialect: 'ngspice', encoding: 'utf8', rawType: 'ascii', plots: [plot] };
    } else {
      // DC sweep
      if (analysis.step === 0) throw new Error('.dc step must be non-zero');
      const span = (analysis.stop - analysis.start) / analysis.step;
      if (span < 0) throw new Error('.dc start/stop/step have inconsistent signs');
      const points = Math.max(1, Math.floor(span + 1e-9) + 1);
      if (points > 100_000) throw new Error(`.dc needs ${points} points; increase the step`);
      const axis = new Float64Array(points);
      for (let i = 0; i < points; i++) axis[i] = analysis.start + analysis.step * i;
      const sweepRes = circuit.solveDcSweep(analysis.source, axis);
      const plot = rawPlot(
        'DC transfer characteristic',
        'DC transfer characteristic',
        card,
        analysis.source.toLowerCase(),
        axis,
        [...nodeSeries(circuit, sweepRes.voltages), ...branchSeries(sweepRes.branchCurrents)],
      );
      raw = { dialect: 'ngspice', encoding: 'utf8', rawType: 'ascii', plots: [plot] };
    }

    const metrics = extractMetrics(raw);
    // `.meas` cards are part of the netlist text; evaluate them on this plot.
    // Unsupported syntax throws (fail-closed); a valid measure whose event is
    // absent becomes a warning and is omitted (see native/meas.ts).
    const measurements = evaluateNativeMeasCards(parsed.meas, raw.plots[0]!, analysis.kind, warnings);
    if (parsed.four.length > 0) {
      if (analysis.kind !== 'tran') {
        warnings.push('.four ignored: only transient analyses are supported');
      } else {
        measurements.push(...evaluateNativeFourCards(parsed.four, raw.plots[0]!, warnings));
      }
    }
    return { analysis, raw, metrics, measurements, warnings };
  } finally {
    circuit.dispose();
  }
}

/** Parse netlist text, then run one analysis card. */
export function runNativeAnalysis(
  netlistText: string,
  card: string,
  opts: NativeEngineOptions = {},
): NativeRunResult {
  // Parse leniently so the analysis-aware check in runNativeAnalysisOn can name
  // the analysis type in the fail-closed error (parseNativeNetlist itself is strict).
  const parsed = parseNativeNetlist(netlistText, { allowUnsupportedModelParams: true, ...(opts.baseDir ? { baseDir: opts.baseDir } : {}) });
  return runNativeAnalysisOn(parsed, card, opts);
}
