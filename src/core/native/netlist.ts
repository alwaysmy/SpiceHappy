/**
 * Netlist front-end for the native simulation backend.
 *
 * Scope (v1): R / C / L / V / I / E / G / F / H / D / Q / M with explicit
 * numeric values; `.model` parameter blocks for D/Q/M. Anything the engine
 * cannot evaluate is rejected with an actionable error instead of being
 * silently approximated — the external solvers remain the escape hatch.
 */

import { preprocessNativeNetlist } from './preprocess.js';
import type { NativeTranMethod } from './devices.js';

export type NativeElementKind = 'R' | 'C' | 'L' | 'V' | 'I' | 'E' | 'G' | 'F' | 'H' | 'D' | 'Q' | 'M' | 'S' | 'W' | 'B' | 'K' | 'J' | 'Z' | 'T';

export interface NativeFraSegment {
  tStart: number;
  tEnd: number;
  freq: number;
  amp: number;
}

export interface NativeFraAnalyzer {
  /** Instance suffix after `@` (e.g. `1`, `z1`). */
  name: string;
  /** Lower-case positive node (ground is `''`). */
  nPos: string;
  /** Lower-case negative node (ground is `''`). */
  nNeg: string;
  /** `'loop'` = series voltage injection (default), `'zm'` = output-impedance current injection. */
  mode: 'loop' | 'zm';
  /** Name of the lowered V/I source element in `elements` (e.g. `V__FRA_1` or `I__FRA_Z1`). */
  sourceName: string;
  /** Exact index of the lowered V/I source element inside `NativeNetlist.elements`. */
  sourceElementIndex?: number;
  enabled: boolean;
  delay: number;
  fstart?: number;
  fend?: number;
  oct?: number;
  dec?: number;
  lin?: number;
  fcoarse?: number;
  flist?: number[];
  /** Scalar cycle count cap (e.g. `nmax=4`). */
  nmax?: number;
  /** Piecewise `(freqHz, cycles)` table (e.g. `nmax=50k 3 500k 1`). */
  nmaxPairs?: Array<[number, number]>;
  pp0?: number;
  pp1?: number;
  f0?: number;
  f1?: number;
  tavgmin: number;
  tsettle?: number;
  acmag: number;
  acphase: number;
  intnode?: string;
}

export interface NativeFraProbe {
  /** Instance suffix after `&` (e.g. `1`, `vc`, `mod`). */
  name: string;
  /** Numerator differential pair `(numPos, numNeg)`. */
  numPos: string;
  numNeg: string;
  /** Denominator differential pair `(denPos, denNeg)`. */
  denPos: string;
  denNeg: string;
}

export type NativeSourceSpec =
  | {
      kind: 'pulse';
      v1: number;
      v2: number;
      td: number;
      tr: number;
      tf: number;
      pw: number;
      per: number;
    }
  | {
      kind: 'sin';
      vo: number;
      va: number;
      freq: number;
      td: number;
      theta: number;
      phase: number;
    }
  | { kind: 'pwl'; points: Array<[number, number]> }
  | { kind: 'exp'; v1: number; v2: number; td1: number; tau1: number; td2: number; tau2: number }
  | { kind: 'sffm'; vo: number; va: number; fc: number; mdi: number; fs: number }
  | { kind: 'fra_sweep'; segments: NativeFraSegment[] }
  | { kind: 'startup_ramp'; dcValue: number; rampTime: number };

export interface NativeElement {
  kind: NativeElementKind;
  /** Upper-case instance name (V1, R2…). */
  name: string;
  /** Lower-case node names; ground is the empty string. */
  nodes: string[];
  /** Primary value: R/C/L ohms-farads-henries, source DC value, controlled-source gain. */
  value: number;
  /** Unscaled nominal resistance before TC1/TC2/TCE thermal scaling (used by `.dc TEMP`). */
  nominalValue?: number;
  ctrlNodes?: [string, string];
  ctrlSrc?: string;
  params: Record<string, number>;
  model?: string;
  acMag: number;
  acPhase: number;
  /** Time-domain waveform (transient only); DC/AC use value/acMag. */
  source?: NativeSourceSpec;
  /** Behavioral source (B or E/G with VALUE={...} / TABLE {...}). */
  behavioral?: {
    kind: 'v' | 'i';
    mode: 'expr' | 'table';
    expr: string;
    tablePairs?: Array<[number, number]>;
  };
}

export interface NativeModel {
  name: string;
  type: string;
  params: Record<string, number>;
}

/**
 * Initial conditions parsed from `.ic` / `.nodeset` directives.
 *
 * - `.ic v(node)=x` / `.ic i(Lname)=y`：UIC 瞬态初始条件（电容初压由两端节点电压差
 *   决定，电感初流直接给出）。
 * - `.nodeset v(node)=x`：DC 工作点 Newton 的初值猜测（只影响收敛路径/多解选择）。
 *
 * 两者都按首节点→第二节点为正方向（与 MNA 支路电流约定一致）；未知节点/电感名与
 * 非法语法在解析期 fail-closed（不静默忽略）。
 */
export interface NativeInitialConditions {
  /** node（小写） → 初始电压（V） */
  nodeVoltages: Map<string, number>;
  /** 电感实例名（大写，如 L1） → 初始电流（A），正方向 = 首节点→第二节点 */
  inductorCurrents: Map<string, number>;
}

/** Model family the native engine implements (D, NPN/PNP, NMOS/PMOS, VSWITCH/ISWITCH, RES). */
export type NativeModelFamily = 'd' | 'q' | 'm' | 'vdmos' | 's' | 'w' | 'r' | 'j' | 'z';

/** Parameters the native device equations consume (whitelist, lower-case). */
export const NATIVE_SUPPORTED_MODEL_PARAMS: Readonly<Record<NativeModelFamily, readonly string[]>> = {
  d: ['is', 'n', 'bv', 'ibv', 'rs', 'cjo', 'vj', 'm', 'tt', 'fc', 'tnom', 'xti', 'eg', 'kf', 'af'],
  q: ['is', 'bf', 'br', 'vaf', 'var', 'ikf', 'ikr', 'ise', 'ne', 'isc', 'nc', 'nf', 'nr', 'rb', 'rc', 're', 'cje', 'vje', 'mje', 'cjc', 'vjc', 'mjc', 'fc', 'tf', 'tr', 'itf', 'vtf', 'xtf', 'tnom', 'xti', 'eg', 'xtb', 'kf', 'af'],
  m: ['vto', 'kp', 'lambda', 'w', 'l', 'gamma', 'phi', 'is', 'ld', 'tox', 'cgso', 'cgdo', 'cgbo', 'cbd', 'cbs', 'pb', 'vj', 'mj', 'fc', 'rd', 'rs', 'tnom', 'kf', 'af'],
  vdmos: ['nchan', 'pchan', 'vto', 'kp', 'lambda', 'mtriode', 'rd', 'rs', 'rg', 'rb', 'is', 'n', 'bv', 'ibv', 'cjo', 'vj', 'm', 'fc', 'tt', 'cgdmax', 'cgdmin', 'a', 'cgs', 'tnom', 'xti', 'eg', 'kf', 'af'],
  s: ['ron', 'roff', 'von', 'voff', 'vt', 'vh'],
  w: ['ron', 'roff', 'ion', 'ioff', 'it', 'ih'],
  r: ['noiseless', 't_abs', 'tc1', 'tc2', 'tc', 'tce', 'tnom'],
  j: ['vto', 'beta', 'lambda', 'is', 'rd', 'rs', 'cgs', 'cgd', 'pb', 'fc', 'tnom', 'betatce', 'vtotc', 'kf', 'af'],
  z: ['vto', 'beta', 'lambda', 'alpha', 'b', 'is', 'rd', 'rs', 'cgs', 'cgd', 'pb', 'fc', 'tnom', 'betatce', 'vtotc', 'kf', 'af'],
};

/**
 * Annotation-only model parameters: they do not change the DC/AC/transient/noise
 * operating equations (LTspice datasheet tags).
 * Listed in docs/native-engine.md §1.3 and downgrade to a visible warning.
 */
export const NATIVE_ANNOTATION_MODEL_PARAMS: readonly string[] = ['vceo', 'icrating', 'mfg', 'vpk', 'iave', 'type'];

const STRING_ANNOTATION_PARAMS = new Set(['mfg', 'type']);

export type NativeModelParamIssueKind =
  | 'unsupported-param'
  | 'annotation-param'
  | 'unsupported-model-type'
  | 'unsupported-instance-param';

/** One unsupported-parameter finding collected during native netlist parsing. */
export interface NativeModelParamIssue {
  kind: NativeModelParamIssueKind;
  model?: string;
  modelType?: string;
  element?: string;
  params: string[];
  /** Human-readable impact hint used in error messages. */
  impact: string;
}

/** Options accepted by `parseNativeNetlist` (strict by default). */
export interface NativeParseOptions {
  /**
   * OFFLINE DIAGNOSTICS ONLY: downgrade unsupported model/instance parameters to
   * warnings instead of failing closed. Results are explicitly marked as
   * non-deliverable; benchmarks/regression/release paths must not use this.
   */
  allowUnsupportedModelParams?: boolean;
  /** Base directory for resolving `.include` / `.lib` directives. */
  baseDir?: string;
  /** Import BSIM / Level!=1 MOSFET models onto native Level-1 approximations. */
  importCompactModels?: boolean;
  /** Parameter overrides injected by `.step param` runner. */
  paramOverrides?: ReadonlyMap<string, number>;
  /** Deterministic PRNG seed for `mc()`, `flat()`, `gauss()`. */
  rngSeed?: number;
  /** Ignore `.step` directives when driven by `runNativeAnalysis`. */
  ignoreStep?: boolean;
}

