/**
 * Native `.meas` evaluation (prototype).
 *
 * The native engine produces the same `RawFile`/`SolverMetrics` shape as the
 * external solvers; this module turns the netlist's `.meas` cards into the same
 * scalar `SimMeasurement` values the external log parsers produce, using the
 * existing measurement semantics (time-weighted mean/rms from `measure.ts`,
 * dB / phase helpers, log-frequency interpolation for AC).
 *
 * Supported subset (tran/ac/dc; `.op` for scalar types only):
 *   - scalar: `MAX` / `MIN` / `AVG` / `RMS` / `FINAL` with `FROM=`/`TO=`
 *   - crossing: `WHEN <var>=<value>` (returns axis position), with
 *     `TD=`, `FROM=`, `TO=`, `RISE=n`, `FALL=n`, `CROSS=n`, `LAST`
 *   - sampling: `FIND <var> AT=<axis>` and `FIND <var> WHEN <var2>=<value>`
 *   - delay: `TRIG <var>=<value> [RISE|FALL|CROSS|LAST] TARG <var>=<value> …`
 *     (result = target crossing − trigger crossing)
 * Expressions: `v(node)`, `i(source)`, differential `v(a,b)` / `i(a,b)`, and the
 * AC wrappers `mag()`, `vdb()`/`db()`, `vp()`/`phase()`, `real()`, `imag()`.
 *
 * Failure policy:
 *   - unsupported type/function/variable or malformed card → **throw** (the run
 *     fails with an actionable message; never a silently missing measurement)
 *   - a *valid* measure whose event is absent (no crossing, empty FROM/TO
 *     window) → warning + the measure is omitted (same spirit as ngspice's
 *     "measure … failed and were excluded").
 *   - typed `.meas` cards for another analysis type are skipped here: the split
 *     layer already attaches each measure to its own analysis run.
 */

import type { RawPlot } from '../raw/types.js';
import { db20 } from '../measure/measure.js';
import { parseSpiceNumber } from './netlist.js';

export type MeasAnalysisKind = 'tran' | 'ac' | 'dc' | 'op' | 'fra';

export interface NativeMeasurement {
  /** Result name as written in the `.meas` card. */
  name: string;
  value: number;
  /** Analysis that produced the value. */
  analysisType: MeasAnalysisKind;
  card: string;
}

type MeasTransform = 'value' | 'mag' | 'db' | 'phase' | 'real' | 'imag';

interface MeasExpr {
  raw: string;
  transform: MeasTransform;
  /** Raw series names, e.g. ['v(out)'] or ['v(a)','v(b)'] (differential). */
  vars: string[];
}

interface MeasRange {
  from?: number;
  to?: number;
  td?: number;
  /** 1-based rising crossing index */
  rise?: number;
  /** 1-based falling crossing index */
  fall?: number;
  /** 1-based crossing index regardless of direction */
  cross?: number;
  /** pick the last matching crossing instead of the n-th */
  last?: boolean;
}

type ScalarMetric = 'MAX' | 'MIN' | 'AVG' | 'RMS' | 'FINAL' | 'PP' | 'INTEG';

interface CrossPart {
  expr: MeasExpr;
  target: number;
  range: MeasRange;
}

type MeasSpec =
  | { kind: 'scalar'; metric: ScalarMetric; expr: MeasExpr; range: MeasRange }
  | { kind: 'when'; expr: MeasExpr; target: number; range: MeasRange }
  | { kind: 'findAt'; expr: MeasExpr; at: number }
  | { kind: 'derivAt'; expr: MeasExpr; at: number }
  | { kind: 'findWhen'; expr: MeasExpr; whenExpr: MeasExpr; target: number; range: MeasRange }
  | { kind: 'trigTarg'; trig: CrossPart; targ: CrossPart };

export interface ParsedNativeMeas {
  card: string;
  /** Explicit `.meas <type>` prefix, or null for untyped cards. */
  analysisType: string | null;
  name: string;
  spec: MeasSpec;
}