export interface NativeNetlist {
  elements: NativeElement[];
  models: Map<string, NativeModel>;
  warnings: string[];
  /** Unsupported model/instance parameter findings (see docs/native-engine.md §1.3). */
  modelParamIssues: NativeModelParamIssue[];
  /** Raw `.meas` cards (evaluated after the analysis by native/meas.ts). */
  meas: string[];
  /** Raw `.four` cards (Fourier post-processing of the last transient period). */
  four: string[];
  /** Circuit temperature from `.temp` / `.options temp` (default 27 °C). */
  temperatureC: number;
  /** Transient integration method from `.options method=trap|modtrap|gear|be`. */
  tranMethod?: NativeTranMethod;
  ic: NativeInitialConditions;
  nodeset: Map<string, number>;
  /** Exact mapping from J/Z instance name to its synthetic parasitic RD/RS resistor names. */
  jfetParasiticResistors?: Map<string, { rd?: string; rs?: string }>;
  /** LTspice-compatible FRA analyzers (`@<name> n+ n- [zm] [params...]`). */
  fraAnalyzers?: NativeFraAnalyzer[];
  /** LTspice-compatible differential FRA probes (`&<name> num+ num- den+ den-`). */
  fraProbes?: NativeFraProbe[];
}

const SCALE: Record<string, number> = {
  t: 1e12,
  g: 1e9,
  meg: 1e6,
  k: 1e3,
  m: 1e-3,
  u: 1e-6,
  n: 1e-9,
  p: 1e-12,
  f: 1e-15,
};

const UNIT_SUFFIXES = new Set(['', 'v', 'a', 'hz', 'ohm', 's', 'h', 'w', 'f']);

/** Parse a SPICE numeric token (1k, 2.2uF, 1e-3, 10MEG). */
export function parseSpiceNumber(token: string): number {
  const t = token.trim();
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)([a-zA-Z]*)$/.exec(t);
  if (!m) throw new Error(`unsupported numeric value '${token}' (native backend only accepts explicit numbers)`);
  const base = Number.parseFloat(m[1]!);
  const suffix = m[2]!.toLowerCase();
  if (!suffix) return base;
  if (suffix.startsWith('meg')) return base * SCALE['meg']!;
  const lead = suffix[0]!;
  if (SCALE[lead] !== undefined) return base * SCALE[lead]!;
  if (UNIT_SUFFIXES.has(suffix)) return base;
  throw new Error(`unknown unit suffix in '${token}'`);
}

const GROUND = new Set(['0', 'gnd', 'ground']);

function node(name: string): string {
  const n = name.toLowerCase();
  return GROUND.has(n) ? '' : n;
}

function parseParams(tokens: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  const normalized = tokens
    .join(' ')
    .replace(/\s*=\s*/g, '=')
    .split(/\s+/)
    .filter(Boolean);
  for (const tok of normalized) {
    if (!tok || tok === '(' || tok === ')') continue;
    const eq = tok.indexOf('=');
    if (eq < 0) {
      if (tok.toLowerCase() === 'noiseless') out['noiseless'] = 1;
      continue;
    }
    const key = tok.slice(0, eq).trim().toLowerCase();
    const value = tok.slice(eq + 1).trim().replace(/[()]/g, '');
    if (!key || !value) continue;
    if (STRING_ANNOTATION_PARAMS.has(key)) {
      out[key] = 0;
      continue;
    }
    out[key] = parseSpiceNumber(value);
  }
  return out;
}

function isParamToken(tok: string): boolean {
  return tok.includes('=');
}

function tokenize(line: string): string[] {
  return line.replace(/,/g, ' ').split(/\s+/).filter(Boolean);
}

function parseWaveform(kind: string, args: string, line: string): NativeSourceSpec {
  const nums = tokenize(args).map((t) => parseSpiceNumber(t));
  if (kind === 'pulse') {
    if (nums.length < 2) throw new Error(`PULSE needs at least v1 and v2: ${line}`);
    const [v1, v2, td = 0, tr = 0, tf = 0, pw = Number.POSITIVE_INFINITY, per = Number.POSITIVE_INFINITY] = nums;
    return { kind: 'pulse', v1: v1!, v2: v2!, td, tr, tf, pw, per };
  }
  if (kind === 'sin') {
    if (nums.length < 1) throw new Error(`SIN needs at least the offset: ${line}`);
    const [vo, va = 0, freq = 0, td = 0, theta = 0, phase = 0] = nums;
    return { kind: 'sin', vo: vo!, va, freq, td, theta, phase };
  }
  if (kind === 'pwl') {
    if (nums.length < 2 || nums.length % 2 !== 0) throw new Error(`PWL needs t/v pairs: ${line}`);
    const points: Array<[number, number]> = [];
    for (let i = 0; i < nums.length; i += 2) points.push([nums[i]!, nums[i + 1]!]);
    return { kind: 'pwl', points };
  }
  if (kind === 'exp') {
    if (nums.length < 2) throw new Error(`EXP needs at least v1 and v2: ${line}`);
    const [v1, v2, td1 = 0, tau1 = 1e-9, td2 = Number.POSITIVE_INFINITY, tau2 = tau1] = nums;
    return { kind: 'exp', v1: v1!, v2: v2!, td1, tau1: Math.max(tau1, 1e-18), td2, tau2: Math.max(tau2, 1e-18) };
  }
  if (kind === 'sffm') {
    if (nums.length < 2) throw new Error(`SFFM needs at least vo and va: ${line}`);
    const [vo, va, fc = 0, mdi = 0, fs = 0] = nums;
    return { kind: 'sffm', vo: vo!, va: va!, fc, mdi, fs };
  }
  throw new Error(`unsupported waveform ${kind}: ${line}`);
}

function defaultSourceValue(source: NativeSourceSpec | undefined): number {
  if (!source) return 0;
  if (source.kind === 'pulse' || source.kind === 'exp') return source.v1;
  if (source.kind === 'sin' || source.kind === 'sffm') return source.vo;
  if (source.kind === 'fra_sweep' || source.kind === 'startup_ramp') return 0;
  return source.points[0]?.[1] ?? 0;
}

/** Tokenize a FRA card preserving quoted values (e.g. `intnode="ITH1"`) and normalizing `k = v` to `k=v`. */
function tokenizeFraLine(line: string): string[] {
  const normalized = line.replace(/\s*=\s*/g, '=');
  const out: string[] = [];
  let i = 0;
  const len = normalized.length;
  while (i < len) {
    while (i < len && /\s/.test(normalized[i]!)) i++;
    if (i >= len) break;
    let tok = '';
    let inQuote = false;
    while (i < len) {
      const ch = normalized[i]!;
      if (ch === '"') {
        inQuote = !inQuote;
        i++;
        continue;
      }
      if (!inQuote && /\s/.test(ch)) break;
      tok += ch;
      i++;
    }
    if (tok) out.push(tok);
  }
  return out;
}

function parseFraAnalyzerLine(line: string): NativeFraAnalyzer {
  const toks = tokenizeFraLine(line);
  if (toks.length < 3) {
    throw new Error(`malformed @ FRA analyzer card (expected @<name> n+ n- [zm] [params...]): ${line}`);
  }
  const rawName = toks[0]!.slice(1);
  if (!rawName) throw new Error(`malformed @ FRA analyzer name: ${line}`);
  const nPos = node(toks[1]!);
  const nNeg = node(toks[2]!);
  let mode: 'loop' | 'zm' = 'loop';
  let enabled = true;
  let delay = 0;
  let fstart: number | undefined;
  let fend: number | undefined;
  let oct: number | undefined;
  let dec: number | undefined;
  let lin: number | undefined;
  let fcoarse: number | undefined;
  let flist: number[] | undefined;
  let nmax: number | undefined;
  let nmaxPairs: Array<[number, number]> | undefined;
  let pp0: number | undefined;
  let pp1: number | undefined;
  let f0: number | undefined;
  let f1: number | undefined;
  let tavgmin = 0;
  let tsettle: number | undefined;
  let acmag = 0;
  let acphase = 0;
  let intnode: string | undefined;

  let idx = 3;
  while (idx < toks.length) {
    const tok = toks[idx]!;
    const eq = tok.indexOf('=');
    if (eq < 0) {
      if (tok.toLowerCase() === 'zm') {
        mode = 'zm';
        idx++;
        continue;
      }
      throw new Error(`unexpected token '${tok}' on @ FRA card: ${line}`);
    }
    const key = tok.slice(0, eq).toLowerCase();
    const vals: string[] = [];
    const firstVal = tok.slice(eq + 1);
    if (firstVal !== '') vals.push(firstVal);
    idx++;
    // Multi-value FRA parameters (`nmax=50k 3 500k 1`, `flist=100 1k 10k`, `flist=(100, 1k)`)
    if (key === 'nmax' || key === 'flist') {
      while (idx < toks.length) {
        const nextTok = toks[idx]!;
        if (nextTok.includes('=') || nextTok.toLowerCase() === 'zm') break;
        vals.push(nextTok);
        idx++;
      }
    }
    if (vals.length === 0) throw new Error(`missing value for '${key}' on @ FRA card: ${line}`);
    const splitListVals = (rawVals: readonly string[]): string[] =>
      rawVals
        .flatMap((v) => v.replace(/[()]/g, ' ').split(/[,\s]+/))
        .filter(Boolean);
    switch (key) {
      case 'delay': {
        delay = parseSpiceNumber(vals[0]!);
        if (!Number.isFinite(delay) || delay < 0) {
          throw new Error(`@ FRA delay must be non-negative (got ${delay}): ${line}`);
        }
        break;
      }
      case 'fstart': {
        fstart = parseSpiceNumber(vals[0]!);
        if (!Number.isFinite(fstart) || !(fstart > 0)) {
          throw new Error(`@ FRA fstart must be positive (got ${fstart}): ${line}`);
        }
        break;
      }
      case 'fend':
      case 'fstop': {
        fend = parseSpiceNumber(vals[0]!);
        if (!Number.isFinite(fend) || !(fend > 0)) {
          throw new Error(`@ FRA fend must be positive (got ${fend}): ${line}`);
        }
        break;
      }
      case 'oct': {
        oct = parseSpiceNumber(vals[0]!);
        if (!Number.isFinite(oct) || !(oct > 0)) {
          throw new Error(`@ FRA oct must be positive (got ${oct}): ${line}`);
        }
        break;
      }
      case 'dec': {
        dec = parseSpiceNumber(vals[0]!);
        if (!Number.isFinite(dec) || !(dec > 0)) {
          throw new Error(`@ FRA dec must be positive (got ${dec}): ${line}`);
        }
        break;
      }
      case 'lin': {
        lin = parseSpiceNumber(vals[0]!);
        if (!Number.isFinite(lin) || !Number.isInteger(lin) || lin < 1) {
          throw new Error(`@ FRA lin must be a positive integer (got ${lin}): ${line}`);
        }
        break;
      }
      case 'fcoarse': {
        fcoarse = parseSpiceNumber(vals[0]!);
        if (!Number.isFinite(fcoarse) || !(fcoarse > 0)) {
          throw new Error(`@ FRA fcoarse must be positive (got ${fcoarse}): ${line}`);
        }
        break;
      }
      case 'flist': {
        const items = splitListVals(vals);
        if (items.length === 0) {
          throw new Error(`@ FRA flist must contain at least one frequency: ${line}`);
        }
        flist = items.map((v) => {
          const num = parseSpiceNumber(v);
          if (!Number.isFinite(num) || !(num > 0)) {
            throw new Error(`@ FRA flist frequency must be positive (got ${v}): ${line}`);
          }
          return num;
        });
        break;
      }
      case 'nmax': {
        const items = splitListVals(vals);
        if (items.length === 0) {
          throw new Error(`@ FRA nmax requires at least one numeric value: ${line}`);
        }
        if (items.length === 1) {
          nmax = parseSpiceNumber(items[0]!);
          if (!Number.isFinite(nmax) || !(nmax > 0)) {
            throw new Error(`@ FRA nmax must be positive (got ${nmax}): ${line}`);
          }
          nmaxPairs = undefined;
        } else {
          const nums = items.map((v) => parseSpiceNumber(v));
          if (nums.length % 2 !== 0) {
            throw new Error(`@ FRA nmax piecewise list must have (freq, count) pairs: ${line}`);
          }
          nmaxPairs = [];
          for (let k = 0; k < nums.length; k += 2) {
            const fq = nums[k]!;
            const cnt = nums[k + 1]!;
            if (!Number.isFinite(fq) || !(fq > 0) || !Number.isFinite(cnt) || !(cnt > 0)) {
              throw new Error(`@ FRA nmax pair (${fq}, ${cnt}) must have positive frequency and count: ${line}`);
            }
            nmaxPairs.push([fq, cnt]);
          }
          nmaxPairs.sort((a, b) => a[0] - b[0]);
          nmax = undefined;
        }
        break;
      }
      case 'pp0':
      case 'pp': {
        pp0 = parseSpiceNumber(vals[0]!);
        if (!Number.isFinite(pp0) || !(pp0 > 0)) {
          throw new Error(`@ FRA ${key} must be positive (got ${pp0}): ${line}`);
        }
        break;
      }
      case 'amp': {
        const a = parseSpiceNumber(vals[0]!);
        if (!Number.isFinite(a) || !(a > 0)) {
          throw new Error(`@ FRA amp must be positive (got ${a}): ${line}`);
        }
        pp0 = 2 * a;
        break;
      }
      case 'pp1': {
        pp1 = parseSpiceNumber(vals[0]!);
        if (!Number.isFinite(pp1) || !(pp1 > 0)) {
          throw new Error(`@ FRA pp1 must be positive (got ${pp1}): ${line}`);
        }
        break;
      }
      case 'f0': {
        f0 = parseSpiceNumber(vals[0]!);
        if (!Number.isFinite(f0) || !(f0 > 0)) {
          throw new Error(`@ FRA f0 must be positive (got ${f0}): ${line}`);
        }
        break;
      }
      case 'f1': {
        f1 = parseSpiceNumber(vals[0]!);
        if (!Number.isFinite(f1) || !(f1 > 0)) {
          throw new Error(`@ FRA f1 must be positive (got ${f1}): ${line}`);
        }
        break;
      }
      case 'tavgmin': {
        tavgmin = parseSpiceNumber(vals[0]!);
        if (!Number.isFinite(tavgmin) || tavgmin < 0) {
          throw new Error(`@ FRA tavgmin must be non-negative (got ${tavgmin}): ${line}`);
        }
        break;
      }
      case 'tsettle': {
        tsettle = parseSpiceNumber(vals[0]!);
        if (!Number.isFinite(tsettle) || tsettle < 0) {
          throw new Error(`@ FRA tsettle must be non-negative (got ${tsettle}): ${line}`);
        }
        break;
      }
      case 'acmag': {
        acmag = parseSpiceNumber(vals[0]!);
        if (!Number.isFinite(acmag)) {
          throw new Error(`@ FRA acmag must be finite (got ${acmag}): ${line}`);
        }
        break;
      }
      case 'acphase': {
        acphase = parseSpiceNumber(vals[0]!);
        if (!Number.isFinite(acphase)) {
          throw new Error(`@ FRA acphase must be finite (got ${acphase}): ${line}`);
        }
        break;
      }
      case 'enabled': {
        const en = parseSpiceNumber(vals[0]!);
        if (en !== 0 && en !== 1) {
          throw new Error(`@ FRA enabled must be 0 or 1 (got ${vals[0]}): ${line}`);
        }
        enabled = en === 1;
        break;
      }
      case 'intnode':
        intnode = vals[0]!;
        break;
      case 'ref':
      case 'refnode':
      case 'rpar':
      case 'step':
      case 'phase':
      case 'gain':
        // Accepted optional LTspice FRA annotation / auxiliary attributes
        break;
      default:
        throw new Error(`unsupported parameter '${key}' on @ FRA card: ${line}`);
    }
  }

  const sourceName = `${mode === 'zm' ? 'I' : 'V'}__FRA_${rawName.toUpperCase()}`;
  return {
    name: rawName,
    nPos,
    nNeg,
    mode,
    sourceName,
    enabled,
    delay,
    ...(fstart !== undefined ? { fstart } : {}),
    ...(fend !== undefined ? { fend } : {}),
    ...(oct !== undefined ? { oct } : {}),
    ...(dec !== undefined ? { dec } : {}),
    ...(lin !== undefined ? { lin } : {}),
    ...(fcoarse !== undefined ? { fcoarse } : {}),
    ...(flist !== undefined ? { flist } : {}),
    ...(nmax !== undefined ? { nmax } : {}),
    ...(nmaxPairs !== undefined ? { nmaxPairs } : {}),
    ...(pp0 !== undefined ? { pp0 } : {}),
    ...(pp1 !== undefined ? { pp1 } : {}),
    ...(f0 !== undefined ? { f0 } : {}),
    ...(f1 !== undefined ? { f1 } : {}),
    tavgmin,
    ...(tsettle !== undefined ? { tsettle } : {}),
    acmag,
    acphase,
    ...(intnode !== undefined ? { intnode } : {}),
  };
}

function parseFraProbeLine(line: string): NativeFraProbe {
  const toks = tokenizeFraLine(line);
  if (toks.length < 5) {
    throw new Error(`malformed & FRA probe card (expected &<name> num+ num- den+ den-): ${line}`);
  }
  const rawName = toks[0]!.slice(1);
  if (!rawName) throw new Error(`malformed & FRA probe name: ${line}`);
  return {
    name: rawName,
    numPos: node(toks[1]!),
    numNeg: node(toks[2]!),
    denPos: node(toks[3]!),
    denNeg: node(toks[4]!),
  };
}

const UNSUPPORTED: Record<string, string> = {
  X: 'unresolved subcircuits (.subckt / X devices)',
};

interface ParsedIcEntry {
  kind: 'v' | 'i';
  target: string;
  value: number;
}

/**
 * 解析 `.ic` / `.nodeset` 的 body（允许多项、任意大小写/空格；
 * 多项之间用空白或逗号分隔，`+` 续行在扫描前已拼接）。
 */
function parseInitialConditionEntries(line: string, directive: 'ic' | 'nodeset'): ParsedIcEntry[] {
  const body = line.replace(/^\.(?:ic|nodeset)\b/i, '');
  const entries: ParsedIcEntry[] = [];
  const re = /([vi])\s*\(\s*([^()]*?)\s*\)\s*=\s*([^\s,]+)/gi;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const gap = body.slice(last, m.index);
    if (gap.trim().length > 0 && !/^[,\s]+$/.test(gap)) {
      throw new Error(`malformed .${directive} directive (unparsed '${gap.trim()}'): ${line}`);
    }
    const kind = m[1]!.toLowerCase() as 'v' | 'i';
    const targetRaw = m[2]!.trim();
    if (!targetRaw) throw new Error(`malformed .${directive} directive (empty target): ${line}`);
    if (targetRaw.includes(',')) {
      throw new Error(
        `native backend does not support differential ${kind}(${targetRaw}) in .${directive}; set both node voltages explicitly (v(a)=x v(b)=y)`,
      );
    }
    if (directive === 'nodeset' && kind === 'i') {
      throw new Error(`native .nodeset only supports v(node)=value, got i(${targetRaw}): ${line}`);
    }
    entries.push({ kind, target: targetRaw, value: parseSpiceNumber(m[3]!) });
    last = re.lastIndex;
  }
  const tail = body.slice(last).trim();
  if (tail.length > 0) throw new Error(`malformed .${directive} directive (unparsed '${tail}'): ${line}`);
  if (entries.length === 0) {
    throw new Error(`malformed .${directive} directive (expected v(node)=value${directive === 'ic' ? ' or i(Lname)=value' : ''}): ${line}`);
  }
  return entries;
}

/** Map a `.model` type token to the native family it would use, or null if unsupported. */
export function modelFamilyOfType(type: string): NativeModelFamily | null {
  const t = type.trim().toLowerCase();
  if (t === 'd') return 'd';
  if (t === 'npn' || t === 'pnp' || t === 'q') return 'q';
  if (t === 'nmos' || t === 'pmos' || t === 'm') return 'm';
  if (t === 'vdmos') return 'vdmos';
  if (t === 'vswitch' || t === 'sw') return 's';
  if (t === 'iswitch' || t === 'csw') return 'w';
  if (t === 'res' || t === 'r') return 'r';
  if (t === 'njf' || t === 'pjf' || t === 'jfet') return 'j';
  if (t === 'nmf' || t === 'pmf' || t === 'mesfet') return 'z';
  return null;
}