const CARD_RE = /^\.meas(?:ure)?\s+(.+)$/i;
const ANALYSIS_PREFIXES = new Set(['ac', 'tran', 'dc', 'op', 'noise', 'tf', 'pz', 'fra']);
const SCALAR_METRICS = new Set<string>(['MAX', 'MIN', 'AVG', 'RMS', 'FINAL', 'PP', 'INTEG']);
const SUPPORTED_TYPES = 'MAX, MIN, PP, AVG, RMS, INTEG, FINAL, WHEN, FIND, DERIV, TRIG/TARG (with RISE/FALL/CROSS/LAST)';
const WRAPPERS: Record<string, MeasTransform> = {
  mag: 'mag',
  abs: 'mag',
  vdb: 'db',
  db: 'db',
  vp: 'phase',
  phase: 'phase',
  ph: 'phase',
  real: 'real',
  re: 'real',
  imag: 'imag',
  im: 'imag',
};

function fail(card: string, message: string): never {
  throw new Error(`${message}: ${card}`);
}

function parseMeasNumber(token: string, card: string): number {
  try {
    return parseSpiceNumber(token);
  } catch (err) {
    return fail(card, `bad numeric value '${token}' in .meas card (${(err as Error).message})`);
  }
}

function splitArgs(text: string): string[] {
  return text.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

/** Read `func(...)` (balanced parentheses) from the front of `text`. */
function readExpr(text: string, card: string): { exprText: string; rest: string } {
  const t = text.trim();
  const open = t.indexOf('(');
  if (open <= 0) {
    fail(card, `unsupported .meas expression '${t}' (expected v(...), i(...), mag(...), vdb(...), vp(...), real(...), imag(...))`);
  }
  let depth = 0;
  for (let i = open; i < t.length; i++) {
    if (t[i] === '(') depth++;
    else if (t[i] === ')') {
      depth--;
      if (depth === 0) return { exprText: t.slice(0, i + 1), rest: t.slice(i + 1).trim() };
    }
  }
  return fail(card, `unbalanced parentheses in .meas expression '${t}'`);
}

const MEAS_CURRENT_FNS = new Set(['i', 'ic', 'ib', 'ie', 'id', 'ig', 'is']);

function parseMeasExpr(text: string, card: string): MeasExpr {
  const t = text.trim();
  const m = /^([A-Za-z_]\w*)\s*\((.*)\)$/s.exec(t);
  if (!m) {
    fail(card, `unsupported .meas expression '${t}' (expected v(...), i(...), ic/ib/ie/id/ig/is(...), mag(...), vdb(...), vp(...), real(...), imag(...))`);
  }
  const fn = m[1]!.toLowerCase();
  const inner = m[2]!.trim();
  if (fn === 'v' || MEAS_CURRENT_FNS.has(fn)) {
    const args = splitArgs(inner);
    if (args.length < 1 || args.length > 2) fail(card, `.meas expression '${t}' needs one or two names`);
    return { raw: t, transform: 'value', vars: args.map((a) => `${fn}(${a})`) };
  }
  const transform = WRAPPERS[fn];
  if (!transform) {
    fail(card, `unsupported .meas function '${fn}' (supported: v, i, mag, vdb, vp, real, imag)`);
  }
  const args = splitArgs(inner);
  // vdb(out) / mag(out) shorthand: bare name resolves either directly (e.g. FRA `gain_1`,
  // `impedance_z1`, `probe_p1`) or as voltage `v(name)` during resolveExpr.
  if (args.length === 1 && !args[0]!.includes('(')) {
    return { raw: t, transform, vars: [args[0]!] };
  }
  const base = parseMeasExpr(inner, card);
  if (base.transform !== 'value') fail(card, `nested .meas wrapper in '${t}' is not supported`);
  return { ...base, raw: t, transform };
}

function parseMeasRange(
  text: string,
  card: string,
  opts: { allowCrossing: boolean },
): MeasRange {
  const range: MeasRange = {};
  let rest = text.trim();
  const re = /\b(FROM|TO|TD|RISE|FALL|CROSS)\s*=\s*(\S+)/gi;
  rest = rest.replace(re, (_all: string, key: string, raw: string) => {
    const k = key.toUpperCase();
    if (k === 'FROM') {
      range.from = parseMeasNumber(raw, card);
      return '';
    }
    if (k === 'TO') {
      range.to = parseMeasNumber(raw, card);
      return '';
    }
    if (!opts.allowCrossing) {
      fail(card, `.meas ${k} is only supported for crossing measures (WHEN/FIND WHEN/TRIG/TARG)`);
    }
    if (k === 'TD') {
      range.td = parseMeasNumber(raw, card);
      return '';
    }
    if (/^LAST$/i.test(raw)) {
      range.last = true;
      return '';
    }
    const n = Number.parseInt(raw, 10);
    if (!Number.isInteger(n) || n < 1) fail(card, `.meas ${k} must be a positive integer or LAST, got '${raw}'`);
    if (k === 'RISE') range.rise = n;
    else if (k === 'FALL') range.fall = n;
    else range.cross = n;
    return '';
  });
  if (/\bLAST\b/i.test(rest)) {
    range.last = true;
    rest = rest.replace(/\bLAST\b/gi, '');
  }
  if (rest.trim()) fail(card, `malformed .meas card (unexpected '${rest.trim()}')`);
  const directions = [range.rise, range.fall, range.cross].filter((v) => v !== undefined).length;
  if (directions > 1) fail(card, `.meas crossing direction is ambiguous (use only one of RISE/FALL/CROSS)`);
  if (range.from !== undefined && range.to !== undefined && range.from > range.to) {
    fail(card, `.meas FROM=${range.from} is greater than TO=${range.to}`);
  }
  return range;
}

function parseCrossPart(text: string, card: string): CrossPart {
  const { exprText, rest } = readExpr(text, card);
  let targetText: string;
  let specText: string;
  const valForm = /^VAL\s*=\s*(\S+)(.*)$/i.exec(rest);
  if (valForm) {
    targetText = valForm[1]!;
    specText = valForm[2]!;
  } else {
    const eqForm = /^=\s*(\S+)(.*)$/.exec(rest);
    if (!eqForm) fail(card, `crossing part needs 'VAL=<value>' or '=<value>': '${text.trim()}'`);
    targetText = eqForm[1]!;
    specText = eqForm[2]!;
  }
  return {
    expr: parseMeasExpr(exprText, card),
    target: parseMeasNumber(targetText, card),
    range: parseMeasRange(specText, card, { allowCrossing: true }),
  };
}

function parseTrigTarg(rest: string, card: string): MeasSpec {
  const m = /^TRIG\s+([\s\S]+?)\s+TARG\s+([\s\S]+)$/i.exec(rest);
  if (!m) fail(card, `.meas TRIG needs a matching TARG`);
  return { kind: 'trigTarg', trig: parseCrossPart(m[1]!, card), targ: parseCrossPart(m[2]!, card) };
}

function parseWhen(args: string, card: string): MeasSpec {
  const { exprText, rest } = readExpr(args, card);
  const m = /^=\s*(\S+)(.*)$/.exec(rest);
  if (!m) fail(card, `.meas WHEN needs '<var>=<value>'`);
  return {
    kind: 'when',
    expr: parseMeasExpr(exprText, card),
    target: parseMeasNumber(m[1]!, card),
    range: parseMeasRange(m[2]!, card, { allowCrossing: true }),
  };
}

function parseFind(args: string, card: string): MeasSpec {
  const { exprText, rest } = readExpr(args, card);
  const expr = parseMeasExpr(exprText, card);
  const at = /^AT\s*=\s*(\S+)(.*)$/i.exec(rest);
  if (at) {
    const tail = at[2]!.trim();
    if (tail) fail(card, `.meas FIND AT does not accept '${tail}'`);
    return { kind: 'findAt', expr, at: parseMeasNumber(at[1]!, card) };
  }
  const when = /^WHEN\s+([\s\S]+)$/i.exec(rest);
  if (!when) fail(card, `.meas FIND needs 'AT=<axis>' or 'WHEN <var>=<value>'`);
  const inner = readExpr(when[1]!, card);
  const eq = /^=\s*(\S+)(.*)$/.exec(inner.rest);
  if (!eq) fail(card, `.meas FIND WHEN needs '<var>=<value>'`);
  return {
    kind: 'findWhen',
    expr,
    whenExpr: parseMeasExpr(inner.exprText, card),
    target: parseMeasNumber(eq[1]!, card),
    range: parseMeasRange(eq[2]!, card, { allowCrossing: true }),
  };
}

/** Parse one `.meas`/`.measure` card. Throws (fail-closed) for unsupported syntax. */
export function parseNativeMeasCard(line: string): ParsedNativeMeas {
  const card = line.trim();
  const m = CARD_RE.exec(card);
  if (!m) fail(card, 'not a .meas card');
  const tokens = m[1]!.trim().split(/\s+/);
  let index = 0;
  let analysisType: string | null = null;
  if (tokens.length > 0 && ANALYSIS_PREFIXES.has(tokens[0]!.toLowerCase())) {
    analysisType = tokens[0]!.toLowerCase();
    index = 1;
  }
  const name = tokens[index];
  if (!name || name.includes('=')) fail(card, 'malformed .meas card (missing result name)');
  index++;
  const rest = tokens.slice(index).join(' ');
  if (!rest) fail(card, 'malformed .meas card (missing measurement type)');

  if (/^TRIG\b/i.test(rest)) return { card, analysisType, name, spec: parseTrigTarg(rest, card) };
  const typeMatch = /^([A-Za-z]+)\b([\s\S]*)$/.exec(rest);
  if (!typeMatch) fail(card, 'malformed .meas card (missing measurement type)');
  const type = typeMatch[1]!.toUpperCase();
  const args = typeMatch[2]!.trim();

  if (SCALAR_METRICS.has(type)) {
    const { exprText, rest: specText } = readExpr(args, card);
    return {
      card,
      analysisType,
      name,
      spec: {
        kind: 'scalar',
        metric: type as ScalarMetric,
        expr: parseMeasExpr(exprText, card),
        range: parseMeasRange(specText, card, { allowCrossing: false }),
      },
    };
  }
  if (type === 'WHEN') return { card, analysisType, name, spec: parseWhen(args, card) };
  if (type === 'FIND') return { card, analysisType, name, spec: parseFind(args, card) };
  if (type === 'DERIV') {
    const { exprText, rest: specText } = readExpr(args, card);
    const expr = parseMeasExpr(exprText, card);
    const at = /^AT\s*=\s*(\S+)(.*)$/i.exec(specText);
    if (!at) fail(card, `.meas DERIV needs 'AT=<axis>'`);
    const tail = at[2]!.trim();
    if (tail) fail(card, `.meas DERIV AT does not accept '${tail}'`);
    return { card, analysisType, name, spec: { kind: 'derivAt', expr, at: parseMeasNumber(at[1]!, card) } };
  }
  return fail(card, `native backend does not support .meas type '${type}' yet — supported: ${SUPPORTED_TYPES}`);
}

/* ------------------------------------------------------------------ *
 * Evaluation
 * ------------------------------------------------------------------ */

interface ResolvedExpr {
  transform: MeasTransform;
  /** Series indices in the plot (-1 never). */
  indices: number[];
}

interface Crossing {
  axis: number;
  rising: boolean;
}

interface Bounds {
  start: number;
  end: number;
  axis: Float64Array | null;
}

function plotAxis(plot: RawPlot): Float64Array | null {
  const first = plot.series[0];
  if (!first) return null;
  return first.kind === 'real' ? first.data : first.re;
}

/** Slack for axis comparisons: tstop/tstart land on floating-point grid edges. */
function axisTolerance(...values: Array<number | undefined>): number {
  let scale = 1;
  for (const v of values) if (v !== undefined && Number.isFinite(v)) scale = Math.max(scale, Math.abs(v));
  return 1e-12 * scale;
}

function resolveExpr(plot: RawPlot, expr: MeasExpr, card: string): ResolvedExpr {
  const names = plot.variables.map((v) => v.name.toLowerCase());
  const indices = expr.vars.map((wanted) => {
    let at = names.indexOf(wanted);
    if (at < 0 && !wanted.includes('(')) {
      at = names.indexOf(`v(${wanted})`);
    }
    if (at < 0) {
      const available = plot.variables
        .map((v) => v.name)
        .filter((n) => n.toLowerCase() !== 'frequency' && n.toLowerCase() !== 'time')
        .slice(0, 8)
        .join(', ');
      fail(card, `unknown .meas variable '${wanted}' (available: ${available}${plot.variables.length > 9 ? ', …' : ''})`);
    }
    return at;
  });
  return { transform: expr.transform, indices };
}

function sampleAt(plot: RawPlot, resolved: ResolvedExpr, i: number): number {
  let re = 0;
  let im = 0;
  let complex = false;
  for (let k = 0; k < resolved.indices.length; k++) {
    const s = plot.series[resolved.indices[k]!]!;
    const sign = k === 0 ? 1 : -1;
    if (s.kind === 'real') {
      re += sign * (s.data[i] ?? 0);
    } else {
      complex = true;
      re += sign * (s.re[i] ?? 0);
      im += sign * (s.im[i] ?? 0);
    }
  }
  switch (resolved.transform) {
    case 'real':
      return re;
    case 'imag':
      return im;
    case 'phase':
      return complex ? (Math.atan2(im, re) * 180) / Math.PI : 0;
    case 'mag':
      return Math.hypot(re, im);
    case 'db':
      return db20(Math.hypot(re, im));
    default:
      // `value` on a complex AC variable: magnitude is the usable scalar (SPICE
      // would need mag()/vdb() explicitly; we accept the bare form too).
      return complex ? Math.hypot(re, im) : re;
  }
}

function indexBounds(plot: RawPlot, kind: MeasAnalysisKind, range: MeasRange, card: string): Bounds {
  const n = plot.nPoints;
  if (kind === 'op') {
    if (range.from !== undefined || range.to !== undefined || range.td !== undefined) {
      fail(card, `.meas FROM/TO/TD is not supported for .op (no swept axis)`);
    }
    return { start: 0, end: n - 1, axis: null };
  }
  const axis = plotAxis(plot);
  if (!axis) fail(card, `analysis has no axis to evaluate .meas on`);
  let start = 0;
  let end = n - 1;
  if (range.from !== undefined) {
    const tol = axisTolerance(range.from);
    while (start < n && axis[start]! < range.from - tol) start++;
  }
  if (range.td !== undefined) {
    const tol = axisTolerance(range.td);
    while (start < n && axis[start]! < range.td - tol) start++;
  }
  if (range.to !== undefined) {
    const tol = axisTolerance(range.to);
    while (end >= 0 && axis[end]! > range.to + tol) end--;
  }
  return { start, end, axis };
}

function findCrossings(
  plot: RawPlot,
  kind: MeasAnalysisKind,
  resolved: ResolvedExpr,
  target: number,
  range: MeasRange,
  card: string,
): Crossing[] {
  const { start, end, axis } = indexBounds(plot, kind, range, card);
  const out: Crossing[] = [];
  for (let i = Math.max(1, start + 1); i <= end; i++) {
    const v0 = sampleAt(plot, resolved, i - 1);
    const v1 = sampleAt(plot, resolved, i);
    const rising = v1 > v0;
    const crossed = rising ? v0 < target && v1 >= target : v0 > target && v1 <= target;
    if (!crossed) continue;
    // Interpolate the crossing position: linear on a time/sweep axis, geometric
    // on the AC frequency axis (same convention as measure.ts).
    const frac = (target - v0) / (v1 - v0 || Number.EPSILON);
    const lo = axis![i - 1]!;
    const hi = axis![i]!;
    const pos = kind === 'ac' || kind === 'fra'
      ? 10 ** (Math.log10(lo) + frac * Math.log10(hi / lo))
      : lo + frac * (hi - lo);
    out.push({ axis: pos, rising });
  }
  return out;
}

function pickCrossing(crossings: readonly Crossing[], range: MeasRange): number | null {
  const directional = range.rise !== undefined
    ? crossings.filter((c) => c.rising)
    : range.fall !== undefined
      ? crossings.filter((c) => !c.rising)
      : crossings;
  if (directional.length === 0) return null;
  if (range.last) return directional[directional.length - 1]!.axis;
  const nth = range.rise ?? range.fall ?? range.cross ?? 1;
  return directional[nth - 1]?.axis ?? null;
}

/** Interpolate the expression value at an artificial axis position. */
function valueAtAxis(
  plot: RawPlot,
  kind: MeasAnalysisKind,
  resolved: ResolvedExpr,
  pos: number,
  card: string,
): number {
  const axis = plotAxis(plot);
  if (!axis) fail(card, `.meas FIND needs a swept analysis (tran/ac/dc) — .op has no axis`);
  const first = axis[0]!;
  const last = axis[plot.nPoints - 1]!;
  const tol = axisTolerance(first, last, pos);
  if (pos < first - tol || pos > last + tol) {
    fail(card, `.meas axis position ${pos} is outside the analysis range [${first}, ${last}]`);
  }
  // tstop 常常落在浮点网格边缘（500 × 10u = 4.999999999999999e-3）：夹回端点。
  const target = Math.min(Math.max(pos, first), last);
  for (let i = 1; i < plot.nPoints; i++) {
    const lo = axis[i - 1]!;
    const hi = axis[i]!;
    if (target >= lo && target <= hi) {
      const frac = hi === lo ? 0 : kind === 'ac' || kind === 'fra'
        ? (Math.log10(Math.max(target, Number.MIN_VALUE)) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo))
        : (target - lo) / (hi - lo);
      const v0 = sampleAt(plot, resolved, i - 1);
      let v1 = sampleAt(plot, resolved, i);
      if (resolved.transform === 'phase') {
        // Unwrap ±180° before interpolating (same convention as measure.ts).
        if (v1 - v0 > 180) v1 -= 360;
        else if (v1 - v0 < -180) v1 += 360;
      }
      let value = v0 + frac * (v1 - v0);
      if (resolved.transform === 'phase') {
        while (value > 180) value -= 360;
        while (value <= -180) value += 360;
      }
      return value;
    }
  }
  return sampleAt(plot, resolved, plot.nPoints - 1);
}