function elementFamily(kind: string): NativeModelFamily | null {
  if (kind === 'D') return 'd';
  if (kind === 'Q') return 'q';
  if (kind === 'M') return 'm';
  if (kind === 'R') return 'r';
  if (kind === 'S') return 's';
  if (kind === 'W') return 'w';
  if (kind === 'J') return 'j';
  if (kind === 'Z') return 'z';
  return null;
}

function parseTablePairs(raw: string, line: string): Array<[number, number]> {
  const pairs: Array<[number, number]> = [];
  const re = /\(\s*([^,\s()]+)\s*[,\s]\s*([^,\s()]+)\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    pairs.push([parseSpiceNumber(m[1]!), parseSpiceNumber(m[2]!)]);
  }
  if (pairs.length < 2) {
    throw new Error(`malformed TABLE source (expected at least 2 (x,y) pairs): ${line}`);
  }
  return pairs;
}

const DYNAMIC_PARAMS = new Set(['cjo', 'cj', 'cjp', 'cjsw', 'tt', 'tr', 'ct', 'fc', 'pe', 'xc', 'mj', 'mjsw', 'tf']);
const DC_PARAMS = new Set([
  'rs',
  'rd',
  'rsh',
  'rb',
  'rc',
  're',
  'vaf',
  'var',
  'gamma',
  'phi',
  'ikf',
  'ikr',
  'ise',
  'ne',
  'nk',
  'isc',
  'nc',
  'irb',
  'rbm',
  'w',
  'l',
  'ad',
  'as',
  'pd',
  'ps',
]);
const INSTANCE_PARAMS = new Set(['temp', 'dtemp', 'm', 'area', 'off']);

function impactOfParam(param: string): string {
  if (INSTANCE_PARAMS.has(param)) return 'instance temperature / area / multiplier';
  if (DYNAMIC_PARAMS.has(param)) return 'device charge/capacitance or transit time (affects AC/transient dynamics)';
  if (DC_PARAMS.has(param)) return 'DC/conductance/gain parameter (affects operating point and gain)';
  return 'not modelled by the native engine';
}

function describeIssue(issue: NativeModelParamIssue): string {
  const where =
    issue.kind === 'unsupported-instance-param'
      ? `element ${issue.element ?? '?'}`
      : `model ${issue.model ?? '?'}${issue.modelType ? ` (${issue.modelType})` : ''}`;
  if (issue.kind === 'unsupported-model-type') return `${where}: ${issue.impact}`;
  return `${where}: ${issue.params.join(', ')} — ${issue.impact}`;
}

/**
 * Build the actionable fail-closed message for unsupported model/instance
 * parameters (model name, parameter names, impact, analysis type, next step).
 */
export function formatUnsupportedModelParamsError(issues: readonly NativeModelParamIssue[], analysisKind?: string): string {
  const lines = [
    `native backend cannot run${analysisKind ? ` .${analysisKind}` : ''} with unsupported model/instance parameters (fail-closed by default):`,
    ...issues.map((issue) => `  - ${describeIssue(issue)}`),
    'Native models support D(Is,N,BV,IBV,Rs,Cjo,Vj,M,Tt,Fc,Tnom,Xti,Eg), Q[NPN/PNP](Is,Bf,Br,Vaf,Var,Ikf,Ikr,Ise,Ne,Isc,Nc,Nf,Nr,Rb,Rc,Re,Cje,Vje,Mje,Cjc,Vjc,Mjc,Fc,Tf,Tr,Itf,Vtf,Xtf,Tnom,Xti,Eg,Xtb), M[NMOS/PMOS](Vto,Kp,Lambda,W,L,Ld,Gamma,Phi,Tox,Cgso,Cgdo,Cgbo,Cbd,Cbs,Pb,Mj,Fc,Is,Rd,Rs,Tnom), J/Z[NJF/PJF/NMF/PMF](Vto,Beta,Lambda,Alpha,B,Is,Rd,Rs,Pb,Cgs,Cgd,Fc,Tnom,Betatce,Vtotc); everything else is unmodelled.',
    'Use LTspice/ngspice for this circuit. OFFLINE DIAGNOSTICS ONLY: set allowUnsupportedModelParams=true (CLI `--allow-unsupported-model-params`) to downgrade this to a warning — such results are NOT deliverable and must not be used for benchmarks or releases.',
  ];
  return lines.join('\n');
}

/** Warnings that must accompany any run performed with the offline override. */
export function nonDeliverableModelParamWarnings(issues: readonly NativeModelParamIssue[]): string[] {
  const details = issues.map((issue) => describeIssue(issue)).join('; ');
  return [
    `NON-DELIVERABLE: allowUnsupportedModelParams=true downgrades unsupported model parameters (${details}); these results must not be used for delivery.`,
    'NON-DELIVERABLE: the offline model-parameter override is for diagnostics only; benchmarks, regression and release paths must run with fail-closed defaults.',
  ];
}

/** Parse netlist text into the native engine's element list. Throws on unsupported input. */
export function parseNativeNetlist(text: string, options: NativeParseOptions = {}): NativeNetlist {
  const warnings: string[] = [];
  const modelParamIssues: NativeModelParamIssue[] = [];
  const models = new Map<string, NativeModel>();
  const elements: NativeElement[] = [];
  const fraAnalyzers: NativeFraAnalyzer[] = [];
  const fraProbes: NativeFraProbe[] = [];
  const seenFraAnalyzerNames = new Set<string>();
  const seenFraProbeNames = new Set<string>();
  const meas: string[] = [];
  const four: string[] = [];
  let temperatureC = 27;
  let tranMethod: NativeTranMethod | undefined;
  const ic: NativeInitialConditions = { nodeVoltages: new Map(), inductorCurrents: new Map() };
  const nodeset = new Map<string, number>();

  const preprocessed = preprocessNativeNetlist(text, {
    ...(options.baseDir !== undefined ? { baseDir: options.baseDir } : {}),
    ...(options.importCompactModels !== undefined ? { importCompactModels: options.importCompactModels } : {}),
    ...(options.paramOverrides !== undefined ? { paramOverrides: options.paramOverrides } : {}),
    ...(options.rngSeed !== undefined ? { rngSeed: options.rngSeed } : {}),
  });
  // Join continuation lines before scanning.
  const joined: string[] = [];
  for (const raw of preprocessed.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (/^\s*\+/.test(raw) && joined.length > 0) {
      joined[joined.length - 1] += ` ${raw.replace(/^\s*\+/, '').trim()}`;
    } else {
      joined.push(raw);
    }
  }

  for (let lineIdx = 0; lineIdx < joined.length; lineIdx++) {
    const raw = joined[lineIdx]!;
    const line = raw.replace(/(?:;|\s\$).*$/, '').trim();
    if (!line || line.startsWith('*')) continue;
    if (/^\s*\.end\b/i.test(line)) break;

    if (/^\s*\.subckt\b/i.test(line) || /^\s*\.ends\b/i.test(line)) {
      throw new Error('native backend does not support .subckt yet — flatten the hierarchy or use an external solver');
    }
    if (/^\s*\.include\b/i.test(line) || /^\s*\.lib\b/i.test(line)) {
      throw new Error(`native backend does not load ${line.split(/\s+/)[0]} files yet — flatten the netlist or use an external solver`);
    }
    if (/^\s*\.model\b/i.test(line)) {
      const m = /^\.model\s+(\S+)\s+([^\s(]+)\s*(?:\((.*)\)|(.*))?\s*$/i.exec(line);
      if (!m) throw new Error(`malformed .model line: ${line}`);
      const name = m[1]!.toLowerCase();
      const type = m[2]!.toLowerCase();
      const modelTokens = tokenize(m[3] ?? m[4] ?? '');
      const params = parseParams(modelTokens);
      if (type === 'vdmos') {
        for (const tok of modelTokens) {
          const lt = tok.toLowerCase();
          if (lt === 'pchan') params['pchan'] = 1;
          else if (lt === 'nchan') params['nchan'] = 1;
        }
      }
      models.set(name, { name, type, params });
      const allowed = modelFamilyOfType(type);
      if (allowed === null) {
        modelParamIssues.push({
          kind: 'unsupported-model-type',
          model: name,
          modelType: type,
          params: Object.keys(params),
          impact: `model type '${type}' is not implemented by the native engine`,
        });
        continue;
      }
      const supported = new Set(NATIVE_SUPPORTED_MODEL_PARAMS[allowed]);
      const unsupported: string[] = [];
      const annotations: string[] = [];
      for (const key of Object.keys(params)) {
        if (supported.has(key)) continue;
        // Native MOSFET equations implement Shichman-Hodges Level 1; accept explicit Level=1
        // while keeping Level!=1 (Level 2/3/BSIM) strictly fail-closed.
        if (allowed === 'm' && key === 'level' && params[key] === 1) continue;
        if (NATIVE_ANNOTATION_MODEL_PARAMS.includes(key)) annotations.push(key);
        else unsupported.push(key);
      }
      if (unsupported.length > 0) {
        modelParamIssues.push({
          kind: 'unsupported-param',
          model: name,
          modelType: type,
          params: unsupported.sort(),
          impact: unsupported.map(impactOfParam).filter((v, i, a) => a.indexOf(v) === i).join('; '),
        });
      }
      if (annotations.length > 0) {
        modelParamIssues.push({
          kind: 'annotation-param',
          model: name,
          modelType: type,
          params: annotations.sort(),
          impact: 'annotation-only parameter while temperature dependence is not modelled (listed in docs/native-engine.md §1.3)',
        });
      }
      continue;
    }
    if (line.startsWith('.')) {
      if (/^\.temp\b/i.test(line)) {
        const values = tokenize(line.replace(/^\.temp\b/i, ''));
        if (values.length !== 1) {
          throw new Error(`native backend supports only a single .temp value (got ${values.length}) — use an external solver for temperature sweeps`);
        }
        temperatureC = parseSpiceNumber(values[0]!);
        if (!Number.isFinite(temperatureC)) throw new Error(`invalid .temp value: ${line}`);
        continue;
      }
      if (/^\.(options|option)\b/i.test(line)) {
        const opts = tokenize(line.replace(/^\.(options|option)\b/i, '').replace(/\s*=\s*/g, '='));
        let ignored = false;
        for (const opt of opts) {
          const kv = /^([^=]+)=(.*)$/.exec(opt);
          if (kv && kv[1]!.toLowerCase() === 'temp') {
            if (kv[2] === '') throw new Error(`invalid .options temp value: ${line}`);
            temperatureC = parseSpiceNumber(kv[2]!);
            if (!Number.isFinite(temperatureC)) throw new Error(`invalid .options temp value: ${line}`);
          } else if ((kv && kv[1]!.toLowerCase() === 'method') || opt.toLowerCase() === 'method') {
            const rawMethod = (kv ? kv[2]! : '').toLowerCase();
            if (rawMethod === 'trap' || rawMethod === 'trapezoidal') tranMethod = 'trap';
            else if (rawMethod === 'modtrap' || rawMethod === 'modifiedtrap' || rawMethod === 'modified-trap' || rawMethod === 'm3avg') tranMethod = 'modtrap';
            else if (rawMethod === 'gear' || rawMethod === 'gear2' || rawMethod === 'bdf2') tranMethod = 'gear';
            else if (rawMethod === 'be' || rawMethod === 'euler' || rawMethod === 'backward-euler') tranMethod = 'be';
            else throw new Error(`invalid .options method value '${kv ? kv[2] : ''}': expected trap, modtrap, gear, or be`);
          } else {
            ignored = true;
          }
        }
        if (ignored) warnings.push(`directive ignored by native backend: ${line}`);
        continue;
      }
      if (/^\.title\b/i.test(line)) continue;
      if (/^\.meas(?:ure)?\b/i.test(line)) {
        // Kept for post-analysis evaluation (native/meas.ts); unsupported
        // constructs fail closed there instead of being silently dropped.
        meas.push(line);
        continue;
      }
      if (/^\.four\b/i.test(line)) {
        // Fourier post-processing of the last transient period (native/analyze.ts).
        four.push(line);
        continue;
      }
      if (/^\.(param)\b/i.test(line)) {
        warnings.push(`directive ignored by native backend: ${line}`);
        continue;
      }
      if (/^\.ic\b/i.test(line)) {
        for (const entry of parseInitialConditionEntries(line, 'ic')) {
          if (entry.kind === 'v') {
            const n = node(entry.target);
            if (n === '') throw new Error(`.ic cannot set the ground node voltage: ${line}`);
            ic.nodeVoltages.set(n, entry.value);
          } else {
            const name = entry.target.toUpperCase();
            ic.inductorCurrents.set(name, entry.value);
          }
        }
        continue;
      }
      if (/^\.nodeset\b/i.test(line)) {
        for (const entry of parseInitialConditionEntries(line, 'nodeset')) {
          const n = node(entry.target);
          if (n === '') throw new Error(`.nodeset cannot set the ground node voltage: ${line}`);
          nodeset.set(n, entry.value);
        }
        continue;
      }
      // Analysis cards are handled by the caller; anything else is unsupported.
      if (/^\.(ac|tran|dc|op|noise|tf|pz|fra)\b/i.test(line)) continue;
      if (options.ignoreStep && /^\.step\b/i.test(line)) continue;
      throw new Error(`unsupported directive for native backend: ${line}`);
    }

    if (line.startsWith('@')) {
      const fra = parseFraAnalyzerLine(line);
      const fraKey = fra.name.toLowerCase();
      if (seenFraAnalyzerNames.has(fraKey)) {
        throw new Error(`duplicate @ FRA analyzer name '@${fra.name}' (case-insensitive): ${line}`);
      }
      seenFraAnalyzerNames.add(fraKey);
      fra.sourceElementIndex = elements.length;
      fraAnalyzers.push(fra);
      // Lower `@<name>` into a native 0V V-source (loop mode) or 0A I-source (`zm` mode)
      // with `acMag`/`acPhase` preserved so `.op`/`.dc`/`.tran`/`.ac` work directly on LTspice FRA netlists.
      elements.push({
        kind: fra.mode === 'zm' ? 'I' : 'V',
        name: fra.sourceName,
        nodes: fra.mode === 'zm' ? [fra.nNeg, fra.nPos] : [fra.nPos, fra.nNeg],
        value: 0,
        params: {},
        acMag: fra.acmag,
        acPhase: fra.acphase,
      });
      continue;
    }
    if (line.startsWith('&')) {
      const probe = parseFraProbeLine(line);
      const probeKey = probe.name.toLowerCase();
      if (seenFraProbeNames.has(probeKey)) {
        throw new Error(`duplicate & FRA probe name '&${probe.name}' (case-insensitive): ${line}`);
      }
      seenFraProbeNames.add(probeKey);
      fraProbes.push(probe);
      continue;
    }

    if (/format\)/i.test(line) && !line.includes('=')) {
      warnings.push(`ignored export title line: ${line.slice(0, 80)}`);
      continue;
    }

    const p = tokenize(line);
    const name = p[0]!;
    const kind = name[0]!.toUpperCase();
    const isBehavioralLine =
      kind === 'B' ||
      ((kind === 'E' || kind === 'G') && /\b(?:value|table)\b/i.test(line));
    if (!isBehavioralLine && (line.includes('{') || line.includes('}'))) {
      throw new Error(`parameter expressions are not supported by native backend: ${line}`);
    }
    if (UNSUPPORTED[kind]) {
      throw new Error(`native backend does not support ${UNSUPPORTED[kind]} (element ${name})`);
    }
    if (!'RVICLDQMEGFHSWBKJZT'.includes(kind)) {
      // Only line 0 in a SPICE netlist is a title card; unrecognized lines in the body must fail closed.
      if (lineIdx === 0) {
        warnings.push(`ignored title line: ${line.slice(0, 80)}`);
        continue;
      }
      throw new Error(`unrecognized element card for native backend: ${line}`);
    }

    const el = (): NativeElement => ({
      kind: kind as NativeElementKind,
      name: name.toUpperCase(),
      nodes: [],
      value: 0,
      params: {},
      acMag: 0,
      acPhase: 0,
    });

    switch (kind) {
      case 'R':
      case 'C':
      case 'L': {
        if (p.length < 4) throw new Error(`malformed ${kind} element: ${line}`);
        const e = el();
        e.nodes = [node(p[1]!), node(p[2]!)];
        let valTok = p[3]!;
        let restStart = 4;
        if (kind === 'R' && p.length >= 5) {
          const tok3Lower = p[3]!.toLowerCase();
          const tok4Lower = p[4]!.toLowerCase();
          if (models.has(tok3Lower) || (!/^[+-]?(?:\d|\.\d)|^r=/i.test(p[3]!))) {
            e.model = tok3Lower;
            valTok = p[4]!;
            restStart = 5;
          } else if (models.has(tok4Lower)) {
            e.model = tok4Lower;
            restStart = 5;
          }
        }
        const assignMatch = new RegExp(`^${kind}=(.+)$`, 'i').exec(valTok);
        e.value = parseSpiceNumber(assignMatch ? assignMatch[1]! : valTok);
        if (kind === 'R' && p.length > restStart) {
          e.params = parseParams(p.slice(restStart));
        } else if ((kind === 'C' || kind === 'L') && p.length > restStart) {
          const normalized = p
            .slice(restStart)
            .join(' ')
            .replace(/\s*=\s*/g, '=')
            .split(/\s+/)
            .filter(Boolean);
          const unsupported: string[] = [];
          for (const tok of normalized) {
            if (tok === '(' || tok === ')') continue;
            const eq = tok.indexOf('=');
            if (eq > 0) {
              const key = tok.slice(0, eq).toLowerCase();
              const val = tok.slice(eq + 1).replace(/[()]/g, '');
              if (key === 'ic' && val) {
                e.params['ic'] = parseSpiceNumber(val);
                continue;
              }
            }
            unsupported.push(tok);
          }
          if (unsupported.length > 0) {
            throw new Error(
              `unsupported ${kind} instance parameter(s) for native backend (${name}): ${unsupported.join(', ')}`,
            );
          }
        }
        elements.push(e);
        break;
      }
      case 'V':
      case 'I': {
        if (p.length < 4) throw new Error(`malformed ${kind} source: ${line}`);
        const e = el();
        e.nodes = [node(p[1]!), node(p[2]!)];
        const rest = p.slice(3).join(' ');
        const wave =
          /\b(pulse|sin|pwl|exp|sffm)\s*\(([^)]*)\)/i.exec(rest) ??
          /\b(pulse|sin|pwl|exp|sffm)\s+((?:(?!\b(?:dc|ac)\b).)+)/i.exec(rest);
        let prefix = rest;
        if (wave) {
          e.source = parseWaveform(wave[1]!.toLowerCase(), wave[2]!, line);
          prefix = rest.slice(0, wave.index) + ' ' + rest.slice(wave.index + wave[0].length);
        }
        const prefixTokens = tokenize(prefix);
        let dc: number | null = null;
        let i = 0;
        while (i < prefixTokens.length) {
          const rawTok = prefixTokens[i]!;
          const tok = rawTok.toLowerCase();
          if (tok === 'dc') {
            dc = parseSpiceNumber(prefixTokens[++i] ?? '');
            i++;
          } else if (tok.startsWith('dc=')) {
            dc = parseSpiceNumber(rawTok.slice(3));
            i++;
          } else if (tok === 'ac') {
            const nextTok = prefixTokens[i + 1];
            if (nextTok !== undefined && !isParamToken(nextTok) && !/^(dc|ac)$/i.test(nextTok)) {
              e.acMag = parseSpiceNumber(nextTok);
              i += 2;
              if (prefixTokens[i] !== undefined && !isParamToken(prefixTokens[i]!) && !/^(dc|ac)$/i.test(prefixTokens[i]!)) {
                e.acPhase = parseSpiceNumber(prefixTokens[i]!);
                i++;
              }
            } else {
              e.acMag = 1;
              i++;
            }
          } else if (tok.startsWith('ac=')) {
            e.acMag = parseSpiceNumber(rawTok.slice(3));
            i++;
          } else if (/^(am|trnoise|trrandom)\b/i.test(tok)) {
            throw new Error(`source waveform '${tok}' is not supported by native backend yet (${name}) — use PULSE/SIN/PWL or an external solver`);
          } else if (isParamToken(rawTok)) {
            throw new Error(`unsupported ${kind} source parameter for native backend (${name}): ${rawTok}`);
          } else {
            dc = parseSpiceNumber(rawTok);
            i++;
          }
        }
        e.value = dc ?? defaultSourceValue(e.source);
        elements.push(e);
        break;
      }
      case 'K': {
        if (p.length < 4) throw new Error(`malformed K mutual-inductance element: ${line}`);
        const e = el();
        const kVal = parseSpiceNumber(p[p.length - 1]!);
        if (Math.abs(kVal) > 1) throw new Error(`K coupling factor must satisfy |k| <= 1: ${line}`);
        e.nodes = p.slice(1, p.length - 1).map((l) => l.toUpperCase());
        e.value = kVal;
        elements.push(e);
        break;
      }
      case 'J':
      case 'Z': {
        if (p.length < 5) throw new Error(`malformed ${kind} element: ${line}`);
        const e = el();
        e.nodes = [node(p[1]!), node(p[2]!), node(p[3]!)];
        e.model = p[4]!.toLowerCase();
        if (p.length > 5) {
          const rest = p.slice(5);
          if (rest[0] && !isParamToken(rest[0])) {
            e.value = parseSpiceNumber(rest[0]);
            if (!Number.isFinite(e.value) || e.value <= 0) {
              throw new Error(`${kind} element ${e.name}: positional area must be > 0 (got ${rest[0]})`);
            }
            e.params = parseParams(rest.slice(1));
            if (e.params['area'] !== undefined) {
              throw new Error(`${kind} element ${e.name}: cannot specify both positional area and AREA= parameter`);
            }
          } else {
            e.value = 1;
            e.params = parseParams(rest);
          }
          if (e.params['area'] !== undefined && (!Number.isFinite(e.params['area']) || e.params['area'] <= 0)) {
            throw new Error(`${kind} element ${e.name}: AREA must be > 0 (got ${e.params['area']})`);
          }
          if (e.params['m'] !== undefined && (!Number.isFinite(e.params['m']) || e.params['m'] <= 0)) {
            throw new Error(`${kind} element ${e.name}: M must be > 0 (got ${e.params['m']})`);
          }
        } else {
          e.value = 1;
        }
        elements.push(e);
        break;
      }
      case 'T': {
        if (p.length < 6) throw new Error(`malformed T transmission-line element: ${line}`);
        const e = el();
        e.nodes = [node(p[1]!), node(p[2]!), node(p[3]!), node(p[4]!)];
        const params = parseParams(p.slice(5));
        const z0 = params['z0'] ?? params['zo'] ?? 50;
        let td = params['td'];
        if (td === undefined && params['f'] !== undefined) {
          td = (params['nl'] ?? 0.25) / params['f'];
        }
        if (!(z0 > 0) || !(td !== undefined && td > 0)) {
          throw new Error(`T element requires positive Z0 and TD (or F/NL): ${line}`);
        }
        e.params = { z0, td };
        e.value = z0;
        elements.push(e);
        break;
      }
      case 'E':
      case 'G': {
        const e = el();
        if (p.length < 4) throw new Error(`malformed ${kind} source: ${line}`);
        e.nodes = [node(p[1]!), node(p[2]!)];
        const restLine = line.replace(/^\S+\s+\S+\s+\S+\s+/, '');
        const valMatch = /^value\s*=?\s*\{([\s\S]+)\}\s*$/i.exec(restLine);
        if (valMatch) {
          e.behavioral = {
            kind: kind === 'E' ? 'v' : 'i',
            mode: 'expr',
            expr: valMatch[1]!.trim(),
          };
          elements.push(e);
          break;
        }
        const tblMatch = /^table\s*\{([\s\S]+?)\}\s*=?\s*([\s\S]+)$/i.exec(restLine);
        if (tblMatch) {
          e.behavioral = {
            kind: kind === 'E' ? 'v' : 'i',
            mode: 'table',
            expr: tblMatch[1]!.trim(),
            tablePairs: parseTablePairs(tblMatch[2]!, line),
          };
          elements.push(e);
          break;
        }
        if (p.length < 6) throw new Error(`malformed ${kind} source: ${line}`);
        e.ctrlNodes = [node(p[3]!), node(p[4]!)];
        e.value = parseSpiceNumber(p[5]!);
        elements.push(e);
        break;
      }
      case 'B': {
        if (p.length < 4) throw new Error(`malformed B behavioral source: ${line}`);
        const e = el();
        e.nodes = [node(p[1]!), node(p[2]!)];
        const restLine = line.replace(/^\S+\s+\S+\s+\S+\s+/, '').trim();
        const bm = /^([vi])\s*=\s*([\s\S]+)$/i.exec(restLine);
        if (!bm) throw new Error(`malformed B behavioral source (expected V=... or I=...): ${line}`);
        let expr = bm[2]!.trim();
        if (expr.startsWith('{') && expr.endsWith('}')) expr = expr.slice(1, -1).trim();
        e.behavioral = {
          kind: bm[1]!.toLowerCase() as 'v' | 'i',
          mode: 'expr',
          expr,
        };
        elements.push(e);
        break;
      }
      case 'S': {
        if (p.length < 6) throw new Error(`malformed S switch (expected Sname n+ n- nc+ nc- model): ${line}`);
        const e = el();
        e.nodes = [node(p[1]!), node(p[2]!)];
        e.ctrlNodes = [node(p[3]!), node(p[4]!)];
        e.model = p[5]!.toLowerCase();
        e.params = parseParams(p.slice(6));
        elements.push(e);
        break;
      }
      case 'W': {
        if (p.length < 5) throw new Error(`malformed W switch (expected Wname n+ n- Vctrl model): ${line}`);
        const e = el();
        e.nodes = [node(p[1]!), node(p[2]!)];
        e.ctrlSrc = p[3]!.toUpperCase();
        e.model = p[4]!.toLowerCase();
        e.params = parseParams(p.slice(5));
        elements.push(e);
        break;
      }
      case 'F':
      case 'H': {
        if (p.length < 5) throw new Error(`malformed ${kind} source: ${line}`);
        const e = el();
        e.nodes = [node(p[1]!), node(p[2]!)];
        e.ctrlSrc = p[3]!.toUpperCase();
        e.value = parseSpiceNumber(p[4]!);
        elements.push(e);
        break;
      }
      case 'D': {
        if (p.length < 3) throw new Error(`malformed diode: ${line}`);
        const e = el();
        e.nodes = [node(p[1]!), node(p[2]!)];
        const rest = p.slice(3);
        const modelTok = rest.find((t) => !isParamToken(t));
        if (modelTok) e.model = modelTok.toLowerCase();
        e.params = parseParams(rest);
        elements.push(e);
        break;
      }
      case 'Q': {
        if (p.length < 5) throw new Error(`malformed BJT (expected C B E [S] model): ${line}`);
        const e = el();
        // Non-parameter tokens are [C, B, E, (S,) model]; 4 → 3 nodes, 5+ → 4 nodes.
        const nonParams = p.slice(1).filter((t) => !isParamToken(t));
        const nodeCount = nonParams.length >= 5 ? 4 : 3;
        e.nodes = p.slice(1, 1 + nodeCount).map(node);
        if (nodeCount === 4 && e.nodes[3] !== '') {
          throw new Error(`unsupported 4-terminal BJT substrate node '${e.nodes[3]}' (only grounded substrate '0'/'gnd' is supported): ${line}`);
        }
        if (nodeCount === 4) e.nodes = e.nodes.slice(0, 3);
        const rest = p.slice(1 + nodeCount);
        const modelTok = rest.find((t) => !isParamToken(t));
        if (modelTok) e.model = modelTok.toLowerCase();
        e.params = parseParams(rest);
        elements.push(e);
        break;
      }
      case 'M': {
        if (p.length < 5) throw new Error(`malformed MOSFET (expected D G S [B] model): ${line}`);
        const e = el();
        const isThreeTermVdmos = models.get(p[4]!.toLowerCase())?.type === 'vdmos';
        if (isThreeTermVdmos) {
          e.nodes = [node(p[1]!), node(p[2]!), node(p[3]!), node(p[3]!)];
          const rest = p.slice(4);
          const modelTok = rest.find((t) => !isParamToken(t));
          if (modelTok) e.model = modelTok.toLowerCase();
          e.params = parseParams(rest);
        } else {
          if (p.length < 6) throw new Error(`malformed MOSFET (expected D G S B model): ${line}`);
          e.nodes = p.slice(1, 5).map(node);
          const rest = p.slice(5);
          const modelTok = rest.find((t) => !isParamToken(t));
          if (modelTok) e.model = modelTok.toLowerCase();
          e.params = parseParams(rest);
        }
        elements.push(e);
        break;
      }
    }
  }

  // Instance-level parameters on D/Q/M: only overrides of the (small) supported
  // model-parameter whitelist are meaningful; instance TEMP/area/m — like any
  // other unmodelled parameter — fail closed instead of being silently ignored.
  for (const e of elements) {
    const family = elementFamily(e.kind);
    if (family !== null) {
      const model = e.model !== undefined ? models.get(e.model) : undefined;
      const effectiveFamily = (model ? modelFamilyOfType(model.type) : null) ?? family;
      const allowedInstance = new Set(NATIVE_SUPPORTED_MODEL_PARAMS[effectiveFamily]);
      // JFET/MESFET (J/Z) support named AREA= and M= instance scaling in circuit.ts.
      const supportsAreaM = effectiveFamily === 'j' || effectiveFamily === 'z';
      const unsupportedInstance = Object.keys(e.params)
        .filter((key) => {
          if (supportsAreaM && (key === 'area' || key === 'm')) return false;
          return INSTANCE_PARAMS.has(key) || !allowedInstance.has(key);
        })
        .sort();
      if (unsupportedInstance.length > 0) {
        modelParamIssues.push({
          kind: 'unsupported-instance-param',
          element: e.name,
          ...(e.model !== undefined ? { model: e.model } : {}),
          params: unsupportedInstance,
          impact: unsupportedInstance.map(impactOfParam).filter((v, i, a) => a.indexOf(v) === i).join('; '),
        });
      }
    }
    if (e.model !== undefined && !models.has(e.model)) {
      const lower = e.model.toLowerCase();
      // Legacy/compact decks name the built-in family directly on the device
      // line (e.g. `Q1 c b 0 NPN Is=1e-14`). Keep that working, but reject any
      // other undefined model name instead of silently using instance params.
      const implicitFamily = modelFamilyOfType(lower);
      const kindFamily = elementFamily(e.kind);
      if (implicitFamily !== null && kindFamily !== null && implicitFamily === kindFamily) continue;
      throw new Error(
        `element ${e.name} references unknown model '${e.model}' — define the .model card or use an external solver`,
      );
    }
  }

  // Expand VDMOS parasitic terminal resistances (Rd/Rg/Rs) and body diode
  // (across external S-D with series Rb) before diode Rs expansion.
  const vdmosExtras: NativeElement[] = [];
  for (const e of elements) {
    if (e.kind !== 'M' || e.model === undefined) continue;
    const model = models.get(e.model);
    if (!model || model.type !== 'vdmos') continue;
    const dExt = e.nodes[0]!;
    const gExt = e.nodes[1]!;
    const sExt = e.nodes[2]!;
    const isPchan = (model.params['pchan'] ?? 0) > 0;
    const rd = Math.max(0, e.params['rd'] ?? model.params['rd'] ?? 0);
    const rg = Math.max(0, e.params['rg'] ?? model.params['rg'] ?? 0);
    const rs = Math.max(0, e.params['rs'] ?? model.params['rs'] ?? 0);
    if (rd > 0) {
      const dInt = `__vdmos_d_${e.name.toLowerCase()}`;
      vdmosExtras.push({ kind: 'R', name: `R__VDMOS_RD_${e.name}`, nodes: [dExt, dInt], value: rd, params: {}, acMag: 0, acPhase: 0 });
      e.nodes[0] = dInt;
    }
    if (rg > 0) {
      const gInt = `__vdmos_g_${e.name.toLowerCase()}`;
      vdmosExtras.push({ kind: 'R', name: `R__VDMOS_RG_${e.name}`, nodes: [gExt, gInt], value: rg, params: {}, acMag: 0, acPhase: 0 });
      e.nodes[1] = gInt;
    }
    if (rs > 0) {
      const sInt = `__vdmos_s_${e.name.toLowerCase()}`;
      vdmosExtras.push({ kind: 'R', name: `R__VDMOS_RS_${e.name}`, nodes: [sExt, sInt], value: rs, params: {}, acMag: 0, acPhase: 0 });
      e.nodes[2] = sInt;
    }
    e.nodes[3] = e.nodes[2]!;
    const bdIs = Math.max(0, model.params['is'] ?? 1e-14);
    const bdCjo = Math.max(0, model.params['cjo'] ?? 0);
    const bdBv = Math.max(0, model.params['bv'] ?? 0);
    if (bdIs > 0 || bdCjo > 0 || bdBv > 0) {
      const bdModelName = `__vdmos_bd_${e.name.toLowerCase()}`;
      models.set(bdModelName, {
        name: bdModelName,
        type: 'd',
        params: {
          is: bdIs > 0 ? bdIs : 1e-30,
          n: model.params['n'] ?? 1,
          bv: bdBv,
          ibv: model.params['ibv'] ?? 1e-10,
          rs: Math.max(0, model.params['rb'] ?? 0),
          cjo: bdCjo,
          vj: model.params['vj'] ?? 0.75,
          m: model.params['m'] ?? 0.5,
          fc: model.params['fc'] ?? 0.5,
          tt: Math.max(0, model.params['tt'] ?? 0),
          tnom: model.params['tnom'] ?? 27,
          xti: model.params['xti'] ?? 3.0,
          eg: model.params['eg'] ?? 1.11,
        },
      });
      vdmosExtras.push({
        kind: 'D',
        name: `D__VDMOS_BD_${e.name}`,
        nodes: isPchan ? [dExt, sExt] : [sExt, dExt],
        value: 0,
        model: bdModelName,
        params: {},
        acMag: 0,
        acPhase: 0,
      });
    }
  }
  if (vdmosExtras.length > 0) elements.push(...vdmosExtras);

  // Expand diode series resistance (Rs > 0) into an exact internal resistor
  // R__RS_<name> in series with the ideal junction (standard SPICE3 topology).
  const rsResistors: NativeElement[] = [];
  for (const e of elements) {
    if (e.kind !== 'D') continue;
    const model = e.model !== undefined ? models.get(e.model) : undefined;
    const rs = e.params['rs'] ?? model?.params['rs'] ?? 0;
    if (rs > 0 && e.nodes[0] !== e.nodes[1]) {
      const intNode = `__rs_${e.name.toLowerCase()}`;
      rsResistors.push({
        kind: 'R',
        name: `R__RS_${e.name}`,
        nodes: [e.nodes[0]!, intNode],
        value: rs,
        params: {},
        acMag: 0,
        acPhase: 0,
      });
      e.nodes[0] = intNode;
    }
  }
  if (rsResistors.length > 0) elements.push(...rsResistors);

  // Expand BJT parasitic terminal resistances (Rb/Rc/Re > 0) into internal
  // series resistors (standard SPICE3 Gummel-Poon topology).
  const bjtResistors: NativeElement[] = [];
  for (const e of elements) {
    if (e.kind !== 'Q') continue;
    const model = e.model !== undefined ? models.get(e.model) : undefined;
    const rc = Math.max(0, e.params['rc'] ?? model?.params['rc'] ?? 0);
    const rb = Math.max(0, e.params['rb'] ?? model?.params['rb'] ?? 0);
    const re = Math.max(0, e.params['re'] ?? model?.params['re'] ?? 0);
    const lower = e.name.toLowerCase();
    if (rc > 0) {
      const ci = `__q_${lower}_ci`;
      bjtResistors.push({ kind: 'R', name: `R__Q_RC_${e.name}`, nodes: [e.nodes[0]!, ci], value: rc, params: {}, acMag: 0, acPhase: 0 });
      e.nodes[0] = ci;
    }
    if (rb > 0) {
      const bi = `__q_${lower}_bi`;
      bjtResistors.push({ kind: 'R', name: `R__Q_RB_${e.name}`, nodes: [e.nodes[1]!, bi], value: rb, params: {}, acMag: 0, acPhase: 0 });
      e.nodes[1] = bi;
    }
    if (re > 0) {
      const ei = `__q_${lower}_ei`;
      bjtResistors.push({ kind: 'R', name: `R__Q_RE_${e.name}`, nodes: [e.nodes[2]!, ei], value: re, params: {}, acMag: 0, acPhase: 0 });
      e.nodes[2] = ei;
    }
  }
  if (bjtResistors.length > 0) elements.push(...bjtResistors);

  // Expand JFET/MESFET parasitic drain/source resistances (Rd/Rs > 0) into
  // internal series resistors scaled by 1/(area*M) (standard SPICE3f5 topology).
  const usedNodes = new Set<string>();
  const usedNames = new Set<string>();
  for (const e of elements) {
    usedNames.add(e.name);
    for (const nd of e.nodes) if (nd !== '') usedNodes.add(nd);
    for (const nd of e.ctrlNodes ?? []) if (nd !== '') usedNodes.add(nd);
  }
  const allocUniqueNode = (base: string): string => {
    let cand = base;
    let suffix = 1;
    while (usedNodes.has(cand)) cand = `${base}_${suffix++}`;
    usedNodes.add(cand);
    return cand;
  };
  const allocUniqueName = (base: string): string => {
    let cand = base;
    let suffix = 1;
    while (usedNames.has(cand)) cand = `${base}_${suffix++}`;
    usedNames.add(cand);
    return cand;
  };
  const jfetParasiticResistors = new Map<string, { rd?: string; rs?: string }>();
  const jfetResistors: NativeElement[] = [];
  for (const e of elements) {
    if (e.kind !== 'J' && e.kind !== 'Z') continue;
    const model = e.model !== undefined ? models.get(e.model) : undefined;
    const rd = e.params['rd'] ?? model?.params['rd'] ?? 0;
    const rs = e.params['rs'] ?? model?.params['rs'] ?? 0;
    if (!Number.isFinite(rd) || rd < 0) {
      throw new Error(`${e.kind} element ${e.name}: RD must be >= 0 (got ${rd})`);
    }
    if (!Number.isFinite(rs) || rs < 0) {
      throw new Error(`${e.kind} element ${e.name}: RS must be >= 0 (got ${rs})`);
    }
    if (rd === 0 && rs === 0) continue;
    const areaBase = e.params['area'] ?? e.value;
    const mult = e.params['m'] ?? 1;
    const area = areaBase * mult;
    if (!Number.isFinite(area) || area <= 0) {
      throw new Error(`${e.kind} element ${e.name}: effective area*M must be > 0 (got ${area})`);
    }
    const lower = e.name.toLowerCase();
    const rec: { rd?: string; rs?: string } = {};
    if (rd > 0) {
      const effRd = rd / area;
      if (!Number.isFinite(effRd) || effRd <= 0) {
        throw new Error(`${e.kind} element ${e.name}: scaled RD=${effRd} is not finite`);
      }
      const di = allocUniqueNode(`__j_${lower}_di`);
      const rdName = allocUniqueName(`R__J_RD_${e.name}`);
      jfetResistors.push({ kind: 'R', name: rdName, nodes: [e.nodes[0]!, di], value: effRd, params: {}, acMag: 0, acPhase: 0 });
      e.nodes[0] = di;
      rec.rd = rdName;
    }
    if (rs > 0) {
      const effRs = rs / area;
      if (!Number.isFinite(effRs) || effRs <= 0) {
        throw new Error(`${e.kind} element ${e.name}: scaled RS=${effRs} is not finite`);
      }
      const si = allocUniqueNode(`__j_${lower}_si`);
      const rsName = allocUniqueName(`R__J_RS_${e.name}`);
      jfetResistors.push({ kind: 'R', name: rsName, nodes: [e.nodes[2]!, si], value: effRs, params: {}, acMag: 0, acPhase: 0 });
      e.nodes[2] = si;
      rec.rs = rsName;
    }
    jfetParasiticResistors.set(e.name, rec);
  }
  if (jfetResistors.length > 0) elements.push(...jfetResistors);

  // Expand ordinary Level-1 MOSFET parasitic drain/source resistances (Rd/Rs > 0)
  // into internal series resistors scaled by 1/M (standard SPICE3f5 topology).
  // VDMOS is already expanded above along with Rg and body diode.
  const mosResistors: NativeElement[] = [];
  for (const e of elements) {
    if (e.kind !== 'M' || e.model === undefined) continue;
    const model = models.get(e.model);
    if (model?.type === 'vdmos') continue;
    const rd = e.params['rd'] ?? model?.params['rd'] ?? 0;
    const rs = e.params['rs'] ?? model?.params['rs'] ?? 0;
    if (!Number.isFinite(rd) || rd < 0) {
      throw new Error(`M element ${e.name}: RD must be >= 0 (got ${rd})`);
    }
    if (!Number.isFinite(rs) || rs < 0) {
      throw new Error(`M element ${e.name}: RS must be >= 0 (got ${rs})`);
    }
    if (rd === 0 && rs === 0) continue;
    const mult = e.params['m'] ?? 1;
    if (!Number.isFinite(mult) || mult <= 0) {
      throw new Error(`M element ${e.name}: multiplier M must be > 0 (got ${mult})`);
    }
    const lower = e.name.toLowerCase();
    if (rd > 0) {
      const effRd = rd / mult;
      if (!Number.isFinite(effRd) || effRd <= 0) {
        throw new Error(`M element ${e.name}: scaled RD=${effRd} is not finite`);
      }
      const di = allocUniqueNode(`__m_${lower}_di`);
      const rdName = allocUniqueName(`R__M_RD_${e.name}`);
      mosResistors.push({ kind: 'R', name: rdName, nodes: [e.nodes[0]!, di], value: effRd, params: {}, acMag: 0, acPhase: 0 });
      e.nodes[0] = di;
    }
    if (rs > 0) {
      const effRs = rs / mult;
      if (!Number.isFinite(effRs) || effRs <= 0) {
        throw new Error(`M element ${e.name}: scaled RS=${effRs} is not finite`);
      }
      const si = allocUniqueNode(`__m_${lower}_si`);
      const rsName = allocUniqueName(`R__M_RS_${e.name}`);
      mosResistors.push({ kind: 'R', name: rsName, nodes: [e.nodes[2]!, si], value: effRs, params: {}, acMag: 0, acPhase: 0 });
      e.nodes[2] = si;
    }
  }
  if (mosResistors.length > 0) elements.push(...mosResistors);

  // `.ic` / `.nodeset` 的目标必须在电路里真实存在（fail-closed，不静默忽略）。
  // 注意 `+` 续行已在扫描前拼接，多行 `.ic` 的每个条目都会在这里校验。
  const knownNodes = new Set<string>();
  for (const e of elements) {
    for (const n of e.nodes) if (n !== '') knownNodes.add(n);
    for (const n of e.ctrlNodes ?? []) if (n !== '') knownNodes.add(n);
  }
  const capNodes = new Set<string>();
  for (const e of elements) {
    if (e.kind !== 'C') continue;
    for (const n of e.nodes) if (n !== '') capNodes.add(n);
  }
  const inductors = new Set(elements.filter((e) => e.kind === 'L').map((e) => e.name));
  for (const n of ic.nodeVoltages.keys()) {
    if (!knownNodes.has(n)) throw new Error(`.ic references unknown node '${n}' (not used by any element)`);
  }
  for (const name of ic.inductorCurrents.keys()) {
    if (!inductors.has(name)) {
      throw new Error(`.ic references unknown inductor '${name}' (expected one of: ${[...inductors].join(', ') || '(no inductors in circuit)'})`);
    }
  }
  for (const n of nodeset.keys()) {
    if (!knownNodes.has(n)) throw new Error(`.nodeset references unknown node '${n}' (not used by any element)`);
  }

  if (elements.length === 0) throw new Error('native backend found no supported elements in the netlist');
  if (temperatureC <= -273.15) {
    throw new Error(`invalid .temp ${temperatureC} °C (must be > -273.15 °C)`);
  }
  for (const [mName, model] of models) {
    const tnom = model.params['tnom'];
    if (tnom !== undefined && (!Number.isFinite(tnom) || tnom <= -273.15)) {
      throw new Error(`model ${mName}: invalid TNOM ${tnom} °C (must be > -273.15 °C)`);
    }
  }
  // Apply SPICE3f5 / LTspice resistor thermal scaling (TC1/TC2/TC or TCE, with TNOM & T_ABS)
  for (const e of elements) {
    if (e.kind !== 'R') continue;
    const mParams = e.model !== undefined ? models.get(e.model)?.params : undefined;
    const tc1 = e.params['tc1'] ?? e.params['tc'] ?? mParams?.['tc1'] ?? mParams?.['tc'] ?? 0;
    const tc2 = e.params['tc2'] ?? mParams?.['tc2'] ?? 0;
    const tce = e.params['tce'] ?? mParams?.['tce'];
    const tnomC = e.params['tnom'] ?? mParams?.['tnom'] ?? 27;
    if (!Number.isFinite(tnomC) || tnomC <= -273.15) {
      throw new Error(`resistor ${e.name}: invalid TNOM ${tnomC} °C (must be > -273.15 °C)`);
    }
    if (tc1 === 0 && tc2 === 0 && (tce === undefined || tce === 0)) continue;
    e.nominalValue = e.value;
    const effTempC = e.params['t_abs'] ?? mParams?.['t_abs'] ?? temperatureC;
    const dT = effTempC - tnomC;
    if (dT === 0) continue;
    const factor =
      tce !== undefined && tce !== 0
        ? Math.pow(1.01, tce * dT)
        : 1 + tc1 * dT + tc2 * dT * dT;
    if (!(factor > 0) || !Number.isFinite(factor)) {
      throw new Error(`resistor ${e.name} thermal scaling factor ${factor} at T=${effTempC} °C is non-positive`);
    }
    e.value = e.nominalValue * factor;
  }
  // Annotation-only parameters never change the native equations but must be
  // visible as "not modelled" (docs/native-engine.md §1.3).
  for (const issue of modelParamIssues) {
    if (issue.kind !== 'annotation-param') continue;
    warnings.push(
      `native backend: annotation-only model parameter(s) not modelled (${describeIssue(issue)}); results do not depend on them`,
    );
  }
  const errorIssues = modelParamIssues.filter((issue) => issue.kind !== 'annotation-param');
  if (errorIssues.length > 0) {
    if (options.allowUnsupportedModelParams === true) {
      warnings.push(...nonDeliverableModelParamWarnings(errorIssues));
    } else {
      throw new Error(formatUnsupportedModelParamsError(errorIssues));
    }
  }
  // Guarantee generated FRA source names never collide with user-defined elements
  // (e.g. a user literally writing `I__FRA_Z 0 a 0` alongside `@z a 0 zm`).
  if (fraAnalyzers.length > 0) {
    const fraIdxSet = new Set<number>();
    for (const fa of fraAnalyzers) {
      if (fa.sourceElementIndex !== undefined) fraIdxSet.add(fa.sourceElementIndex);
    }
    const usedNames = new Set<string>();
    for (let i = 0; i < elements.length; i++) {
      if (!fraIdxSet.has(i)) usedNames.add(elements[i]!.name.toUpperCase());
    }
    for (const fa of fraAnalyzers) {
      if (fa.sourceElementIndex === undefined) continue;
      let candidate = fa.sourceName.toUpperCase();
      let suffix = 1;
      while (usedNames.has(candidate)) {
        candidate = `${fa.sourceName.toUpperCase()}__${suffix++}`;
      }
      usedNames.add(candidate);
      fa.sourceName = candidate;
      elements[fa.sourceElementIndex]!.name = candidate;
    }
  }
  return {
    elements,
    models,
    warnings,
    modelParamIssues,
    meas,
    four,
    temperatureC,
    ...(tranMethod ? { tranMethod } : {}),
    ic,
    nodeset,
    jfetParasiticResistors,
    ...(fraAnalyzers.length > 0 ? { fraAnalyzers } : {}),
    ...(fraProbes.length > 0 ? { fraProbes } : {}),
  };
}