interface Outcome {
  value: number | null;
  reason?: string;
}

function evalScalar(
  metric: ScalarMetric,
  plot: RawPlot,
  kind: MeasAnalysisKind,
  resolved: ResolvedExpr,
  range: MeasRange,
  card: string,
): Outcome {
  const { start, end, axis } = indexBounds(plot, kind, range, card);
  if (metric === 'INTEG' || metric === 'AVG' || metric === 'RMS') {
    // Time-weighted mean/RMS/INTEG (trapezoid over the analysis axis) with exact
    // linear-interpolated FROM/TO/TD boundary clipping — including windows that
    // lie strictly between two adjacent sample points.
    if (axis && plot.nPoints >= 2) {
      const first = axis[0]!;
      const last = axis[plot.nPoints - 1]!;
      let winFrom = first;
      if (range.from !== undefined) winFrom = Math.max(winFrom, range.from);
      if (range.td !== undefined) winFrom = Math.max(winFrom, range.td);
      let winTo = last;
      if (range.to !== undefined) winTo = Math.min(winTo, range.to);
      if (winTo < winFrom) {
        if (metric === 'INTEG') {
          return { value: null, reason: 'no swept span inside FROM/TO window for INTEG' };
        }
        return { value: null, reason: 'no samples inside FROM/TO window' };
      }
      if (winTo > winFrom) {
        let sum = 0;
        let sumSq = 0;
        let total = 0;
        for (let i = 1; i < plot.nPoints; i++) {
          const x0 = axis[i - 1]!;
          const x1 = axis[i]!;
          if (x1 <= winFrom) continue;
          if (x0 >= winTo) break;
          const a = Math.max(x0, winFrom);
          const b = Math.min(x1, winTo);
          const dt = b - a;
          if (dt <= 0) continue;
          const segDx = x1 - x0;
          const y0 = sampleAt(plot, resolved, i - 1);
          const y1 = sampleAt(plot, resolved, i);
          const va = a === x0 || segDx === 0 ? y0 : y0 + ((a - x0) / segDx) * (y1 - y0);
          const vb = b === x1 || segDx === 0 ? y1 : y0 + ((b - x0) / segDx) * (y1 - y0);
          sum += 0.5 * (va + vb) * dt;
          sumSq += 0.5 * (va * va + vb * vb) * dt;
          total += dt;
        }
        if (total > 0) {
          if (metric === 'INTEG') return { value: sum };
          return { value: metric === 'AVG' ? sum / total : Math.sqrt(sumSq / total) };
        }
      }
    }
    if (metric === 'INTEG') {
      return { value: null, reason: 'no swept span inside FROM/TO window for INTEG' };
    }
    if (end < start) return { value: null, reason: 'no samples inside FROM/TO window' };
    let acc = 0;
    let accSq = 0;
    let count = 0;
    for (let i = start; i <= end; i++) {
      const v = sampleAt(plot, resolved, i);
      acc += v;
      accSq += v * v;
      count++;
    }
    if (count === 0) return { value: null, reason: 'no samples inside FROM/TO window' };
    return { value: metric === 'AVG' ? acc / count : Math.sqrt(accSq / count) };
  }
  if (end < start) return { value: null, reason: 'no samples inside FROM/TO window' };
  let min = Infinity;
  let max = -Infinity;
  for (let i = start; i <= end; i++) {
    const v = sampleAt(plot, resolved, i);
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (metric === 'MAX') return { value: max };
  if (metric === 'MIN') return { value: min };
  if (metric === 'PP') return { value: max - min };
  return { value: sampleAt(plot, resolved, end) };
}

function evalOne(parsed: ParsedNativeMeas, plot: RawPlot, kind: MeasAnalysisKind): Outcome {
  const { card, spec } = parsed;
  const hasAxis = plotAxis(plot) !== null && kind !== 'op';
  if (spec.kind === 'scalar') {
    return evalScalar(spec.metric, plot, kind, resolveExpr(plot, spec.expr, card), spec.range, card);
  }
  if (!hasAxis) fail(card, `.meas ${spec.kind === 'when' ? 'WHEN' : spec.kind === 'findAt' || spec.kind === 'findWhen' ? 'FIND' : 'TRIG/TARG'} needs a swept analysis (tran/ac/dc) — .op has no axis`);
  if (spec.kind === 'when') {
    const crossings = findCrossings(plot, kind, resolveExpr(plot, spec.expr, card), spec.target, spec.range, card);
    const axis = pickCrossing(crossings, spec.range);
    return axis === null
      ? { value: null, reason: `no crossing of ${spec.expr.raw} = ${spec.target}` }
      : { value: axis };
  }
  if (spec.kind === 'findAt') {
    return { value: valueAtAxis(plot, kind, resolveExpr(plot, spec.expr, card), spec.at, card) };
  }
  if (spec.kind === 'derivAt') {
    const axis = plotAxis(plot);
    if (!axis || plot.nPoints < 2) return { value: null, reason: 'insufficient samples for DERIV' };
    const resolved = resolveExpr(plot, spec.expr, card);
    const n = plot.nPoints;
    const first = axis[0]!;
    const last = axis[n - 1]!;
    const tol = axisTolerance(first, last, spec.at);
    if (spec.at < first - tol || spec.at > last + tol) {
      fail(card, `.meas DERIV AT=${spec.at} is outside [${first}, ${last}]`);
    }
    const target = Math.min(Math.max(spec.at, first), last);
    let hitIdx = -1;
    let hiIdx = n - 1;
    for (let i = 0; i < n; i++) {
      if (Math.abs(axis[i]! - target) <= tol) {
        hitIdx = i;
        break;
      }
      if (axis[i]! > target) {
        hiIdx = i;
        break;
      }
    }
    if (hitIdx >= 0) {
      if (hitIdx > 0 && hitIdx < n - 1) {
        const h0 = axis[hitIdx]! - axis[hitIdx - 1]!;
        const h1 = axis[hitIdx + 1]! - axis[hitIdx]!;
        if (h0 > 0 && h1 > 0) {
          const ym = sampleAt(plot, resolved, hitIdx - 1);
          const y0 = sampleAt(plot, resolved, hitIdx);
          const yp = sampleAt(plot, resolved, hitIdx + 1);
          return {
            value:
              (-h1 / (h0 * (h0 + h1))) * ym +
              ((h1 - h0) / (h0 * h1)) * y0 +
              (h0 / (h1 * (h0 + h1))) * yp,
          };
        }
      }
      const i0 = hitIdx === 0 ? 0 : hitIdx - 1;
      const i1 = hitIdx === 0 ? 1 : hitIdx;
      const dx = axis[i1]! - axis[i0]!;
      if (dx === 0) return { value: null, reason: 'zero axis spacing for DERIV' };
      return { value: (sampleAt(plot, resolved, i1) - sampleAt(plot, resolved, i0)) / dx };
    }
    const i0 = Math.max(0, hiIdx - 1);
    const i1 = Math.min(n - 1, i0 + 1);
    const dx = axis[i1]! - axis[i0]!;
    if (dx === 0) return { value: null, reason: 'zero axis spacing for DERIV' };
    return { value: (sampleAt(plot, resolved, i1) - sampleAt(plot, resolved, i0)) / dx };
  }
  if (spec.kind === 'findWhen') {
    const crossings = findCrossings(plot, kind, resolveExpr(plot, spec.whenExpr, card), spec.target, spec.range, card);
    const axis = pickCrossing(crossings, spec.range);
    if (axis === null) return { value: null, reason: `no crossing of ${spec.whenExpr.raw} = ${spec.target}` };
    return { value: valueAtAxis(plot, kind, resolveExpr(plot, spec.expr, card), axis, card) };
  }
  // TRIG/TARG: trigger crossing first, target crossing after it.
  const trigCrossings = findCrossings(plot, kind, resolveExpr(plot, spec.trig.expr, card), spec.trig.target, spec.trig.range, card);
  const trigAt = pickCrossing(trigCrossings, spec.trig.range);
  if (trigAt === null) return { value: null, reason: `TRIG: no crossing of ${spec.trig.expr.raw} = ${spec.trig.target}` };
  const targCrossings = findCrossings(plot, kind, resolveExpr(plot, spec.targ.expr, card), spec.targ.target, spec.targ.range, card)
    .filter((m) => m.axis > trigAt);
  const targAt = pickCrossing(targCrossings, spec.targ.range);
  if (targAt === null) return { value: null, reason: `TARG: no crossing of ${spec.targ.expr.raw} = ${spec.targ.target} after TRIG` };
  return { value: targAt - trigAt };
}

/**
 * Evaluate all `.meas` cards for one analysis result.
 *
 * @throws when a card is unsupported/malformed or references an unknown variable
 *         (fail-closed — the native run fails with an actionable message).
 */
export function evaluateNativeMeasCards(
  cards: readonly string[],
  plot: RawPlot,
  kind: MeasAnalysisKind,
  warnings: string[],
): NativeMeasurement[] {
  const byName = new Map<string, NativeMeasurement>();
  for (const line of cards) {
    const parsed = parseNativeMeasCard(line);
    if (
      parsed.analysisType !== null &&
      parsed.analysisType !== kind &&
      !(kind === 'fra' && parsed.analysisType === 'ac')
    ) continue;
    const outcome = evalOne(parsed, plot, kind);
    if (outcome.value === null || !Number.isFinite(outcome.value)) {
      warnings.push(
        `.meas '${parsed.name}' could not be evaluated on the ${kind} analysis (${outcome.reason ?? 'no result'}) — measure omitted: ${parsed.card}`,
      );
      continue;
    }
    const key = parsed.name.toLowerCase();
    if (byName.has(key)) warnings.push(`duplicate .meas name '${parsed.name}' — the later card wins`);
    byName.set(key, { name: parsed.name, value: outcome.value, analysisType: kind, card: parsed.card });
  }
  return [...byName.values()];
}