/**
 * Return a shallow copy of a parsed netlist at a new circuit temperature `tempC`,
 * re-evaluating resistor `TC1`/`TC2`/`TCE` thermal scaling from each resistor's
 * unscaled `nominalValue` (used by `.dc TEMP` and 2D `.dc ... TEMP` sweeps).
 */
export function rescaleParsedForTemp(parsed: NativeNetlist, tempC: number): NativeNetlist {
  if (!Number.isFinite(tempC) || tempC <= -273.15) {
    throw new Error(`invalid circuit temperature ${tempC} °C (must be > -273.15 °C)`);
  }
  const elements = parsed.elements.map((e) => {
    if (e.kind !== 'R' || e.nominalValue === undefined) return e;
    const mParams = e.model !== undefined ? parsed.models.get(e.model)?.params : undefined;
    const tc1 = e.params['tc1'] ?? e.params['tc'] ?? mParams?.['tc1'] ?? mParams?.['tc'] ?? 0;
    const tc2 = e.params['tc2'] ?? mParams?.['tc2'] ?? 0;
    const tce = e.params['tce'] ?? mParams?.['tce'];
    const effTempC = e.params['t_abs'] ?? mParams?.['t_abs'] ?? tempC;
    const tnomC = e.params['tnom'] ?? mParams?.['tnom'] ?? 27;
    const dT = effTempC - tnomC;
    const factor =
      dT === 0
        ? 1
        : tce !== undefined && tce !== 0
          ? Math.pow(1.01, tce * dT)
          : 1 + tc1 * dT + tc2 * dT * dT;
    if (!(factor > 0) || !Number.isFinite(factor)) {
      throw new Error(`resistor ${e.name} thermal scaling factor ${factor} at T=${effTempC} °C is non-positive`);
    }
    return { ...e, value: e.nominalValue * factor };
  });
  return { ...parsed, elements, temperatureC: tempC };
}
