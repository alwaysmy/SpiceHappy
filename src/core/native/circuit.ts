/**
 * Native MNA engine (TypeScript) — R/C/L/V/I/E/G/F/H/D/Q/M.
 *
 * Port of the validated Python prototype (`sim_proto.py`), with the same
 * numerical choices:
 *   - MNA assembly, optional branch currents for V/E/H/L
 *   - DC operating point via damped Newton (0.2 V junction limiting)
 *   - transient: fixed-step backward Euler or trapezoidal
 *   - AC: complex MNA per frequency
 *   - LU reuse when the matrix is unchanged (linear transient)
 *   - residual check on every solve; explicit singular-matrix error
 *
 * Solver backend is injected: WASM (Eigen) in production, dense TS for small
 * circuits and tests.
 */

import { DenseComplexSolver, DenseSolver, type ComplexSparseSolver, type SparseSolver } from '../sim/sparse-solver.js';
import {
  denseComplexSolveInPlace,
  denseLuFactorInPlace,
  denseLuSolveInPlace,
  denseRealSolveInPlace,
  diodeVcrit,
  fetlim,
  limitDiode,
  limitVds,
  pnjlim,
} from './dense-fast.js';
import type { NativeElement, NativeInitialConditions, NativeModel, NativeNetlist } from './netlist.js';

const VT = 0.025852;
const DEFAULT_IS = 1e-14;
const DEFAULT_N = 1.0;

export interface NativeEngineOptions {
  createRealSolver?: () => SparseSolver;
  createComplexSolver?: () => ComplexSparseSolver;
  maxNewtonIterations?: number;
  /** false = the caller owns solver instances (shared pool); dispose() is a no-op. */
  ownsSolvers?: boolean;
  /**
   * Matrix size threshold (N <= threshold) for the zero-allocation in-place
   * dense LU fast path. Defaults to 64 when no custom solver factory is
   * injected, or 0 when a custom factory is injected without setting this.
   */
  denseFastThreshold?: number;
  /**
   * OFFLINE DIAGNOSTICS ONLY: downgrade unsupported model/instance parameters to
   * non-deliverable warnings instead of failing closed (default: strict).
   * Benchmarks, regression and release paths must keep the default.
   */
  allowUnsupportedModelParams?: boolean;
}

/**
 * Real MNA matrix accumulator (COO → CSC on build).
 *
 * `add()` is the hottest routine of the engine (every matrix entry of every
 * Newton iteration / frequency point), so entries are accumulated in a
 * slot-indexed Map + flat number arrays instead of a `Map<key, ([i,j],v)>`
 * structure: no per-entry tuple allocation, one hash lookup per add, and
 * `build()` uses a counting sort (no per-column arrays of tuples). Output is
 * the same CSC matrix as before (columns ordered by column index, rows
 * ascending inside a column).
 */
class RealCscBuilder {
  private readonly slotOf = new Map<number, number>();
  private readonly keys: number[] = [];
  private readonly values: number[] = [];

  constructor(readonly n: number) {}

  add(i: number, j: number, v: number): void {
    if (v === 0 || !Number.isFinite(v)) return;
    const key = i * this.n + j;
    const slot = this.slotOf.get(key);
    if (slot === undefined) {
      this.slotOf.set(key, this.keys.length);
      this.keys.push(key);
      this.values.push(v);
    } else {
      this.values[slot]! += v;
    }
  }

  build(): { indptr: Int32Array; indices: Int32Array; data: Float64Array } {
    const n = this.n;
    const count = this.keys.length;
    const indptr = new Int32Array(n + 1);
    for (let s = 0; s < count; s++) indptr[(this.keys[s]! % n) + 1]!++;
    for (let j = 0; j < n; j++) indptr[j + 1]! += indptr[j]!;
    const nnz = indptr[n]!;
    const order = new Int32Array(count);
    const pos = indptr.slice(0, n);
    for (let s = 0; s < count; s++) {
      const j = this.keys[s]! % n;
      order[pos[j]!++] = s;
    }
    // insertion sort inside each column (columns are tiny: a handful of nodes)
    for (let j = 0; j < n; j++) {
      for (let a = indptr[j]! + 1; a < indptr[j + 1]!; a++) {
        const slot = order[a]!;
        const key = this.keys[slot]!;
        let b = a - 1;
        while (b >= indptr[j]! && this.keys[order[b]!]! > key) {
          order[b + 1] = order[b]!;
          b--;
        }
        order[b + 1] = slot;
      }
    }
    const indices = new Int32Array(nnz);
    const data = new Float64Array(nnz);
    for (let k = 0; k < nnz; k++) {
      const slot = order[k]!;
      const key = this.keys[slot]!;
      indices[k] = Math.floor(key / n);
      data[k] = this.values[slot]!;
    }
    return { indptr, indices, data };
  }
}

/** Complex counterpart of `RealCscBuilder` (AC matrices). */
class ComplexCscBuilder {
  private readonly slotOf = new Map<number, number>();
  private readonly keys: number[] = [];
  private readonly reValues: number[] = [];
  private readonly imValues: number[] = [];

  constructor(readonly n: number) {}

  add(i: number, j: number, re: number, im: number): void {
    if ((re === 0 && im === 0) || !Number.isFinite(re) || !Number.isFinite(im)) return;
    const key = i * this.n + j;
    const slot = this.slotOf.get(key);
    if (slot === undefined) {
      this.slotOf.set(key, this.keys.length);
      this.keys.push(key);
      this.reValues.push(re);
      this.imValues.push(im);
    } else {
      this.reValues[slot]! += re;
      this.imValues[slot]! += im;
    }
  }

  build(): { indptr: Int32Array; indices: Int32Array; re: Float64Array; im: Float64Array } {
    const n = this.n;
    const count = this.keys.length;
    const indptr = new Int32Array(n + 1);
    for (let s = 0; s < count; s++) indptr[(this.keys[s]! % n) + 1]!++;
    for (let j = 0; j < n; j++) indptr[j + 1]! += indptr[j]!;
    const nnz = indptr[n]!;
    const order = new Int32Array(count);
    const pos = indptr.slice(0, n);
    for (let s = 0; s < count; s++) {
      const j = this.keys[s]! % n;
      order[pos[j]!++] = s;
    }
    for (let j = 0; j < n; j++) {
      for (let a = indptr[j]! + 1; a < indptr[j + 1]!; a++) {
        const slot = order[a]!;
        const key = this.keys[slot]!;
        let b = a - 1;
        while (b >= indptr[j]! && this.keys[order[b]!]! > key) {
          order[b + 1] = order[b]!;
          b--;
        }
        order[b + 1] = slot;
      }
    }
    const indices = new Int32Array(nnz);
    const re = new Float64Array(nnz);
    const im = new Float64Array(nnz);
    for (let k = 0; k < nnz; k++) {
      const slot = order[k]!;
      const key = this.keys[slot]!;
      indices[k] = Math.floor(key / n);
      re[k] = this.reValues[slot]!;
      im[k] = this.imValues[slot]!;
    }
    return { indptr, indices, re, im };
  }
}

export interface DcResult {
  voltages: Record<string, number>;
  branchCurrents: Record<string, number>;
  nodeOrder: string[];
  /**
   * Newton 迭代次数（诊断用：`.nodeset` 初值猜测会改变收敛路径但不改变线性系统的
   * 唯一解；测试用这个计数证明猜测真的被使用）。
   */
  iterations: number;
}

export interface TranResult {
  times: Float64Array;
  /** node name → samples (length = times.length) */
  voltages: Record<string, Float64Array>;
  branchCurrents: Record<string, Float64Array>;
  /** Non-fatal notes (e.g. UIC initial state had to fall back to a short-step limit). */
  warnings: string[];
}

export interface AcResult {
  freqs: Float64Array;
  /** node name → complex samples */
  voltages: Record<string, { re: Float64Array; im: Float64Array }>;
  branchCurrents: Record<string, { re: Float64Array; im: Float64Array }>;
}

/**
 * One element pre-resolved for AC assembly: node/branch indices are looked up
 * once per circuit instead of once per element per frequency point (the AC sweep
 * reassembles the same pattern at every frequency). `-1` means "ground / absent".
 */
interface AcPlanEntry {
  e: NativeElement;
  ii: number;
  jj: number;
  ci: number;
  cmi: number;
  /** own branch row (V/E/H), -1 when the element has none */
  k: number;
  /** controlling branch row (F/H), -1 otherwise */
  kv: number;
}

/**
 * Linearized small-signal stamps for nonlinear devices at the DC operating
 * point (v0.13). Only conductance/gm/gds terms exist because the native device
 * models have no charge/capacitance parameters yet; the AC matrix is therefore
 * frequency-independent for D/Q/M, but the DC operating point and small-signal
 * gains are real.
 */
interface AcSmallSignal {
  diodes: Array<{ a: number; c: number; gd: number; cd: number }>;
  bjts: Array<{ c: number; b: number; e: number; gbe: number; gbc: number; gm: number; gmr: number }>;
  mosfets: Array<{ d: number; g: number; s: number; b: number; gm: number; gds: number; gmb: number }>;
}

/**
 * AC coefficient codes. One definition shared by the direct builder path and the
 * cached position-table path, so the two cannot diverge.
 */
const AC_COEF_CONST = 0; // (1, 0) — voltage-source / VCVS / CCVS branch stamp
const AC_COEF_R = 1; // (1/R, 0)
const AC_COEF_C = 2; // (s.re*C, s.im*C)
const AC_COEF_L = 3; // (ar/den, -ai/den) — see acCoeff
const AC_COEF_VALUE = 4; // (e.value, 0) — E/G/F/H gain
const AC_COEF_SOURCE = 5; // (acMag*cos, acMag*sin) — V/I source RHS

/** Scratch pair returned by `acCoeff` (no per-stamp object allocation). */
const AC_COEF = new Float64Array(2);

/** Evaluate one AC coefficient pair into `AC_COEF`. */
function acCoeff(code: number, e: NativeElement, sRe: number, sIm: number): void {
  switch (code) {
    case AC_COEF_CONST:
      AC_COEF[0] = 1;
      AC_COEF[1] = 0;
      return;
    case AC_COEF_R:
      AC_COEF[0] = 1 / e.value;
      AC_COEF[1] = 0;
      return;
    case AC_COEF_C:
      AC_COEF[0] = sRe * e.value;
      AC_COEF[1] = sIm * e.value;
      return;
    case AC_COEF_L: {
      const ar = sRe * e.value;
      const ai = sIm * e.value;
      const den = ar * ar + ai * ai;
      if (den === 0) throw new Error(`inductor ${e.name} cannot be evaluated at DC in AC analysis`);
      AC_COEF[0] = ar / den;
      AC_COEF[1] = -ai / den;
      return;
    }
    case AC_COEF_VALUE:
      AC_COEF[0] = e.value;
      AC_COEF[1] = 0;
      return;
    default: {
      const mag = e.acMag;
      const ph = e.acPhase * Math.PI / 180;
      AC_COEF[0] = mag * Math.cos(ph);
      AC_COEF[1] = mag * Math.sin(ph);
    }
  }
}

/** Stamp sink used by `emitAcEntry`: writes matrix/RHS directly, or records stamps. */
interface AcEmitter {
  pair(e: NativeElement, i: number, j: number, code: number, sign: 1 | -1): void;
  rhs(e: NativeElement, i: number, code: number, sign: 1 | -1): void;
}

function emitAcBranch(emit: AcEmitter, e: NativeElement, pi: number, mi: number, k: number): void {
  if (pi >= 0) {
    emit.pair(e, pi, k, AC_COEF_CONST, 1);
    emit.pair(e, k, pi, AC_COEF_CONST, 1);
  }
  if (mi >= 0) {
    emit.pair(e, mi, k, AC_COEF_CONST, -1);
    emit.pair(e, k, mi, AC_COEF_CONST, -1);
  }
}

/**
 * The single definition of every element's AC MNA stamps. `assembleAc` (builder
 * path, first frequency / fallback) and `buildAcFast` (position-table recorder)
 * both drive this function.
 */
function emitAcEntry(entry: AcPlanEntry, emit: AcEmitter): void {
  const { e, ii, jj, ci, cmi, k, kv } = entry;
  switch (e.kind) {
    case 'R':
            if (ii >= 0) emit.pair(e, ii, ii, AC_COEF_R, 1);
      if (jj >= 0) emit.pair(e, jj, jj, AC_COEF_R, 1);
      if (ii >= 0 && jj >= 0) {
        emit.pair(e, ii, jj, AC_COEF_R, -1);
        emit.pair(e, jj, ii, AC_COEF_R, -1);
      }
      break;
    case 'C':
      if (ii >= 0) emit.pair(e, ii, ii, AC_COEF_C, 1);
      if (jj >= 0) emit.pair(e, jj, jj, AC_COEF_C, 1);
      if (ii >= 0 && jj >= 0) {
        emit.pair(e, ii, jj, AC_COEF_C, -1);
        emit.pair(e, jj, ii, AC_COEF_C, -1);
      }
      break;
    case 'L':
      if (ii >= 0) emit.pair(e, ii, ii, AC_COEF_L, 1);
      if (jj >= 0) emit.pair(e, jj, jj, AC_COEF_L, 1);
      if (ii >= 0 && jj >= 0) {
        emit.pair(e, ii, jj, AC_COEF_L, -1);
        emit.pair(e, jj, ii, AC_COEF_L, -1);
      }
      break;
    case 'I':
      if (ii >= 0) emit.rhs(e, ii, AC_COEF_SOURCE, -1);
      if (jj >= 0) emit.rhs(e, jj, AC_COEF_SOURCE, 1);
      break;
    case 'V':
      emitAcBranch(emit, e, ii, jj, k);
      emit.rhs(e, k, AC_COEF_SOURCE, 1);
      break;
    case 'E':
      emitAcBranch(emit, e, ii, jj, k);
      if (ci >= 0) emit.pair(e, k, ci, AC_COEF_VALUE, -1);
      if (cmi >= 0) emit.pair(e, k, cmi, AC_COEF_VALUE, 1);
      break;
    case 'G':
      if (ii >= 0) {
        if (ci >= 0) emit.pair(e, ii, ci, AC_COEF_VALUE, 1);
        if (cmi >= 0) emit.pair(e, ii, cmi, AC_COEF_VALUE, -1);
      }
      if (jj >= 0) {
        if (ci >= 0) emit.pair(e, jj, ci, AC_COEF_VALUE, -1);
        if (cmi >= 0) emit.pair(e, jj, cmi, AC_COEF_VALUE, 1);
      }
      break;
    case 'F':
      if (ii >= 0) emit.pair(e, ii, kv, AC_COEF_VALUE, 1);
      if (jj >= 0) emit.pair(e, jj, kv, AC_COEF_VALUE, -1);
      break;
    case 'H':
      emitAcBranch(emit, e, ii, jj, k);
      emit.pair(e, k, kv, AC_COEF_VALUE, -1);
      break;
  }
}

/** One per-frequency write of a C/L stamp into the cached CSC data array. */
interface AcVarWrite {
  /** data-array position in the cached CSC */
  pos: number;
  /** 0 = real part, 1 = imaginary part */
  comp: 0 | 1;
  sign: 1 | -1;
}

/** A C/L element plus the matrix writes it performs at every frequency. */
interface AcVaryingElement {
  e: NativeElement;
  code: number;
  writes: AcVarWrite[];
}

/**
 * Cached AC matrix pattern + precomputed constant part.
 *
 * Everything except C/L stamps is frequency independent (R, branch rows,
 * controlled-source gains, V/I source RHS), so those contributions live in
 * `baseRe/baseIm` / `zRe/zIm` and are computed once. Each frequency only copies
 * the base and applies the C/L writes at cached CSC positions — no Map lookups,
 * no COO accumulation, no counting sort, and the symbolic pattern is reused.
 */
interface AcFastPattern {
  size: number;
  indptr: Int32Array;
  indices: Int32Array;
  baseRe: Float64Array;
  baseIm: Float64Array;
  re: Float64Array;
  im: Float64Array;
  zRe: Float64Array;
  zIm: Float64Array;
  varying: AcVaryingElement[];
}

interface CompiledDiode {
  a: number;
  c: number;
  isat: number;
  nvt: number;
  vcrit: number;
  bv: number;
  ibv: number;
  vcritBv: number;
  cjo: number;
  vj: number;
  mj: number;
  fc: number;
  tt: number;
  hasCap: boolean;
}

interface CompiledBjt {
  c: number;
  b: number;
  e: number;
  pol: number;
  isat: number;
  bf: number;
  br: number;
  vaf: number;
  vtf: number;
  vtr: number;
  vcrit: number;
}

interface CompiledMos {
  d: number;
  g: number;
  s: number;
  b: number;
  pol: number;
  vto0: number;
  beta: number;
  lam: number;
  gamma: number;
  phi: number;
}

/** Exact SPICE3 diode depletion + diffusion charge and small-signal capacitance. */
function diodeChargeAndCap(
  dev: CompiledDiode,
  vd: number,
  idFwd: number,
  gdFwd: number,
): { q: number; cap: number } {
  let q = dev.tt * idFwd;
  let cap = dev.tt * gdFwd;
  if (dev.cjo > 0) {
    const vj = dev.vj;
    const mj = dev.mj;
    const fc = dev.fc;
    const fcpb = fc * vj;
    if (vd < fcpb) {
      const u = Math.max(1e-6, 1 - vd / vj);
      cap += dev.cjo * Math.pow(u, -mj);
      q += Math.abs(1 - mj) < 1e-6
        ? -dev.cjo * vj * Math.log(u)
        : (dev.cjo * vj / (1 - mj)) * (1 - Math.pow(u, 1 - mj));
    } else {
      const f1 = Math.pow(1 - fc, -1 - mj);
      const qFcpb = Math.abs(1 - mj) < 1e-6
        ? -dev.cjo * vj * Math.log(1 - fc)
        : (dev.cjo * vj / (1 - mj)) * (1 - Math.pow(1 - fc, 1 - mj));
      const f2 = 1 - fc * (1 + mj);
      const f3 = mj / vj;
      const dv = vd - fcpb;
      cap += dev.cjo * f1 * (f2 + f3 * vd);
      q += qFcpb + dev.cjo * f1 * (f2 * dv + 0.5 * f3 * (vd * vd - fcpb * fcpb));
    }
  }
  return { q, cap };
}

/** Polarity-normalized Shichman-Hodges Level 1 MOSFET evaluation (supports forward & reverse Vds + body effect). */
function evalMosLevel1(
  dev: CompiledMos,
  vgsIn: number,
  vdsIn: number,
  vsbIn: number,
): { idd: number; gm: number; gds: number; gmb: number } {
  const rev = vdsIn < 0;
  const vds = rev ? -vdsIn : vdsIn;
  const vgs = rev ? vgsIn - vdsIn : vgsIn;
  const vsb = rev ? vsbIn + vdsIn : vsbIn;

  let vth = dev.vto0;
  let dvthDvsb = 0;
  if (dev.gamma > 0 && dev.b !== dev.s) {
    const arg = Math.max(0.01, dev.phi + vsb);
    const sArg = Math.sqrt(arg);
    vth = dev.vto0 + dev.gamma * (sArg - Math.sqrt(dev.phi));
    dvthDvsb = dev.gamma / (2 * sArg);
  }

  const vov = vgs - vth;
  let idd = 0;
  let gm = 0;
  let gds = 0;
  if (vov > 0) {
    const beta = dev.beta;
    const lam = dev.lam;
    const onePlusLam = 1 + lam * vds;
    if (vds < vov) {
      const quad = vov * vds - 0.5 * vds * vds;
      idd = beta * quad * onePlusLam;
      gm = beta * vds * onePlusLam;
      gds = beta * (vov - vds) * onePlusLam + beta * quad * lam;
    } else {
      const halfVov2 = 0.5 * vov * vov;
      idd = beta * halfVov2 * onePlusLam;
      gm = beta * vov * onePlusLam;
      gds = beta * halfVov2 * lam;
    }
  }
  const gmb = gm * dvthDvsb;
  if (!rev) return { idd, gm, gds, gmb };
  // Reverse mode: id_phys = -idd_rev; d(-idd_rev)/d(vgsIn) = -gm,
  // d(-idd_rev)/d(vdsIn) = gds + gm - gmb, d(-idd_rev)/d(vsbIn) = gmb -> d/d(vbsIn) = -gmb
  return { idd: -idd, gm: -gm, gds: gds + gm + gmb, gmb: -gmb };
}

interface CompiledLinear {
  e: NativeElement;
  kind: 'R' | 'C' | 'L' | 'V' | 'I' | 'E' | 'G' | 'F' | 'H';
  i: number;
  j: number;
  ci: number;
  cmi: number;
  value: number;
  capIdx: number;
  indIdx: number;
  icVcap: number;
  icIind: number;
}

export class NativeCircuit {
  readonly nodes: string[];
  private readonly index = new Map<string, number>();
  private readonly elements: NativeElement[];
  private readonly models: Map<string, NativeModel>;
  private readonly diodes: NativeElement[];
  private readonly bjts: NativeElement[];
  private readonly mosfets: NativeElement[];
  private readonly caps: NativeElement[];
  private readonly inds: NativeElement[];
  private readonly ic: NativeInitialConditions;
  private readonly nodeset: Map<string, number>;
  private readonly capIdx = new Map<NativeElement, number>();
  private readonly indIdx = new Map<NativeElement, number>();
  private readonly realFactory: () => SparseSolver;
  private readonly complexFactory: () => ComplexSparseSolver;
  private readonly maxNewton: number;
  private readonly ownsSolvers: boolean;
  private readonly denseFastThreshold: number;
  private readonly compiledDiodes: CompiledDiode[];
  private readonly compiledBjts: CompiledBjt[];
  private readonly compiledMos: CompiledMos[];
  private readonly compiledLinear: CompiledLinear[];
  private readonly branchesCache = new Map<'dc' | 'tran' | 'ac' | 'init', NativeElement[]>();
  private readonly bidxCache = new Map<'dc' | 'tran' | 'ac' | 'init', Map<string, number>>();
  private readonly rhsPlanCache = new Map<
    'dc' | 'tran' | 'init',
    Array<{ item: CompiledLinear; branchRow: number; indBranchOffset: number }>
  >();

  private realCache: { indptr: Int32Array; indices: Int32Array; data: Float64Array; solver: SparseSolver } | undefined;
  private residualScratch: Float64Array = new Float64Array(0);
  private complexCache: ComplexSparseSolver | undefined;
  /** Pattern currently analyzed by the symbolic-reuse complex ABI (undefined = none). */
  private complexSymbolic: { n: number; nnz: number } | undefined;
  /** Set when the symbolic-reuse ABI failed once; the circuit then stays on the safe path. */
  private complexSymbolicBroken = false;
  /** AC assembly pattern (node/branch indices), resolved once and reused per frequency. */
  private acPlan: { branches: NativeElement[]; entries: AcPlanEntry[] } | undefined;
  /** Position-table fast path (built from the first frequency's CSC); undefined = builder path. */
  private acFast: AcFastPattern | undefined;
  /** Set when the fast path could not reproduce the first frequency exactly (fallback). */
  private acFastDisabled = false;
  /** Linearized D/Q/M stamps at the DC operating point (undefined = all-linear circuit). */
  private acSmallSignal: AcSmallSignal | undefined;

  /** Branch order of the most recent solve (for current reporting). */
  private lastBranches: NativeElement[] = [];
  /** SPICE3 default rise/fall edge time (= tstep) used when PULSE specifies tr=0 or tf=0. */
  private tranDefaultEdge = 0;

  constructor(netlist: NativeNetlist, opts: NativeEngineOptions = {}) {
    this.elements = netlist.elements;
    this.models = netlist.models;
    // Node numbers follow first-appearance order (part of the result contract:
    // raw plot variable order, DC result `nodeOrder`). A Set keeps dedupe O(1) —
    // `Array.includes` here made construction O(nodes²) and dominated 5k-node runs.
    const nodes: string[] = [];
    const seen = new Set<string>();
    for (const e of this.elements) {
      for (const n of e.nodes) {
        if (n !== '' && !seen.has(n)) {
          seen.add(n);
          nodes.push(n);
        }
      }
      for (const n of e.ctrlNodes ?? []) {
        if (n !== '' && !seen.has(n)) {
          seen.add(n);
          nodes.push(n);
        }
      }
    }
    this.nodes = nodes;
    for (let i = 0; i < nodes.length; i++) this.index.set(nodes[i]!, i);
    this.diodes = this.elements.filter((e) => e.kind === 'D');
    this.bjts = this.elements.filter((e) => e.kind === 'Q');
    this.mosfets = this.elements.filter((e) => e.kind === 'M');
    this.caps = this.elements.filter((e) => e.kind === 'C');
    this.inds = this.elements.filter((e) => e.kind === 'L');
    this.ic = netlist.ic;
    this.nodeset = netlist.nodeset;
    this.caps.forEach((e, i) => this.capIdx.set(e, i));
    this.inds.forEach((e, i) => this.indIdx.set(e, i));
    this.realFactory = opts.createRealSolver ?? (() => new DenseSolver());
    this.complexFactory = opts.createComplexSolver ?? (() => new DenseComplexSolver());
    this.maxNewton = opts.maxNewtonIterations ?? 200;
    this.ownsSolvers = opts.ownsSolvers !== false;
    const hasCustomFactory = opts.createRealSolver !== undefined || opts.createComplexSolver !== undefined;
    this.denseFastThreshold = opts.denseFastThreshold ?? (hasCustomFactory ? 0 : 64);

    const resolveIdx = (name: string | undefined): number => {
      if (!name) return -1;
      const idx = this.index.get(name);
      return idx === undefined ? -1 : idx;
    };

    this.compiledDiodes = this.diodes.map((e) => {
      const params = this.paramsOf(e);
      const isat = params['is'] ?? DEFAULT_IS;
      const nvt = (params['n'] ?? DEFAULT_N) * VT;
      const bv = params['bv'] ?? 0;
      const ibv = params['ibv'] ?? 1e-3;
      const cjo = Math.max(0, params['cjo'] ?? 0);
      const vj = Math.max(0.1, params['vj'] ?? 1.0);
      const mj = Math.min(0.95, Math.max(0, params['m'] ?? 0.5));
      const fc = Math.min(0.95, Math.max(0.05, params['fc'] ?? 0.5));
      const tt = Math.max(0, params['tt'] ?? 0);
      return {
        a: resolveIdx(e.nodes[0]),
        c: resolveIdx(e.nodes[1]),
        isat,
        nvt,
        vcrit: diodeVcrit(nvt, isat),
        bv: bv > 0 && ibv > 0 ? bv : 0,
        ibv,
        vcritBv: bv > 0 && ibv > 0 ? diodeVcrit(nvt, ibv) : 0,
        cjo,
        vj,
        mj,
        fc,
        tt,
        hasCap: cjo > 0 || tt > 0,
      };
    });

    this.compiledBjts = this.bjts.map((e) => {
      const params = this.paramsOf(e);
      const model = e.model !== undefined ? this.models.get(e.model) : undefined;
      const isPnp = model?.type === 'pnp' || e.model === 'pnp';
      const isat = params['is'] ?? DEFAULT_IS;
      const nf = params['nf'] ?? 1;
      const nr = params['nr'] ?? 1;
      const vtf = nf * VT;
      const vtr = nr * VT;
      return {
        c: resolveIdx(e.nodes[0]),
        b: resolveIdx(e.nodes[1]),
        e: resolveIdx(e.nodes[2]),
        pol: isPnp ? -1 : 1,
        isat,
        bf: params['bf'] ?? 100,
        br: params['br'] ?? 1,
        vaf: params['vaf'] ?? 0,
        vtf,
        vtr,
        vcrit: diodeVcrit(vtf, isat),
      };
    });

    this.compiledMos = this.mosfets.map((e) => {
      const params = this.paramsOf(e);
      const model = e.model !== undefined ? this.models.get(e.model) : undefined;
      const isPmos = model?.type === 'pmos' || e.model === 'pmos';
      const pol = isPmos ? -1 : 1;
      const rawVto = params['vto'] ?? (isPmos ? -1 : 1);
      const kp = params['kp'] ?? 1e-3;
      const w = params['w'] ?? 100e-6;
      const l = params['l'] ?? 100e-6;
      return {
        d: resolveIdx(e.nodes[0]),
        g: resolveIdx(e.nodes[1]),
        s: resolveIdx(e.nodes[2]),
        b: resolveIdx(e.nodes[3]),
        pol,
        vto0: pol * rawVto,
        beta: kp * (w / l),
        lam: params['lambda'] ?? 0,
        gamma: Math.max(0, params['gamma'] ?? 0),
        phi: Math.max(0.1, params['phi'] ?? 0.6),
      };
    });

    this.compiledLinear = [];
    for (const e of this.elements) {
      if (e.kind === 'D' || e.kind === 'Q' || e.kind === 'M') continue;
      const i = resolveIdx(e.nodes[0]);
      const j = resolveIdx(e.nodes[1]);
      const ci = e.ctrlNodes ? resolveIdx(e.ctrlNodes[0]) : -1;
      const cmi = e.ctrlNodes ? resolveIdx(e.ctrlNodes[1]) : -1;
      const capIdx = e.kind === 'C' ? (this.capIdx.get(e) ?? -1) : -1;
      const indIdx = e.kind === 'L' ? (this.indIdx.get(e) ?? -1) : -1;
      const icVcap = e.kind === 'C'
        ? (e.params['ic'] !== undefined ? e.params['ic'] : (this.icVoltage(e.nodes[0]!) - this.icVoltage(e.nodes[1]!)))
        : 0;
      const icIind = e.kind === 'L' ? (this.ic.inductorCurrents.get(e.name) ?? e.params['ic'] ?? 0) : 0;
      this.compiledLinear.push({
        e,
        kind: e.kind,
        i,
        j,
        ci,
        cmi,
        value: e.value,
        capIdx,
        indIdx,
        icVcap,
        icIind,
      });
    }
  }

  dispose(): void {
    if (!this.ownsSolvers) return;
    this.realCache?.solver.dispose();
    this.realCache = undefined;
    this.complexCache?.dispose();
    this.complexCache = undefined;
    this.complexSymbolic = undefined;
    this.complexSymbolicBroken = false;
  }

  /**
   * Branch rows for one assembly mode.
   *
   * - `dc` / `tran`: voltage sources, VCVS/CCVS and inductors (L is a 0 V branch
   *   in DC, an integrator branch in transient).
   * - `ac`: complex MNA — inductors are stamped as admittances, no branch.
   * - `init`: UIC initial-condition solve — capacitors become ideal voltage
   *   sources pinned at their initial voltage (0 V), inductors are open (0 A).
   */
  private branchList(mode: 'dc' | 'tran' | 'ac' | 'init'): NativeElement[] {
    let cached = this.branchesCache.get(mode);
    if (!cached) {
      cached = this.elements.filter((e) => {
        if (e.kind === 'V' || e.kind === 'E' || e.kind === 'H') return true;
        if (mode === 'init') return e.kind === 'C';
        return e.kind === 'L' && mode !== 'ac';
      });
      this.branchesCache.set(mode, cached);
    }
    return cached;
  }

  private branchIdxMap(mode: 'dc' | 'tran' | 'ac' | 'init'): Map<string, number> {
    let cached = this.bidxCache.get(mode);
    if (!cached) {
      const branches = this.branchList(mode);
      cached = new Map<string, number>();
      const n = this.nodes.length;
      for (let i = 0; i < branches.length; i++) cached.set(branches[i]!.name, n + i);
      this.bidxCache.set(mode, cached);
    }
    return cached;
  }

  private nodeIndex(name: string): number | null {
    if (name === '') return null;
    const i = this.index.get(name);
    return i === undefined ? null : i;
  }

  private nodeVoltage(v: Float64Array, name: string): number {
    if (name === '') return 0;
    const i = this.index.get(name);
    return i === undefined ? 0 : v[i]!;
  }

  /** `.ic v(node)=x` 指定的节点电压（未指定/地为 0）。 */
  private icVoltage(name: string): number {
    if (name === '') return 0;
    return this.ic.nodeVoltages.get(name) ?? 0;
  }

  private paramsOf(e: NativeElement): Record<string, number> {
    const model = e.model ? this.models.get(e.model) : undefined;
    return { ...(model?.params ?? {}), ...e.params };
  }

  /** Time-domain value of a V/I source (DC value when no waveform is attached). */
  private sourceAt(e: NativeElement, t: number): number {
    const s = e.source;
    if (!s) return e.value;
    if (s.kind === 'pulse') {
      if (t < s.td) return s.v1;
      const tr = s.tr > 0 ? s.tr : this.tranDefaultEdge;
      const tf = s.tf > 0 ? s.tf : this.tranDefaultEdge;
      let tt = t - s.td;
      if (Number.isFinite(s.per) && s.per > 0) tt %= s.per;
      if (tr > 0 && tt < tr) return s.v1 + (s.v2 - s.v1) * (tt / tr);
      if (tt < tr + s.pw) return s.v2;
      if (tf > 0 && tt < tr + s.pw + tf) return s.v2 + (s.v1 - s.v2) * ((tt - tr - s.pw) / tf);
      return s.v1;
    }
    if (s.kind === 'sin') {
      const phase = s.phase * Math.PI / 180;
      if (t < s.td) return s.vo + s.va * Math.sin(phase);
      const dt = t - s.td;
      return s.vo + s.va * Math.exp(-s.theta * dt) * Math.sin(2 * Math.PI * s.freq * dt + phase);
    }
    const points = s.points;
    if (points.length === 0) return e.value;
    if (t <= points[0]![0]) return points[0]![1];
    for (let i = 1; i < points.length; i++) {
      const [t1, v1] = points[i]!;
      if (t <= t1) {
        const [t0, v0] = points[i - 1]!;
        const span = t1 - t0;
        return span <= 0 ? v1 : v0 + (v1 - v0) * ((t - t0) / span);
      }
    }
    return points[points.length - 1]![1];
  }

  private static limit(next: number, prev: number, step = 0.2): number {
    return prev + Math.max(-step, Math.min(step, next - prev));
  }

  // ---- dense zero-allocation assembly helpers (N <= denseFastThreshold) ----

  private buildDenseLinearBase(
    mode: 'dc' | 'tran' | 'init',
    size: number,
    dt: number,
    method: 'be' | 'trap',
    indRser = 0,
  ): { baseA: Float64Array; bidx: Map<string, number> } {
    const baseA = new Float64Array(size * size);
    const bidx = this.branchIdxMap(mode);
    const addG = (ii: number, jj: number, y: number): void => {
      if (ii >= 0) baseA[ii * size + ii]! += y;
      if (jj >= 0) baseA[jj * size + jj]! += y;
      if (ii >= 0 && jj >= 0) {
        baseA[ii * size + jj]! -= y;
        baseA[jj * size + ii]! -= y;
      }
    };
    const addBranch = (pi: number, mi: number, k: number): void => {
      if (pi >= 0) {
        baseA[pi * size + k]! += 1;
        baseA[k * size + pi]! += 1;
      }
      if (mi >= 0) {
        baseA[mi * size + k]! -= 1;
        baseA[k * size + mi]! -= 1;
      }
    };
    for (let idx = 0; idx < this.compiledLinear.length; idx++) {
      const item = this.compiledLinear[idx]!;
      const { kind, i, j, value, e } = item;
      switch (kind) {
        case 'R':
          addG(i, j, 1 / (value === 0 ? 1e-6 : value));
          break;
        case 'C':
          if (mode === 'init') {
            const k = bidx.get(e.name);
            if (k === undefined) throw new Error(`capacitor ${e.name} has no initial-condition row`);
            addBranch(i, j, k);
          } else if (mode === 'tran') {
            if (!(dt > 0)) throw new Error('transient step dt must be positive');
            addG(i, j, (method === 'trap' ? 2 : 1) * value / dt);
          }
          break;
        case 'L':
          if (mode === 'init') break;
          {
            const k = bidx.get(e.name);
            if (k === undefined) throw new Error(`inductor ${e.name} has no branch row`);
            addBranch(i, j, k);
            if (mode === 'tran') {
              baseA[k * size + k]! -= (method === 'trap' ? 2 : 1) * value / dt;
            } else if (mode === 'dc' && indRser > 0) {
              baseA[k * size + k]! -= indRser;
            }
          }
          break;
        case 'V':
          addBranch(i, j, bidx.get(e.name)!);
          break;
        case 'E': {
          const k = bidx.get(e.name)!;
          addBranch(i, j, k);
          if (item.ci >= 0) baseA[k * size + item.ci]! -= value;
          if (item.cmi >= 0) baseA[k * size + item.cmi]! += value;
          break;
        }
        case 'G': {
          const { ci, cmi } = item;
          if (i >= 0) {
            if (ci >= 0) baseA[i * size + ci]! += value;
            if (cmi >= 0) baseA[i * size + cmi]! -= value;
          }
          if (j >= 0) {
            if (ci >= 0) baseA[j * size + ci]! -= value;
            if (cmi >= 0) baseA[j * size + cmi]! += value;
          }
          break;
        }
        case 'F': {
          const kv = bidx.get(e.ctrlSrc!);
          if (kv === undefined) throw new Error(`F source ${e.name} references ${e.ctrlSrc}, which has no branch row`);
          if (i >= 0) baseA[i * size + kv]! += value;
          if (j >= 0) baseA[j * size + kv]! -= value;
          break;
        }
        case 'H': {
          const k = bidx.get(e.name)!;
          const kv = bidx.get(e.ctrlSrc!);
          if (kv === undefined) throw new Error(`H source ${e.name} references ${e.ctrlSrc}, which has no branch row`);
          addBranch(i, j, k);
          baseA[k * size + kv]! -= value;
          break;
        }
      }
    }
    return { baseA, bidx };
  }

  /**
   * Build the time-step-invariant linear matrix for transient adaptive stepping
   * (R/V/E/G/F/H + inductor ±1 branch stamps, excluding 1/dt terms of C and L).
   */
  private buildDenseStaticTranBase(size: number): {
    staticBaseA: Float64Array;
    bidx: Map<string, number>;
    capStamps: Array<{ i: number; j: number; val: number }>;
    indDiagStamps: Array<{ k: number; val: number }>;
  } {
    const staticBaseA = new Float64Array(size * size);
    const bidx = this.branchIdxMap('tran');
    const capStamps: Array<{ i: number; j: number; val: number }> = [];
    const indDiagStamps: Array<{ k: number; val: number }> = [];
    const addG = (ii: number, jj: number, y: number): void => {
      if (ii >= 0) staticBaseA[ii * size + ii]! += y;
      if (jj >= 0) staticBaseA[jj * size + jj]! += y;
      if (ii >= 0 && jj >= 0) {
        staticBaseA[ii * size + jj]! -= y;
        staticBaseA[jj * size + ii]! -= y;
      }
    };
    const addBranch = (pi: number, mi: number, k: number): void => {
      if (pi >= 0) {
        staticBaseA[pi * size + k]! += 1;
        staticBaseA[k * size + pi]! += 1;
      }
      if (mi >= 0) {
        staticBaseA[mi * size + k]! -= 1;
        staticBaseA[k * size + mi]! -= 1;
      }
    };
    for (let idx = 0; idx < this.compiledLinear.length; idx++) {
      const item = this.compiledLinear[idx]!;
      const { kind, i, j, value, e } = item;
      switch (kind) {
        case 'R':
                    addG(i, j, 1 / (value === 0 ? 1e-6 : value));
          break;
        case 'C':
          capStamps.push({ i, j, val: value });
          break;
        case 'L': {
          const k = bidx.get(e.name);
          if (k === undefined) throw new Error(`inductor ${e.name} has no branch row`);
          addBranch(i, j, k);
          indDiagStamps.push({ k, val: value });
          break;
        }
        case 'V':
          addBranch(i, j, bidx.get(e.name)!);
          break;
        case 'E': {
          const k = bidx.get(e.name)!;
          addBranch(i, j, k);
          if (item.ci >= 0) staticBaseA[k * size + item.ci]! -= value;
          if (item.cmi >= 0) staticBaseA[k * size + item.cmi]! += value;
          break;
        }
        case 'G': {
          const { ci, cmi } = item;
          if (i >= 0) {
            if (ci >= 0) staticBaseA[i * size + ci]! += value;
            if (cmi >= 0) staticBaseA[i * size + cmi]! -= value;
          }
          if (j >= 0) {
            if (ci >= 0) staticBaseA[j * size + ci]! -= value;
            if (cmi >= 0) staticBaseA[j * size + cmi]! += value;
          }
          break;
        }
        case 'F': {
          const kv = bidx.get(e.ctrlSrc!);
          if (kv === undefined) throw new Error(`F source ${e.name} references ${e.ctrlSrc}, which has no branch row`);
          if (i >= 0) staticBaseA[i * size + kv]! += value;
          if (j >= 0) staticBaseA[j * size + kv]! -= value;
          break;
        }
        case 'H': {
          const k = bidx.get(e.name)!;
          const kv = bidx.get(e.ctrlSrc!);
          if (kv === undefined) throw new Error(`H source ${e.name} references ${e.ctrlSrc}, which has no branch row`);
          addBranch(i, j, k);
          staticBaseA[k * size + kv]! -= value;
          break;
        }
      }
    }
    return { staticBaseA, bidx, capStamps, indDiagStamps };
  }

  /** Collect sorted unique breakpoint timestamps from PULSE/PWL sources in (0, tstop). */
  private collectBreakpoints(tstop: number): {
    points: Float64Array;
    minPulsePeriod: number;
    maxSinFreq: number;
  } {
    const raw: number[] = [];
    let minPulsePeriod = Infinity;
    let maxSinFreq = 0;
    for (const e of this.elements) {
      if (e.kind !== 'V' && e.kind !== 'I') continue;
      const src = e.source;
      if (!src) continue;
      if (src.kind === 'pulse') {
        const per = Number.isFinite(src.per) && src.per > 0 ? src.per : tstop * 2;
        if (per < minPulsePeriod) minPulsePeriod = per;
        const maxCycles = Math.min(50_000, Math.ceil((tstop - src.td) / per) + 1);
        for (let k = 0; k < maxCycles; k++) {
          const t0 = src.td + k * per;
          if (t0 > tstop) break;
          const trEff = src.tr > 0 ? src.tr : this.tranDefaultEdge;
          const tfEff = src.tf > 0 ? src.tf : this.tranDefaultEdge;
          const t1 = t0 + trEff;
          const t2 = t1 + src.pw;
          const t3 = t2 + tfEff;
          if (t0 > 0 && t0 < tstop) raw.push(t0);
          if (t1 > 0 && t1 < tstop) raw.push(t1);
          if (t2 > 0 && t2 < tstop) raw.push(t2);
          if (t3 > 0 && t3 < tstop) raw.push(t3);
        }
      } else if (src.kind === 'pwl') {
        for (const [tp] of src.points) {
          if (tp > 0 && tp < tstop) raw.push(tp);
        }
      } else if (src.kind === 'sin') {
        if (src.freq > maxSinFreq) maxSinFreq = src.freq;
      }
    }
    raw.sort((a, b) => a - b);
    const dedup: number[] = [];
    const eps = Math.max(tstop * 1e-13, 1e-16);
    for (let i = 0; i < raw.length; i++) {
      const t = raw[i]!;
      if (dedup.length === 0 || t - dedup[dedup.length - 1]! > eps) dedup.push(t);
    }
    return { points: Float64Array.from(dedup), minPulsePeriod, maxSinFreq };
  }

  private getRhsPlan(mode: 'dc' | 'tran' | 'init', bidx: Map<string, number>, n: number) {
    let plan = this.rhsPlanCache.get(mode);
    if (!plan) {
      plan = [];
      for (let idx = 0; idx < this.compiledLinear.length; idx++) {
        const item = this.compiledLinear[idx]!;
        const kind = item.kind;
        if (kind !== 'I' && kind !== 'V' && kind !== 'C' && kind !== 'L') continue;
        if (mode === 'dc' && (kind === 'C' || kind === 'L')) continue;
        const branchRow = (kind === 'V' || (kind === 'C' && mode === 'init') || (kind === 'L' && mode === 'tran'))
          ? (bidx.get(item.e.name) ?? -1)
          : -1;
        plan.push({ item, branchRow, indBranchOffset: branchRow >= n ? branchRow - n : -1 });
      }
      this.rhsPlanCache.set(mode, plan);
    }
    return plan;
  }

  private fillDenseLinearRhs(
    mode: 'dc' | 'tran' | 'init',
    z: Float64Array,
    bidx: Map<string, number>,
    n: number,
    dt: number,
    method: 'be' | 'trap',
    time: number,
    stateV?: Float64Array,
    stateI?: Float64Array,
    stateIc?: Float64Array,
    stateVl?: Float64Array,
    sourceOverride?: { name: string; value: number },
    sourceScale?: number,
  ): void {
    z.fill(0);
    const plan = this.getRhsPlan(mode, bidx, n);
    const isTrap = method === 'trap';
    const invDt = dt > 0 ? 1 / dt : 0;
    const scaleTrap = isTrap ? 2 * invDt : invDt;
    for (let idx = 0; idx < plan.length; idx++) {
      const entry = plan[idx]!;
      const item = entry.item;
      const { kind, i, j, value, e } = item;
      if (kind === 'V') {
        const raw = sourceOverride?.name === e.name
          ? sourceOverride.value
          : mode === 'dc'
            ? value
            : this.sourceAt(e, time);
        z[entry.branchRow]! += sourceScale !== undefined ? raw * sourceScale : raw;
      } else if (kind === 'C') {
        if (mode === 'init') {
          z[entry.branchRow]! += item.icVcap;
        } else if (stateV) {
          const y = scaleTrap * value;
          const vprev = (i >= 0 ? stateV[i]! : 0) - (j >= 0 ? stateV[j]! : 0);
          const iprev = isTrap && stateIc ? stateIc[item.capIdx]! : 0;
          const cur = -(y * vprev + iprev);
          if (i >= 0) z[i]! -= cur;
          if (j >= 0) z[j]! += cur;
        }
      } else if (kind === 'L') {
        if (mode === 'init') {
          if (item.icIind !== 0) {
            if (i >= 0) z[i]! -= item.icIind;
            if (j >= 0) z[j]! += item.icIind;
          }
        } else if (stateI) {
          const iprev = stateI[entry.indBranchOffset]!;
          if (isTrap) {
            z[entry.branchRow]! += -(2 * value * invDt) * iprev - (stateVl ? stateVl[item.indIdx]! : 0);
          } else {
            z[entry.branchRow]! += -(value * invDt) * iprev;
          }
        }
      } else {
        // kind === 'I'
        const raw = sourceOverride?.name === e.name
          ? sourceOverride.value
          : mode === 'dc'
            ? value
            : this.sourceAt(e, time);
        const v = sourceScale !== undefined ? raw * sourceScale : raw;
        if (i >= 0) z[i]! -= v;
        if (j >= 0) z[j]! += v;
      }
    }
  }

  private stampNonlinearDense(
    A: Float64Array,
    z: Float64Array,
    size: number,
    n: number,
    vd: Float64Array,
    vb: Float64Array,
    vm: Float64Array,
    gmin: number,
    dt = 0,
    prevVd?: Float64Array,
  ): void {
    const diodes = this.compiledDiodes;
    for (let d = 0; d < diodes.length; d++) {
      const dev = diodes[d]!;
      const vdi = vd[d]!;
      const nvt = dev.nvt;
      const arg = vdi / nvt;
      let ex: number;
      let dex: number;
      if (arg > 80) {
        const e80 = Math.exp(80);
        ex = e80 * (1 + arg - 80);
        dex = e80;
      } else if (arg < -80) {
        ex = Math.exp(-80);
        dex = ex;
      } else {
        ex = Math.exp(arg);
        dex = ex;
      }
      const idFwd = dev.isat * (ex - 1);
      const gdFwd = (dev.isat / nvt) * dex;
      let idd = idFwd + 1e-12 * vdi;
      let gd = gdFwd + 1e-12;
      if (dev.bv > 0) {
        let bvArg = -(vdi + dev.bv) / nvt;
        if (bvArg > 60) bvArg = 60;
        else if (bvArg < -60) bvArg = -60;
        const ib = dev.ibv * Math.exp(bvArg);
        idd -= ib;
        gd += ib / nvt;
      }
      if (dt > 0 && prevVd !== undefined && dev.hasCap) {
        const vPrev = prevVd[d]!;
        const pArg = vPrev / nvt;
        const pEx = pArg > 80 ? Math.exp(80) * (1 + pArg - 80) : pArg < -80 ? Math.exp(-80) : Math.exp(pArg);
        const nowQC = diodeChargeAndCap(dev, vdi, idFwd, gdFwd);
        const prevQC = diodeChargeAndCap(dev, vPrev, dev.isat * (pEx - 1), 0);
        idd += (nowQC.q - prevQC.q) / dt;
        gd += nowQC.cap / dt;
      }
      const a = dev.a;
      const c = dev.c;
      const ieq = idd - gd * vdi;
      if (a >= 0) {
        A[a * size + a]! += gd;
        z[a]! -= ieq;
      }
      if (c >= 0) {
        A[c * size + c]! += gd;
        z[c]! += ieq;
      }
      if (a >= 0 && c >= 0) {
        A[a * size + c]! -= gd;
        A[c * size + a]! -= gd;
      }
    }

    const bjts = this.compiledBjts;
    for (let q = 0; q < bjts.length; q++) {
      const dev = bjts[q]!;
      const vbe = vb[2 * q]!;
      const vbc = vb[2 * q + 1]!;
      let eb = vbe / dev.vtf;
      if (eb > 40) eb = 40;
      else if (eb < -50) eb = -50;
      let ec = vbc / dev.vtr;
      if (ec > 40) ec = 40;
      else if (ec < -50) ec = -50;
      const exb = Math.exp(eb);
      const exc = Math.exp(ec);
      const isat = dev.isat;
      const gbe = (isat / dev.bf / dev.vtf) * exb + 1e-12;
      const gbc = (isat / dev.br / dev.vtr) * exc + 1e-12;
      const earlyRaw = dev.vaf > 0 ? 1 - vbc / dev.vaf : 1;
      const earlyFactor = earlyRaw > 0.1 ? earlyRaw : 0.1;
      const dEarlyDvbc = dev.vaf > 0 && earlyRaw > 0.1 ? -1 / dev.vaf : 0;
      const iBaseCe = isat * (exb - exc);
      const iCe = iBaseCe * earlyFactor;
      const gm = (isat / dev.vtf) * exb * earlyFactor;
      const gmr = (isat / dev.vtr) * exc * earlyFactor - iBaseCe * dEarlyDvbc;
      const pol = dev.pol;
      const ieqBe = pol * ((isat / dev.bf) * (exb - 1) + 1e-12 * vbe - gbe * vbe);
      const ieqBc = pol * ((isat / dev.br) * (exc - 1) + 1e-12 * vbc - gbc * vbc);
      const ieqCe = pol * (iCe - gm * vbe + gmr * vbc);

      const c = dev.c;
      const b = dev.b;
      const e = dev.e;
      if (b >= 0) {
        A[b * size + b]! += gbe + gbc;
        z[b]! -= ieqBe + ieqBc;
      }
      if (e >= 0) {
        A[e * size + e]! += gbe;
        z[e]! += ieqBe + ieqCe;
      }
      if (c >= 0) {
        A[c * size + c]! += gbc;
        z[c]! += ieqBc - ieqCe;
      }
      if (b >= 0 && e >= 0) {
        A[b * size + e]! -= gbe;
        A[e * size + b]! -= gbe;
      }
      if (b >= 0 && c >= 0) {
        A[b * size + c]! -= gbc;
        A[c * size + b]! -= gbc;
      }
      const gmNet = gm - gmr;
      if (c >= 0) {
        if (b >= 0) A[c * size + b]! += gmNet;
        if (e >= 0) A[c * size + e]! -= gm;
        A[c * size + c]! += gmr;
      }
      if (e >= 0) {
        if (b >= 0) A[e * size + b]! -= gmNet;
        A[e * size + e]! += gm;
        if (c >= 0) A[e * size + c]! -= gmr;
      }
    }

    const mos = this.compiledMos;
    for (let m = 0; m < mos.length; m++) {
      const dev = mos[m]!;
      const vgs = vm[3 * m]!;
      const vds = vm[3 * m + 1]!;
      const vsb = vm[3 * m + 2]!;
      const { idd, gm, gds, gmb } = evalMosLevel1(dev, vgs, vds, vsb);
      const d = dev.d;
      const g = dev.g;
      const s = dev.s;
      const b = dev.b;
      const ieq = dev.pol * (idd - gm * vgs - gds * vds + gmb * vsb);
      if (d >= 0) {
        z[d]! -= ieq;
        A[d * size + d]! += gds;
        if (g >= 0) A[d * size + g]! += gm;
        if (b >= 0) A[d * size + b]! += gmb;
        if (s >= 0) A[d * size + s]! -= gm + gds + gmb;
      }
      if (s >= 0) {
        z[s]! += ieq;
        A[s * size + s]! += gm + gds + gmb;
        if (g >= 0) A[s * size + g]! -= gm;
        if (b >= 0) A[s * size + b]! -= gmb;
        if (d >= 0) A[s * size + d]! -= gds;
      }
    }

    if (gmin > 0) {
      for (let ni = 0; ni < n; ni++) A[ni * size + ni]! += gmin;
    }
  }

  /** Update nonlinear junction/terminal states with SPICE3 pnjlim/fetlim and return max |delta|. */
  private updateNonlinearState(
    v: Float64Array,
    curVd: Float64Array,
    curVb: Float64Array,
    curVm: Float64Array,
    nextVd: Float64Array,
    nextVb: Float64Array,
    nextVm: Float64Array,
    conservativeBjt = false,
  ): number {
    let delta = 0;
    const diodes = this.compiledDiodes;
    for (let d = 0; d < diodes.length; d++) {
      const dev = diodes[d]!;
      const raw = (dev.a >= 0 ? v[dev.a]! : 0) - (dev.c >= 0 ? v[dev.c]! : 0);
      const prev = curVd[d]!;
      let lim = limitDiode(raw, prev, dev.nvt, dev.vcrit, dev.bv, dev.vcritBv);
      if (conservativeBjt) lim = NativeCircuit.limit(lim, prev, 0.2);
      nextVd[d] = lim;
      const diff = Math.abs(lim - prev);
      if (diff > delta) delta = diff;
    }
    const bjts = this.compiledBjts;
    for (let q = 0; q < bjts.length; q++) {
      const dev = bjts[q]!;
      const vbVal = dev.b >= 0 ? v[dev.b]! : 0;
      const rawBe = dev.pol * (vbVal - (dev.e >= 0 ? v[dev.e]! : 0));
      const rawBc = dev.pol * (vbVal - (dev.c >= 0 ? v[dev.c]! : 0));
      const prevBe = curVb[2 * q]!;
      const prevBc = curVb[2 * q + 1]!;
      let limBe = pnjlim(rawBe, prevBe, dev.vtf, dev.vcrit);
      let limBc = pnjlim(rawBc, prevBc, dev.vtr, dev.vcrit);
      if (conservativeBjt) {
        limBe = NativeCircuit.limit(limBe, prevBe, 0.12);
        limBc = NativeCircuit.limit(limBc, prevBc, 0.12);
      }
      nextVb[2 * q] = limBe;
      nextVb[2 * q + 1] = limBc;
      const d1 = Math.abs(limBe - prevBe);
      const d2 = Math.abs(limBc - prevBc);
      if (d1 > delta) delta = d1;
      if (d2 > delta) delta = d2;
    }
    const mos = this.compiledMos;
    for (let m = 0; m < mos.length; m++) {
      const dev = mos[m]!;
      const vsVal = dev.s >= 0 ? v[dev.s]! : 0;
      const rawGs = dev.pol * ((dev.g >= 0 ? v[dev.g]! : 0) - vsVal);
      const rawDs = dev.pol * ((dev.d >= 0 ? v[dev.d]! : 0) - vsVal);
      const rawSb = dev.pol * (vsVal - (dev.b >= 0 ? v[dev.b]! : 0));
      const prevGs = curVm[3 * m]!;
      const prevDs = curVm[3 * m + 1]!;
      const prevSb = curVm[3 * m + 2]!;
      const limGs = fetlim(rawGs, prevGs, dev.vto0);
      const limDs = limitVds(rawDs, prevDs);
      const limSb = NativeCircuit.limit(rawSb, prevSb, 1.0);
      nextVm[3 * m] = limGs;
      nextVm[3 * m + 1] = limDs;
      nextVm[3 * m + 2] = limSb;
      const d1 = Math.abs(limGs - prevGs);
      const d2 = Math.abs(limDs - prevDs);
      const d3 = dev.gamma > 0 ? Math.abs(limSb - prevSb) : 0;
      if (d1 > delta) delta = d1;
      if (d2 > delta) delta = d2;
      if (d3 > delta) delta = d3;
    }
    return delta;
  }

  // ---- real assembly (DC / transient) -------------------------------------

  private assembleReal(
    mode: 'dc' | 'tran' | 'init',
    o: {
      dt?: number;
      method?: 'be' | 'trap';
      stateV?: Float64Array;
      stateI?: Float64Array;
      stateIc?: Float64Array;
      stateVl?: Float64Array;
      vd?: Float64Array;
      prevVd?: Float64Array;
      vb?: Float64Array;
      vm?: Float64Array;
      sourceOverride?: { name: string; value: number };
      time?: number;
      /** Optional diagonal conductance to ground (used by Gmin stepping). */
      gmin?: number;
      /** Optional independent-source scale factor in [0, 1] (used by Source stepping). */
      sourceScale?: number;
      /** Optional tiny DC series resistance on inductors to regularize parallel inductor loops. */
      indRser?: number;
    } = {},
  ): { A: RealCscBuilder; z: Float64Array } {
    const n = this.nodes.length;
    const branches = this.branchList(mode);
    this.lastBranches = branches;
    const bidx = new Map<string, number>();
    branches.forEach((e, i) => bidx.set(e.name, n + i));
    const size = n + branches.length;
    const A = new RealCscBuilder(size);
    const z = new Float64Array(size);

    const g = (i: string, j: string, y: number): void => {
      const ii = this.nodeIndex(i);
      const jj = this.nodeIndex(j);
      if (ii !== null) A.add(ii, ii, y);
      if (jj !== null) A.add(jj, jj, y);
      if (ii !== null && jj !== null) {
        A.add(ii, jj, -y);
        A.add(jj, ii, -y);
      }
    };
    const cur = (i: string, j: string, value: number): void => {
      const ii = this.nodeIndex(i);
      const jj = this.nodeIndex(j);
      if (ii !== null) z[ii]! -= value;
      if (jj !== null) z[jj]! += value;
    };
    const branch = (p: string, m: string, k: number, rhs: number): void => {
      const pi = this.nodeIndex(p);
      const mi = this.nodeIndex(m);
      if (pi !== null) {
        A.add(pi, k, 1);
        A.add(k, pi, 1);
      }
      if (mi !== null) {
        A.add(mi, k, -1);
        A.add(k, mi, -1);
      }
      z[k]! += rhs;
    };
    const vccs = (op: string, om: string, cp: string, cm: string, gm: number): void => {
      const oi = this.nodeIndex(op);
      const omi = this.nodeIndex(om);
      const ci = this.nodeIndex(cp);
      const cmi = this.nodeIndex(cm);
      if (oi !== null) {
        if (ci !== null) A.add(oi, ci, gm);
        if (cmi !== null) A.add(oi, cmi, -gm);
      }
      if (omi !== null) {
        if (ci !== null) A.add(omi, ci, -gm);
        if (cmi !== null) A.add(omi, cmi, gm);
      }
    };

    const dt = o.dt ?? 0;
    const method = o.method ?? 'be';
    const stateV = o.stateV;
    const stateI = o.stateI;

    for (const e of this.elements) {
      if (e.kind === 'D' || e.kind === 'Q' || e.kind === 'M') continue;
      const [i, j] = e.nodes as [string, string];
      switch (e.kind) {
        case 'R':
          g(i, j, 1 / (e.value === 0 ? 1e-6 : e.value));
          break;
        case 'I': {
          const rawI = o.sourceOverride?.name === e.name
            ? o.sourceOverride.value
            : mode === 'dc'
              ? e.value
              : this.sourceAt(e, o.time ?? 0);
          cur(i, j, o.sourceScale !== undefined ? rawI * o.sourceScale : rawI);
          break;
        }
        case 'C':
          if (mode === 'init') {
            // UIC 一致性初值：电容 = 按 `.ic v(node)=x` 的电压差钉住的理想电压源
            // （未指定的节点按 0 V；无 `.ic` 时即原来的 0 V 初值）。
            const k = bidx.get(e.name);
            if (k === undefined) throw new Error(`capacitor ${e.name} has no initial-condition row`);
            const vcap = e.params['ic'] !== undefined ? e.params['ic'] : (this.icVoltage(i) - this.icVoltage(j));
            branch(i, j, k, vcap);
          } else if (mode === 'tran') {
            if (!(dt > 0)) throw new Error('transient step dt must be positive');
            const y = (method === 'trap' ? 2 : 1) * e.value / dt;
            const vprev = (stateV ? this.nodeVoltage(stateV, i) : 0) - (stateV ? this.nodeVoltage(stateV, j) : 0);
            const iprev = method === 'trap' ? (o.stateIc?.[this.capIdx.get(e)!] ?? 0) : 0;
            g(i, j, y);
            cur(i, j, -(y * vprev + iprev));
          }
          break;
        case 'L': {
          // UIC：电感初电流来自 `.ic i(L)=y`，以电流源形式进入初始状态求解
          // （正方向 = 首节点→第二节点，与 MNA 支路电流一致）；无 `.ic` 时 0 A
          // 等效开路。
          if (mode === 'init') {
            const icCurrent = this.ic.inductorCurrents.get(e.name) ?? e.params['ic'];
            if (icCurrent !== undefined && icCurrent !== 0) cur(i, j, icCurrent);
            break;
          }
          const k = bidx.get(e.name);
          if (k === undefined) throw new Error(`inductor ${e.name} has no branch row`);
          if (mode === 'dc') {
            branch(i, j, k, 0);
            if (o.indRser !== undefined && o.indRser > 0) A.add(k, k, -o.indRser);
          } else if (method === 'trap') {
            const iprev = stateI?.[k - n] ?? 0;
            const vprev = o.stateVl?.[this.indIdx.get(e)!] ?? 0;
            branch(i, j, k, -(2 * e.value / dt) * iprev - vprev);
            A.add(k, k, -2 * e.value / dt);
          } else {
            const iprev = stateI?.[k - n] ?? 0;
            branch(i, j, k, -(e.value / dt) * iprev);
            A.add(k, k, -e.value / dt);
          }
          break;
        }
        case 'V': {
          const k = bidx.get(e.name)!;
          const rawV = o.sourceOverride?.name === e.name
            ? o.sourceOverride.value
            : mode === 'dc'
              ? e.value
              : this.sourceAt(e, o.time ?? 0);
          branch(i, j, k, o.sourceScale !== undefined ? rawV * o.sourceScale : rawV);
          break;
        }
        case 'E': {
          const k = bidx.get(e.name)!;
          branch(i, j, k, 0);
          const [cp, cm] = e.ctrlNodes!;
          const ci = this.nodeIndex(cp);
          const cmi = this.nodeIndex(cm);
          if (ci !== null) A.add(k, ci, -e.value);
          if (cmi !== null) A.add(k, cmi, e.value);
          break;
        }
        case 'G': {
          const [cp, cm] = e.ctrlNodes!;
          vccs(i, j, cp, cm, e.value);
          break;
        }
        case 'F': {
          const kv = bidx.get(e.ctrlSrc!);
          if (kv === undefined) throw new Error(`F source ${e.name} references ${e.ctrlSrc}, which has no branch row`);
          const ii = this.nodeIndex(i);
          const jj = this.nodeIndex(j);
          if (ii !== null) A.add(ii, kv, e.value);
          if (jj !== null) A.add(jj, kv, -e.value);
          break;
        }
        case 'H': {
          const k = bidx.get(e.name)!;
          const kv = bidx.get(e.ctrlSrc!);
          if (kv === undefined) throw new Error(`H source ${e.name} references ${e.ctrlSrc}, which has no branch row`);
          branch(i, j, k, 0);
          A.add(k, kv, -e.value);
          break;
        }
      }
    }

    // Nonlinear devices (linearized around the state passed in).
    if (mode === 'dc' || mode === 'tran' || mode === 'init') {
      const dtTran = mode === 'tran' ? (o.dt ?? 0) : 0;
      for (let d = 0; d < this.diodes.length; d++) {
        const e = this.diodes[d]!;
        const dev = this.compiledDiodes[d]!;
        const [i, j] = e.nodes as [string, string];
        const vdi = o.vd?.[d] ?? 0;
        const nvt = dev.nvt;
        const arg = vdi / nvt;
        const ex = arg > 80 ? Math.exp(80) * (1 + arg - 80) : arg < -80 ? Math.exp(-80) : Math.exp(arg);
        const dex = arg > 80 ? Math.exp(80) : arg < -80 ? Math.exp(-80) : ex;
        const idFwd = dev.isat * (ex - 1);
        const gdFwd = (dev.isat / nvt) * dex;
        let idd = idFwd + 1e-12 * vdi;
        let gd = gdFwd + 1e-12;
        if (dev.bv > 0) {
          const eb = Math.exp(Math.max(Math.min(-(vdi + dev.bv) / nvt, 60), -60));
          const ib = dev.ibv * eb;
          idd -= ib;
          gd += ib / nvt;
        }
        if (dtTran > 0 && o.prevVd !== undefined && dev.hasCap) {
          const vPrev = o.prevVd[d]!;
          const pArg = vPrev / nvt;
          const pEx = pArg > 80 ? Math.exp(80) * (1 + pArg - 80) : pArg < -80 ? Math.exp(-80) : Math.exp(pArg);
          const nowQC = diodeChargeAndCap(dev, vdi, idFwd, gdFwd);
          const prevQC = diodeChargeAndCap(dev, vPrev, dev.isat * (pEx - 1), 0);
          idd += (nowQC.q - prevQC.q) / dtTran;
          gd += nowQC.cap / dtTran;
        }
        g(i, j, gd);
        cur(i, j, idd - gd * vdi);
      }

      for (let q = 0; q < this.bjts.length; q++) {
        const e = this.bjts[q]!;
        const dev = this.compiledBjts[q]!;
        const [c, b, em] = e.nodes as [string, string, string];
        const vbe = o.vb?.[2 * q] ?? 0;
        const vbc = o.vb?.[2 * q + 1] ?? 0;
        const exb = Math.exp(Math.max(Math.min(vbe / dev.vtf, 40), -50));
        const exc = Math.exp(Math.max(Math.min(vbc / dev.vtr, 40), -50));
        const gbe = (dev.isat / dev.bf / dev.vtf) * exb + 1e-12;
        const gbc = (dev.isat / dev.br / dev.vtr) * exc + 1e-12;
        const earlyRaw = dev.vaf > 0 ? 1 - vbc / dev.vaf : 1;
        const earlyFactor = earlyRaw > 0.1 ? earlyRaw : 0.1;
        const dEarlyDvbc = dev.vaf > 0 && earlyRaw > 0.1 ? -1 / dev.vaf : 0;
        const iBaseCe = dev.isat * (exb - exc);
        const iCe = iBaseCe * earlyFactor;
        const gm = (dev.isat / dev.vtf) * exb * earlyFactor;
        const gmr = (dev.isat / dev.vtr) * exc * earlyFactor - iBaseCe * dEarlyDvbc;
        const pol = dev.pol;
        g(b, em, gbe);
        cur(b, em, pol * ((dev.isat / dev.bf) * (exb - 1) + 1e-12 * vbe - gbe * vbe));
        g(b, c, gbc);
        cur(b, c, pol * ((dev.isat / dev.br) * (exc - 1) + 1e-12 * vbc - gbc * vbc));
        cur(c, em, pol * (iCe - gm * vbe + gmr * vbc));
        vccs(c, em, b, em, gm);
        vccs(c, em, b, c, -gmr);
      }

      for (let m = 0; m < this.mosfets.length; m++) {
        const e = this.mosfets[m]!;
        const dev = this.compiledMos[m]!;
        const [d, gate, s, bulk] = e.nodes as [string, string, string, string];
        const vgs = o.vm?.[3 * m] ?? 0;
        const vds = o.vm?.[3 * m + 1] ?? 0;
        const vsb = o.vm?.[3 * m + 2] ?? 0;
        const { idd, gm, gds, gmb } = evalMosLevel1(dev, vgs, vds, vsb);
        cur(d, s, dev.pol * (idd - gm * vgs - gds * vds + gmb * vsb));
        vccs(d, s, gate, s, gm);
        vccs(d, s, d, s, gds);
        if (gmb !== 0) vccs(d, s, bulk, s, gmb);
      }
    }

    if (o.gmin !== undefined && o.gmin > 0) {
      for (let ni = 0; ni < n; ni++) A.add(ni, ni, o.gmin);
    }

    return { A, z };
  }

  // ---- RHS-only assembly (linear transient fast path) ---------------------

  /**
   * Rebuild only z for a matrix that has not changed since the last
   * factorization. Mirrors the RHS contributions of assembleReal exactly.
   */
  private assembleRhsReal(
    o: {
      dt: number;
      method: 'be' | 'trap';
      stateV: Float64Array;
      stateI: Float64Array;
      stateIc: Float64Array;
      stateVl: Float64Array;
      time: number;
      /** Flattened resolved node indices, 2 per element (-1 = ground). */
      nodeIdx: Int32Array;
      /** Branch row by element name. */
      bidx: Map<string, number>;
      /** Branch list (same as solveTran's). */
      branches: NativeElement[];
    },
  ): Float64Array {
    const n = this.nodes.length;
    const branches = o.branches;
    this.lastBranches = branches;
    const z = new Float64Array(n + branches.length);
    const dt = o.dt;
    const method = o.method;
    const idx = o.nodeIdx;

    const cur = (ii: number, jj: number, value: number): void => {
      if (ii >= 0) z[ii]! -= value;
      if (jj >= 0) z[jj]! += value;
    };

    for (let ei = 0; ei < this.elements.length; ei++) {
      const e = this.elements[ei]!;
      if (e.kind === 'D' || e.kind === 'Q' || e.kind === 'M') continue;
      const ii = idx[2 * ei]!;
      const jj = idx[2 * ei + 1]!;
      switch (e.kind) {
        case 'I':
          cur(ii, jj, this.sourceAt(e, o.time));
          break;
        case 'V':
          z[o.bidx.get(e.name)!]! = this.sourceAt(e, o.time);
          break;
        case 'C': {
          const y = (method === 'trap' ? 2 : 1) * e.value / dt;
          const vprev = (ii >= 0 ? o.stateV[ii]! : 0) - (jj >= 0 ? o.stateV[jj]! : 0);
          const iprev = method === 'trap' ? (o.stateIc[this.capIdx.get(e)!] ?? 0) : 0;
          cur(ii, jj, -(y * vprev + iprev));
          break;
        }
        case 'L': {
          const k = o.bidx.get(e.name)!;
          const iprev = o.stateI[k - n] ?? 0;
          if (method === 'trap') {
            const vprev = o.stateVl[this.indIdx.get(e)!] ?? 0;
            z[k]! += -(2 * e.value / dt) * iprev - vprev;
          } else {
            z[k]! += -(e.value / dt) * iprev;
          }
          break;
        }
      }
    }
    return z;
  }

  // ---- complex assembly (AC) ---------------------------------------------

  /**
   * Resolve the AC assembly pattern once: node rows, branch rows and control
   * rows. The pattern is invariant for a given circuit — only element values
   * change with frequency — so the per-frequency loop no longer does a Map
   * lookup per element (and no longer rebuilds the branch index map).
   */
  private acAssemblyPlan(): { branches: NativeElement[]; entries: AcPlanEntry[] } {
    if (this.acPlan) return this.acPlan;
    const branches = this.branchList('ac');
    const bidx = new Map<string, number>();
    branches.forEach((e, i) => bidx.set(e.name, this.nodes.length + i));
    const resolve = (name: string): number => {
      if (name === '') return -1;
      const i = this.index.get(name);
      return i === undefined ? -1 : i;
    };
    const entries: AcPlanEntry[] = [];
    for (const e of this.elements) {
      // Nonlinear devices are stamped from their linearized operating point in
      // assembleAc(); they have no frequency-dependent (charge) terms yet.
      if (e.kind === 'D' || e.kind === 'Q' || e.kind === 'M') continue;
      const entry: AcPlanEntry = { e, ii: resolve(e.nodes[0]!), jj: resolve(e.nodes[1]!), ci: -1, cmi: -1, k: -1, kv: -1 };
      if (e.kind === 'E' || e.kind === 'G') {
        const [cp, cm] = e.ctrlNodes!;
        entry.ci = resolve(cp);
        entry.cmi = resolve(cm);
      }
      if (e.kind === 'V' || e.kind === 'E' || e.kind === 'H') entry.k = bidx.get(e.name)!;
      if (e.kind === 'F' || e.kind === 'H') {
        const kv = bidx.get(e.ctrlSrc!);
        if (kv === undefined) throw new Error(`${e.kind} source ${e.name} references ${e.ctrlSrc}, which has no branch row`);
        entry.kv = kv;
      }
      entries.push(entry);
    }
    this.acPlan = { branches, entries };
    return this.acPlan;
  }

  /**
   * Linearize D/Q/M at the DC operating point for AC analysis (v0.13).
   *
   * The current device models contain no charge/capacitance parameters, so the
   * resulting stamps are real conductances/transconductances and are reused for
   * every frequency. This makes transistor-level low-frequency AC gain / loop
   * gain analyzable; high-frequency device parasitics are still unsupported.
   */
  private acSmallSignalStamps(): AcSmallSignal | undefined {
    if (this.diodes.length === 0 && this.bjts.length === 0 && this.mosfets.length === 0) return undefined;
    const op = this.solveOperatingPoint('dc');
    const v = (name: string): number => (name === '' ? 0 : (op.voltages[name] ?? 0));
    const idx = (name: string): number => (name === '' ? -1 : (this.index.get(name) ?? -1));
    const diodes: AcSmallSignal['diodes'] = [];
    for (let di = 0; di < this.diodes.length; di++) {
      const e = this.diodes[di]!;
      const dev = this.compiledDiodes[di]!;
      const [a, c] = e.nodes as [string, string];
      const vd = v(a) - v(c);
      const arg = Math.max(Math.min(vd / dev.nvt, 80), -80);
      const ex = Math.exp(arg);
      const gdFwd = (dev.isat / dev.nvt) * ex;
      let gd = gdFwd;
      if (dev.bv > 0) {
        const ib = dev.ibv * Math.exp(Math.max(Math.min(-(vd + dev.bv) / dev.nvt, 60), -60));
        gd += ib / dev.nvt;
      }
      const cd = dev.hasCap ? diodeChargeAndCap(dev, vd, dev.isat * (ex - 1), gdFwd).cap : 0;
      diodes.push({ a: idx(a), c: idx(c), gd, cd });
    }
    const bjts: AcSmallSignal['bjts'] = [];
    for (let qi = 0; qi < this.bjts.length; qi++) {
      const e = this.bjts[qi]!;
      const dev = this.compiledBjts[qi]!;
      const [c, b, em] = e.nodes as [string, string, string];
      const vbe = dev.pol * (v(b) - v(em));
      const vbc = dev.pol * (v(b) - v(c));
      const exb = Math.exp(Math.max(Math.min(vbe / dev.vtf, 40), -50));
      const exc = Math.exp(Math.max(Math.min(vbc / dev.vtr, 40), -50));
      const earlyRaw = dev.vaf > 0 ? 1 - vbc / dev.vaf : 1;
      const earlyFactor = earlyRaw > 0.1 ? earlyRaw : 0.1;
      const dEarlyDvbc = dev.vaf > 0 && earlyRaw > 0.1 ? -1 / dev.vaf : 0;
      const iBaseCe = dev.isat * (exb - exc);
      bjts.push({
        c: idx(c),
        b: idx(b),
        e: idx(em),
        gbe: (dev.isat / dev.bf / dev.vtf) * exb,
        gbc: (dev.isat / dev.br / dev.vtr) * exc,
        gm: (dev.isat / dev.vtf) * exb * earlyFactor,
        gmr: (dev.isat / dev.vtr) * exc * earlyFactor - iBaseCe * dEarlyDvbc,
      });
    }
    const mosfets: AcSmallSignal['mosfets'] = [];
    for (let mi = 0; mi < this.mosfets.length; mi++) {
      const e = this.mosfets[mi]!;
      const dev = this.compiledMos[mi]!;
      const [d, gate, s, bulk] = e.nodes as [string, string, string, string];
      const vgs = dev.pol * (v(gate) - v(s));
      const vds = dev.pol * (v(d) - v(s));
      const vsb = dev.pol * (v(s) - v(bulk));
      const { gm, gds, gmb } = evalMosLevel1(dev, vgs, vds, vsb);
      mosfets.push({ d: idx(d), g: idx(gate), s: idx(s), b: idx(bulk), gm, gds, gmb });
    }
    return { diodes, bjts, mosfets };
  }

  private assembleAc(s: { re: number; im: number }, small?: AcSmallSignal): {
    A: ComplexCscBuilder;
    zRe: Float64Array;
    zIm: Float64Array;
  } {
    const { branches, entries } = this.acAssemblyPlan();
    this.lastBranches = branches;
    const size = this.nodes.length + branches.length;
    const A = new ComplexCscBuilder(size);
    const zRe = new Float64Array(size);
    const zIm = new Float64Array(size);
    const emit: AcEmitter = {
      pair: (e, i, j, code, sign) => {
        acCoeff(code, e, s.re, s.im);
        A.add(i, j, sign * AC_COEF[0]!, sign * AC_COEF[1]!);
      },
      rhs: (e, i, code, sign) => {
        acCoeff(code, e, s.re, s.im);
        zRe[i]! += sign * AC_COEF[0]!;
        zIm[i]! += sign * AC_COEF[1]!;
      },
    };
    for (const entry of entries) emitAcEntry(entry, emit);
    if (small) {
      // Real (frequency-independent) small-signal stamps. A.add() takes the
      // complex pair directly; the imaginary part is zero for device
      // conductances because the models have no charge terms.
      const addG = (i: number, j: number, g: number): void => {
        if (i >= 0) A.add(i, i, g, 0);
        if (j >= 0) A.add(j, j, g, 0);
        if (i >= 0 && j >= 0) {
          A.add(i, j, -g, 0);
          A.add(j, i, -g, 0);
        }
      };
      const addVccs = (r1: number, r2: number, c1: number, c2: number, g: number): void => {
        if (r1 >= 0 && c1 >= 0) A.add(r1, c1, g, 0);
        if (r1 >= 0 && c2 >= 0) A.add(r1, c2, -g, 0);
        if (r2 >= 0 && c1 >= 0) A.add(r2, c1, -g, 0);
        if (r2 >= 0 && c2 >= 0) A.add(r2, c2, g, 0);
      };
      for (const d of small.diodes) {
        addG(d.a, d.c, d.gd);
        if (d.cd > 0) {
          const yRe = s.re * d.cd;
          const yIm = s.im * d.cd;
          if (d.a >= 0) A.add(d.a, d.a, yRe, yIm);
          if (d.c >= 0) A.add(d.c, d.c, yRe, yIm);
          if (d.a >= 0 && d.c >= 0) {
            A.add(d.a, d.c, -yRe, -yIm);
            A.add(d.c, d.a, -yRe, -yIm);
          }
        }
      }
      for (const q of small.bjts) {
        addG(q.b, q.e, q.gbe);
        addG(q.b, q.c, q.gbc);
        addVccs(q.c, q.e, q.b, q.e, q.gm);
        addVccs(q.c, q.e, q.b, q.c, -q.gmr);
      }
      for (const m of small.mosfets) {
        addVccs(m.d, m.s, m.g, m.s, m.gm);
        addVccs(m.d, m.s, m.d, m.s, m.gds);
        if (m.gmb !== 0) addVccs(m.d, m.s, m.b, m.s, m.gmb);
      }
    }
    return { A, zRe, zIm };
  }
  // ---- solving ------------------------------------------------------------

  private solveReal(A: RealCscBuilder, z: Float64Array, skipCacheCheck = false): Float64Array {
    return this.solveRealCsc(A.build(), z, false, skipCacheCheck);
  }

  private solveRealCsc(
    csc: { indptr: Int32Array; indices: Int32Array; data: Float64Array },
    z: Float64Array,
    assumeSameLu = false,
    skipCacheCheck = false,
  ): Float64Array {
    const { indptr, indices, data } = csc;
    const n = indptr.length - 1;
    let solver: SparseSolver;
    if (assumeSameLu && this.realCache) {
      solver = this.realCache.solver;
    } else if (
      !skipCacheCheck &&
      this.realCache &&
      this.realCache.indptr.length === indptr.length &&
      this.realCache.indptr.every((v, i) => v === indptr[i]) &&
      this.realCache.indices.every((v, i) => v === indices[i]) &&
      this.realCache.data.every((v, i) => v === data[i])
    ) {
      solver = this.realCache.solver;
    } else {
      if (this.ownsSolvers) this.realCache?.solver.dispose();
      solver = this.realFactory();
      try {
        solver.factorize(n, indptr, indices, data);
      } catch (err) {
        if (this.ownsSolvers) solver.dispose();
        throw new Error(`matrix factorization failed: ${(err as Error).message}`);
      }
      this.realCache = { indptr, indices, data, solver };
    }

    const x = solver.solve(z);
    if (this.residualScratch.length < n) this.residualScratch = new Float64Array(n);
    const acc = this.residualScratch;
    acc.fill(0, 0, n);
    for (let j = 0; j < n; j++) {
      const xj = x[j]!;
      for (let k = indptr[j]!; k < indptr[j + 1]!; k++) {
        acc[indices[k]!]! += data[k]! * xj;
      }
    }
    let residual = 0;
    let scale = 1;
    for (let i = 0; i < n; i++) {
      const r = Math.abs(acc[i]! - z[i]!);
      if (r > residual) residual = r;
      const sz = Math.abs(z[i]!);
      if (sz > scale) scale = sz;
    }
    if (residual > 1e-8 * scale) throw new Error(`linear solve residual too large: ${residual.toExponential(3)}`);
    return x;
  }

  private solveComplex(A: ComplexCscBuilder, zRe: Float64Array, zIm: Float64Array): { re: Float64Array; im: Float64Array } {
    const { indptr, indices, re, im } = A.build();
    return this.factorizeAndSolveComplex(A.n, indptr, indices, re, im, zRe, zIm);
  }

  /** Factorize + solve one complex AC system (shared by the builder and fast paths). */
  private factorizeAndSolveComplex(
    n: number,
    indptr: Int32Array,
    indices: Int32Array,
    re: Float64Array,
    im: Float64Array,
    zRe: Float64Array,
    zIm: Float64Array,
  ): { re: Float64Array; im: Float64Array } {
    if (!this.complexCache) this.complexCache = this.complexFactory();
    try {
      this.complexCache.factorizeComplex(n, indptr, indices, re, im);
      return this.complexCache.solveComplex(zRe, zIm);
    } catch (err) {
      throw new Error(`complex matrix factorization failed: ${(err as Error).message}`);
    }
  }

  /**
   * Fast-path complex solve with symbolic reuse (AC sweep, fixed CSC pattern).
   *
   * The WASM solver re-runs Eigen `analyzePattern` inside every
   * `factorizeComplex()` call, which the 5k-node AC profile shows as a large part
   * of the LU time. When the loaded artifact exports the symbolic-reuse ABI, the
   * pattern is analyzed once and later frequencies only run the numeric
   * factorization (values are overwritten in place).
   *
   * Safety: any ABI error falls back to one full factorization, so a stale
   * symbolic state can never turn a valid run into a wrong answer.
   */
  private factorizeFastAc(pattern: AcFastPattern): { re: Float64Array; im: Float64Array } {
    const solver = (this.complexCache ??= this.complexFactory());
    const analyze = solver.analyzePatternComplex;
    const numeric = solver.factorizeNumericComplex;
    if (!this.complexSymbolicBroken && solver.supportsSymbolicReuse === true && analyze !== undefined && numeric !== undefined) {
      const nnz = pattern.indptr[pattern.size] ?? 0;
      const symbolic = this.complexSymbolic;
      try {
        if (symbolic === undefined || symbolic.n !== pattern.size || symbolic.nnz !== nnz) {
          analyze.call(solver, pattern.size, pattern.indptr, pattern.indices, pattern.re, pattern.im);
          this.complexSymbolic = { n: pattern.size, nnz };
        }
        // analyzePattern only builds the symbolic phase; the numeric factorization
        // still has to run for this frequency's values.
        numeric.call(solver, pattern.re, pattern.im);
        return solver.solveComplex(pattern.zRe, pattern.zIm);
      } catch {
        // The ABI failed; stay on the safe path for the rest of this circuit
        // instead of throwing once per frequency.
        this.complexSymbolicBroken = true;
        this.complexSymbolic = undefined;
        try {
          solver.factorizeComplex(pattern.size, pattern.indptr, pattern.indices, pattern.re, pattern.im);
          return solver.solveComplex(pattern.zRe, pattern.zIm);
        } catch (err) {
          throw new Error(`complex matrix factorization failed: ${(err as Error).message}`);
        }
      }
    }
    return this.factorizeAndSolveComplex(
      pattern.size,
      pattern.indptr,
      pattern.indices,
      pattern.re,
      pattern.im,
      pattern.zRe,
      pattern.zIm,
    );
  }

  /** Apply the cached C/L writes for one frequency (base already copied into re/im). */
  private applyAcVarying(    varying: readonly AcVaryingElement[],
    sIm: number,
    re: Float64Array,
    im: Float64Array,
  ): void {
    for (const element of varying) {
      acCoeff(element.code, element.e, 0, sIm);
      const coefRe = AC_COEF[0]!;
      const coefIm = AC_COEF[1]!;
      for (const write of element.writes) {
        if (write.comp === 0) re[write.pos]! += write.sign * coefRe;
        else im[write.pos]! += write.sign * coefIm;
      }
    }
  }

  /**
   * Build the position-table fast path from the first frequency's CSC.
   *
   * Returns undefined (caller keeps the builder path) when it cannot reproduce
   * that matrix exactly: a stamp position missing from the CSC (the pattern would
   * not be stable over the sweep) or a value mismatch (constant/varying stamp
   * classification would be wrong). This guard keeps the optimization from
   * changing results on unusual circuits.
   */
  private buildAcFast(
    csc: { indptr: Int32Array; indices: Int32Array; re: Float64Array; im: Float64Array },
    sFirst: { re: number; im: number },
    entries: readonly AcPlanEntry[],
    size: number,
  ): AcFastPattern | undefined {
    const { indptr, indices, re: cscRe, im: cscIm } = csc;
    const nnz = indptr[size] ?? 0;
    if (nnz === 0) return undefined;
    const positions = new Map<number, number>();
    for (let j = 0; j < size; j++) {
      const start = indptr[j]!;
      const end = indptr[j + 1]!;
      for (let k = start; k < end; k++) positions.set(indices[k]! * size + j, k);
    }
    const baseRe = new Float64Array(nnz);
    const baseIm = new Float64Array(nnz);
    const zRe = new Float64Array(size);
    const zIm = new Float64Array(size);
    const varying: AcVaryingElement[] = [];
    let mismatch = false;
    let bucket: AcVaryingElement | undefined;
    const emit: AcEmitter = {
      pair: (e, i, j, code, sign) => {
        const pos = positions.get(i * size + j);
        if (code === AC_COEF_C || code === AC_COEF_L) {
          if (bucket === undefined) {
            mismatch = true;
            return;
          }
          if (pos === undefined) {
            // Zero at the first frequency: a non-zero coefficient here would mean
            // the CSC pattern is not stable over the sweep → fall back.
            acCoeff(code, e, sFirst.re, sFirst.im);
            if (AC_COEF[0] !== 0 || AC_COEF[1] !== 0) mismatch = true;
            return;
          }
          bucket.writes.push({ pos, comp: 0, sign }, { pos, comp: 1, sign });
          return;
        }
        acCoeff(code, e, sFirst.re, sFirst.im);
        const re = sign * AC_COEF[0]!;
        const im = sign * AC_COEF[1]!;
        if (pos === undefined) {
          if (re !== 0 || im !== 0) mismatch = true;
          return;
        }
        baseRe[pos]! += re;
        baseIm[pos]! += im;
      },
      rhs: (e, i, code, sign) => {
        acCoeff(code, e, sFirst.re, sFirst.im);
        zRe[i]! += sign * AC_COEF[0]!;
        zIm[i]! += sign * AC_COEF[1]!;
      },
    };
    for (const entry of entries) {
      bucket = { e: entry.e, code: entry.e.kind === 'L' ? AC_COEF_L : AC_COEF_C, writes: [] };
      emitAcEntry(entry, emit);
      if (bucket.writes.length > 0) varying.push(bucket);
    }
    if (mismatch) return undefined;
    const re = baseRe.slice();
    const im = baseIm.slice();
    this.applyAcVarying(varying, sFirst.im, re, im);
    let scale = 1;
    for (let k = 0; k < nnz; k++) {
      const ar = Math.abs(cscRe[k]!);
      if (ar > scale) scale = ar;
      const ai = Math.abs(cscIm[k]!);
      if (ai > scale) scale = ai;
    }
    const tol = 1e-12 * scale;
    for (let k = 0; k < nnz; k++) {
      if (Math.abs(re[k]! - cscRe[k]!) > tol || Math.abs(im[k]! - cscIm[k]!) > tol) return undefined;
    }
    return { size, indptr, indices, baseRe, baseIm, re, im, zRe, zIm, varying };
  }

  // ---- analyses -----------------------------------------------------------

  solveDc(override?: { name: string; value: number }): DcResult {
    return this.solveOperatingPoint('dc', override);
  }

  /**
   * High-speed DC sweep with matrix reuse and warm-start continuation across
   * consecutive sweep points (falls back to full 3-stage solveOperatingPoint
   * if any point fails to converge from the warm start).
   */
  solveDcSweep(
    sourceName: string,
    values: ArrayLike<number>,
  ): { voltages: Record<string, Float64Array>; branchCurrents: Record<string, Float64Array> } {
    const points = values.length;
    const n = this.nodes.length;
    const branches = this.branchList('dc');
    const nb = branches.length;
    const size = n + nb;
    const nodeSamples = this.nodes.map(() => new Float64Array(points));
    const branchSamples = branches.map(() => new Float64Array(points));
    const hasNonlinear = this.diodes.length + this.bjts.length + this.mosfets.length > 0;

    if (size > 0 && size <= this.denseFastThreshold) {
      const { baseA, bidx } = this.buildDenseLinearBase('dc', size, 0, 'be');
      const workA = new Float64Array(size * size);
      const baseZ = new Float64Array(size);
      const workZ = new Float64Array(size);
      const ipiv = !hasNonlinear ? new Int32Array(size) : undefined;
      let luReady = false;
      if (!hasNonlinear) {
        workA.set(baseA);
        luReady = denseLuFactorInPlace(workA, size, ipiv!);
      }
      let curVd: Float64Array = new Float64Array(this.diodes.length);
      this.compiledDiodes.forEach((d, idx) => { if (d.bv > 0) curVd[idx] = -d.bv; });
      let curVb: Float64Array = new Float64Array(this.bjts.length * 2);
      let curVm: Float64Array = new Float64Array(this.mosfets.length * 3);
      let nxtVd: Float64Array = new Float64Array(curVd.length);
      let nxtVb: Float64Array = new Float64Array(curVb.length);
      let nxtVm: Float64Array = new Float64Array(curVm.length);

      for (let pt = 0; pt < points; pt++) {
        const val = values[pt]!;
        const override = { name: sourceName, value: val };
        this.fillDenseLinearRhs('dc', baseZ, bidx, n, 0, 'be', 0, undefined, undefined, undefined, undefined, override);
        if (!hasNonlinear && luReady) {
          workZ.set(baseZ);
          denseLuSolveInPlace(workA, size, ipiv!, workZ);
          for (let i = 0; i < n; i++) nodeSamples[i]![pt] = workZ[i]!;
          for (let b = 0; b < nb; b++) branchSamples[b]![pt] = workZ[n + b]!;
          continue;
        }
        let ok = false;
        const maxWarmIters = pt === 0 ? this.maxNewton : 40;
        for (let iter = 0; iter < maxWarmIters; iter++) {
          workA.set(baseA);
          workZ.set(baseZ);
          if (hasNonlinear) {
            this.stampNonlinearDense(workA, workZ, size, n, curVd, curVb, curVm, 0);
          }
          if (!denseRealSolveInPlace(workA, size, workZ)) break;
          const v = workZ.subarray(0, n);
          const delta = this.updateNonlinearState(v, curVd, curVb, curVm, nxtVd, nxtVb, nxtVm, false);
          const tVd = curVd; curVd = nxtVd; nxtVd = tVd;
          const tVb = curVb; curVb = nxtVb; nxtVb = tVb;
          const tVm = curVm; curVm = nxtVm; nxtVm = tVm;
          if (delta < 1e-8) {
            ok = true;
            break;
          }
        }
        if (ok) {
          for (let i = 0; i < n; i++) nodeSamples[i]![pt] = workZ[i]!;
          for (let b = 0; b < nb; b++) branchSamples[b]![pt] = workZ[n + b]!;
        } else {
          const dc = this.solveDc(override);
          for (let i = 0; i < n; i++) {
            const vi = dc.voltages[this.nodes[i]!]!;
            nodeSamples[i]![pt] = vi;
            workZ[i] = vi;
          }
          for (let b = 0; b < nb; b++) branchSamples[b]![pt] = dc.branchCurrents[branches[b]!.name] ?? 0;
          // Refresh warm-start junction state from the converged solution
          const v = workZ.subarray(0, n);
          for (let d = 0; d < this.compiledDiodes.length; d++) {
            const dev = this.compiledDiodes[d]!;
            curVd[d] = (dev.a >= 0 ? v[dev.a]! : 0) - (dev.c >= 0 ? v[dev.c]! : 0);
          }
          for (let q = 0; q < this.compiledBjts.length; q++) {
            const dev = this.compiledBjts[q]!;
            const vbVal = dev.b >= 0 ? v[dev.b]! : 0;
            curVb[2 * q] = dev.pol * (vbVal - (dev.e >= 0 ? v[dev.e]! : 0));
            curVb[2 * q + 1] = dev.pol * (vbVal - (dev.c >= 0 ? v[dev.c]! : 0));
          }
          for (let m = 0; m < this.compiledMos.length; m++) {
            const dev = this.compiledMos[m]!;
            const vsVal = dev.s >= 0 ? v[dev.s]! : 0;
            curVm[3 * m] = dev.pol * ((dev.g >= 0 ? v[dev.g]! : 0) - vsVal);
            curVm[3 * m + 1] = dev.pol * ((dev.d >= 0 ? v[dev.d]! : 0) - vsVal);
            curVm[3 * m + 2] = dev.pol * (vsVal - (dev.b >= 0 ? v[dev.b]! : 0));
          }
        }
      }
    } else {
      for (let pt = 0; pt < points; pt++) {
        const dc = this.solveDc({ name: sourceName, value: values[pt]! });
        for (let i = 0; i < n; i++) nodeSamples[i]![pt] = dc.voltages[this.nodes[i]!]!;
        for (let b = 0; b < nb; b++) branchSamples[b]![pt] = dc.branchCurrents[branches[b]!.name] ?? 0;
      }
    }

    const voltages: Record<string, Float64Array> = {};
    this.nodes.forEach((name, i) => (voltages[name] = nodeSamples[i]!));
    const branchCurrents: Record<string, Float64Array> = {};
    branches.forEach((e, b) => (branchCurrents[e.name] = branchSamples[b]!));
    return { voltages, branchCurrents };
  }

  /**
   * DC operating point (`mode: 'dc'`, sources use their DC value) or the
   * consistent UIC initial state (`mode: 'init'`, capacitors pinned to their
   * 0 V initial condition, inductors open, sources evaluated at t=0).
   */
  private solveOperatingPoint(mode: 'dc' | 'init', override?: { name: string; value: number }): DcResult {
    const n = this.nodes.length;
    let vd = new Float64Array(this.diodes.length);
    // Zener/avalanche diodes need a reverse-bias starting point; starting at 0 V
    // makes damped Newton crawl through the exponential knee (or oscillate).
    if (mode === 'dc') {
      this.diodes.forEach((e, d) => {
        const bv = this.paramsOf(e)['bv'];
        if (bv !== undefined && bv > 0) vd[d] = -bv;
      });
    }
    let vb = new Float64Array(this.bjts.length * 2);
    let vm = new Float64Array(this.mosfets.length * 3);
    // `.nodeset v(node)=x`：DC 工作点 Newton 的初值猜测（只影响收敛路径/多解选择）。
    // 把节点猜测换算成非线性器件的初始结电压/端电压；与节点相关的才覆盖默认猜测
    // （例如齐纳二极管默认从击穿点起步，未指定节点的 nodeset 不破坏它）。
    if (mode === 'dc' && this.nodeset.size > 0) {
      const guess = (name: string): number => (name === '' ? 0 : (this.nodeset.get(name) ?? 0));
      const touched = (names: string[]): boolean => names.some((n) => n !== '' && this.nodeset.has(n));
      this.diodes.forEach((e, d) => {
        const [i, j] = e.nodes as [string, string];
        if (touched([i, j])) vd[d] = guess(i) - guess(j);
      });
      this.bjts.forEach((e, q) => {
        const [c, b, em] = e.nodes as [string, string, string];
        const pol = this.compiledBjts[q]!.pol;
        if (touched([c, b, em])) {
          vb[2 * q] = pol * (guess(b) - guess(em));
          vb[2 * q + 1] = pol * (guess(b) - guess(c));
        }
      });
      this.mosfets.forEach((e, m) => {
        const [d, gate, s, bulk] = e.nodes as [string, string, string, string];
        const pol = this.compiledMos[m]!.pol;
        if (touched([d, gate, s, bulk])) {
          vm[3 * m] = pol * (guess(gate) - guess(s));
          vm[3 * m + 1] = pol * (guess(d) - guess(s));
          vm[3 * m + 2] = pol * (guess(s) - guess(bulk));
        }
      });
    }
    const hasNonlinear = this.diodes.length + this.bjts.length + this.mosfets.length > 0;
    const branches = this.branchList(mode);
    const size = n + branches.length;
    const useDense = size > 0 && size <= this.denseFastThreshold;
    let denseBaseA: Float64Array | undefined;
    let denseBidx: Map<string, number> | undefined;
    let denseWorkA: Float64Array | undefined;
    let denseBaseZ: Float64Array | undefined;
    let denseWorkZ: Float64Array | undefined;
    if (useDense) {
      const built = this.buildDenseLinearBase(mode, size, 0, 'be');
      denseBaseA = built.baseA;
      denseBidx = built.bidx;
      denseWorkA = new Float64Array(size * size);
      denseBaseZ = new Float64Array(size);
      denseWorkZ = new Float64Array(size);
      this.lastBranches = branches;
    }

    const runNewton = (
      initVd: Float64Array,
      initVb: Float64Array,
      initVm: Float64Array,
      maxIters: number,
      gmin?: number,
      sourceScale?: number,
      indRser = 0,
    ): { ok: boolean; x: Float64Array; vd: Float64Array; vb: Float64Array; vm: Float64Array; iterations: number } => {
      let curVd: Float64Array = initVd.slice();
      let curVb: Float64Array = initVb.slice();
      let curVm: Float64Array = initVm.slice();
      let nxtVd: Float64Array = new Float64Array(curVd.length);
      let nxtVb: Float64Array = new Float64Array(curVb.length);
      let nxtVm: Float64Array = new Float64Array(curVm.length);
      let curX: Float64Array = new Float64Array(size);
      let iters = 0;

      if (useDense) {
        this.fillDenseLinearRhs(
          mode,
          denseBaseZ!,
          denseBidx!,
          n,
          0,
          'be',
          0,
          undefined,
          undefined,
          undefined,
          undefined,
          override,
          sourceScale,
        );
      }

      const gminVal = gmin ?? 0;
      for (let iter = 0; iter < maxIters; iter++) {
        iters = iter + 1;
        if (useDense) {
          if (indRser > 0 && mode === 'dc') {
            denseWorkA!.set(this.buildDenseLinearBase(mode, size, 0, 'be', indRser).baseA);
          } else {
            denseWorkA!.set(denseBaseA!);
          }
          denseWorkZ!.set(denseBaseZ!);
          if (hasNonlinear || gminVal > 0) {
            this.stampNonlinearDense(denseWorkA!, denseWorkZ!, size, n, curVd, curVb, curVm, gminVal);
          }
          if (!denseRealSolveInPlace(denseWorkA!, size, denseWorkZ!)) {
            throw new Error('matrix factorization failed: singular matrix');
          }
          curX.set(denseWorkZ!);
        } else {
          const { A, z } = this.assembleReal(mode, {
            vd: curVd,
            prevVd: initVd,
            vb: curVb,
            vm: curVm,
            ...(override ? { sourceOverride: override } : {}),
            ...(gmin !== undefined ? { gmin } : {}),
            ...(sourceScale !== undefined ? { sourceScale } : {}),
            ...(indRser > 0 ? { indRser } : {}),
          });
          curX = this.solveReal(A, z, hasNonlinear);
        }
        const v = curX.subarray(0, n);
        const delta = this.updateNonlinearState(v, curVd, curVb, curVm, nxtVd, nxtVb, nxtVm, false);
        if (process.env['SPICEHAPPY_NATIVE_DEBUG']) {
          console.error('ITER', iter, 'delta', delta, 'vd', Array.from(curVd), 'nvd', Array.from(nxtVd), 'x', Array.from(v).slice(0, 3));
        }
        const tmpVd = curVd; curVd = nxtVd; nxtVd = tmpVd;
        const tmpVb = curVb; curVb = nxtVb; nxtVb = tmpVb;
        const tmpVm = curVm; curVm = nxtVm; nxtVm = tmpVm;
        if (delta < 1e-8) {
          return { ok: true, x: curX, vd: curVd, vb: curVb, vm: curVm, iterations: iters };
        }
      }
      return { ok: false, x: curX, vd: curVd, vb: curVb, vm: curVm, iterations: iters };
    };

    // Stage 1: Direct damped Newton.
    let x: Float64Array = new Float64Array(n);
    let converged = false;
    let iterations = 0;
    try {
      const direct = runNewton(vd, vb, vm, this.maxNewton);
      iterations += direct.iterations;
      if (direct.ok) {
        x = direct.x;
        converged = true;
      }
    } catch (err) {
      if (mode !== 'dc') throw err;
      // Topological singularity fallback (e.g., floating capacitor divider nodes
      // with no DC path to ground, or parallel ideal inductor DC loops): retry
      // with SPICE-standard tiny float conductance (1e-12 S) and inductor rser (1e-9 Ohm).
      const isSingular = /singular/i.test(err instanceof Error ? err.message : String(err));
      if (isSingular) {
        try {
          const reg = runNewton(vd, vb, vm, this.maxNewton, 1e-12, undefined, 1e-9);
          iterations += reg.iterations;
          if (reg.ok) {
            x = reg.x;
            converged = true;
          }
        } catch {
          if (!hasNonlinear) throw err;
        }
      } else if (!hasNonlinear) {
        throw err;
      }
    }

    // Stage 2: Gmin stepping (1e-2 -> 1e-12 -> 0) for stiff nonlinear DC circuits.
    if (!converged && hasNonlinear && mode === 'dc') {
      let gVd: Float64Array = vd.slice();
      let gVb: Float64Array = vb.slice();
      let gVm: Float64Array = vm.slice();
      let chainOk = true;
      for (const gmin of [1e-2, 1e-4, 1e-6, 1e-8, 1e-10, 1e-12, 0]) {
        try {
          const stepRes = runNewton(gVd, gVb, gVm, this.maxNewton, gmin);
          iterations += stepRes.iterations;
          if (!stepRes.ok) {
            chainOk = false;
            break;
          }
          gVd = stepRes.vd;
          gVb = stepRes.vb;
          gVm = stepRes.vm;
          x = stepRes.x;
        } catch {
          chainOk = false;
          break;
        }
      }
      if (chainOk) converged = true;
    }

    // Stage 3: Source stepping (0 -> 1 with adaptive halving) fallback.
    if (!converged && hasNonlinear && mode === 'dc') {
      let sVd: Float64Array = new Float64Array(this.diodes.length);
      let sVb: Float64Array = new Float64Array(this.bjts.length * 2);
      let sVm: Float64Array = new Float64Array(this.mosfets.length * 3);
      let scale = 0;
      let step = 0.1;
      let rampOk = true;
      let guard = 0;
      while (scale < 1 - 1e-12 && guard < 64) {
        guard++;
        const nextScale = Math.min(1, scale + step);
        try {
          const stepRes = runNewton(sVd, sVb, sVm, this.maxNewton, 1e-12, nextScale);
          iterations += stepRes.iterations;
          if (stepRes.ok) {
            sVd = stepRes.vd;
            sVb = stepRes.vb;
            sVm = stepRes.vm;
            x = stepRes.x;
            scale = nextScale;
            step = Math.min(0.25, step * 1.5);
            continue;
          }
        } catch {
          // fall through to step halving
        }
        step *= 0.5;
        if (step < 1e-4) {
          rampOk = false;
          break;
        }
      }
      if (rampOk) {
        try {
          const polish = runNewton(sVd, sVb, sVm, this.maxNewton, 0, 1);
          iterations += polish.iterations;
          if (polish.ok) {
            x = polish.x;
            converged = true;
          }
        } catch {
          // polish failed
        }
      }
    }

    // Stage 4: Pseudo-Transient Continuation (PTC) for severely stiff / multistable DC circuits.
    // Adds virtual node-to-ground capacitors C_p = 1e-6 F and marches pseudo-time tau -> inf,
    // then polishes with C_p = 0. Handles circuits where Direct/Gmin/Source stepping stall.
    if (!converged && hasNonlinear && mode === 'dc' && useDense) {
      const cPseudo = 1e-6;
      let pV = new Float64Array(n);
      let pVd: Float64Array = vd.slice();
      let pVb: Float64Array = vb.slice();
      let pVm: Float64Array = vm.slice();
      let nVd: Float64Array = new Float64Array(pVd.length);
      let nVb: Float64Array = new Float64Array(pVb.length);
      let nVm: Float64Array = new Float64Array(pVm.length);
      this.fillDenseLinearRhs('dc', denseBaseZ!, denseBidx!, n, 0, 'be', 0, undefined, undefined, undefined, undefined, override);
      let tau = 1e-6;
      let ptcOk = false;
      for (let step = 0; step < 240; step++) {
        const gp = cPseudo / tau;
        let stepOk = false;
        let curVd = pVd.slice();
        let curVb = pVb.slice();
        let curVm = pVm.slice();
        for (let iter = 0; iter < 30; iter++) {
          iterations++;
          denseWorkA!.set(denseBaseA!);
          denseWorkZ!.set(denseBaseZ!);
          for (let ni = 0; ni < n; ni++) {
            denseWorkA![ni * size + ni]! += gp + 1e-12;
            denseWorkZ![ni]! += gp * pV[ni]!;
          }
          this.stampNonlinearDense(denseWorkA!, denseWorkZ!, size, n, curVd, curVb, curVm, 0);
          if (!denseRealSolveInPlace(denseWorkA!, size, denseWorkZ!)) break;
          const v = denseWorkZ!.subarray(0, n);
          const delta = this.updateNonlinearState(v, curVd, curVb, curVm, nVd, nVb, nVm, false);
          curVd.set(nVd);
          curVb.set(nVb);
          curVm.set(nVm);
          if (delta < 1e-7) {
            stepOk = true;
            break;
          }
        }
        if (stepOk) {
          let maxDv = 0;
          for (let ni = 0; ni < n; ni++) {
            const d = Math.abs(denseWorkZ![ni]! - pV[ni]!);
            if (d > maxDv) maxDv = d;
            pV[ni] = denseWorkZ![ni]!;
          }
          pVd = curVd;
          pVb = curVb;
          pVm = curVm;
          if (tau >= 1e3 && maxDv < 1e-7) {
            ptcOk = true;
            break;
          }
          tau = Math.min(1e6, tau * 2.0);
        } else {
          tau *= 0.25;
          if (tau < 1e-12) break;
        }
      }
      if (ptcOk) {
        try {
          const polish = runNewton(pVd, pVb, pVm, this.maxNewton, 0, 1);
          iterations += polish.iterations;
          if (polish.ok) {
            x = polish.x;
            converged = true;
          }
        } catch {
          // fall through to error
        }
      }
    }

    if (!converged) throw new Error(`${mode === 'init' ? 'UIC initial-condition' : 'DC'} Newton did not converge`);

    const voltages: Record<string, number> = {};
    this.nodes.forEach((name, i) => (voltages[name] = x[i]!));
    const branchCurrents: Record<string, number> = {};
    this.lastBranches.forEach((e, i) => (branchCurrents[e.name] = x[n + i]!));
    return { voltages, branchCurrents, nodeOrder: [...this.nodes], iterations };
  }

  /**
   * 一致性 UIC 初值（t=0 采样）。
   *
   * 电容按其初值（0 V）钉成理想电压源、电感开路（0 A），独立源按 t=0 求值，
   * 其余器件按 DC 求解——这是真实 SPICE 在 UIC 瞬态起点给出的状态：初值生效，
   * 但网络的代数约束（KCL/源约束）依然成立。直接输出全零状态会让 5 V 源节点的
   * `v(in)=0`，污染 min/mean/rise-time 并让跨求解器比较误判（审计 P1-2）。
   *
   * 钉住方程可能奇异：电容与理想源矛盾（如电源两端直接并去耦电容）、或电容约束
   * 冗余（同节点并联电容）。这类电路的 t=0+ 由脉冲电荷转移决定，退化为"极短步长
   * BE 首步的极限"（源值胜出、电容保持初值附近），并记录 warning。
   */
  private solveInitialStateUic(dt: number, warnings: string[]): DcResult {
    try {
      return this.solveOperatingPoint('init');
    } catch (err) {
      warnings.push(
        `UIC initial state is singular (${(err as Error).message}); t=0 sample uses the limit of a short backward-Euler step instead`,
      );
      return this.shortStepLimitUic(dt);
    }
  }

  /** One backward-Euler step with a tiny step: the t→0+ limit for conflicting cap ICs. */
  private shortStepLimitUic(dt: number): DcResult {
    const n = this.nodes.length;
    const branches = this.branchList('tran');
    const dtLimit = Math.max(dt * 1e-6, 1e-15);
    const { A, z } = this.assembleReal('tran', {
      dt: dtLimit,
      method: 'be',
      stateV: new Float64Array(n),
      stateI: new Float64Array(branches.length),
      stateIc: new Float64Array(this.caps.length),
      stateVl: new Float64Array(this.inds.length),
      vd: new Float64Array(this.diodes.length),
      vb: new Float64Array(this.bjts.length * 2),
      vm: new Float64Array(this.mosfets.length * 3),
      time: 0,
    });
    const x = this.solveReal(A, z);
    const voltages: Record<string, number> = {};
    this.nodes.forEach((name, i) => (voltages[name] = x[i]!));
    const branchCurrents: Record<string, number> = {};
    this.lastBranches.forEach((e, i) => (branchCurrents[e.name] = x[n + i]!));
    return { voltages, branchCurrents, nodeOrder: [...this.nodes], iterations: 1 };
  }

  /**
   * Fixed-step transient.
   *
   * SPICE `.tran tstep tstop [tstart [tmax]]` semantics on a fixed grid:
   *  - `tmax` caps the internal step (`dt = min(tstep, tmax)`); SPICE uses it to
   *    bound adaptive steps, and a fixed-step engine has nothing else to adapt.
   *  - `tstart` is the output window start: integration still runs from 0 (the
   *    state cannot be skipped), but only samples with `t >= tstart` are emitted.
   *    This matches SPICE, where `tstart` filters saved results, not the math.
   */
  solveTran(
    tstop: number,
    dt: number,
    method: 'be' | 'trap' = 'be',
    opts: { uic?: boolean; tstart?: number; tmax?: number } = {},
  ): TranResult {
    const dtEff = opts.tmax !== undefined ? Math.min(dt, opts.tmax) : dt;
    const prevDefaultEdge = this.tranDefaultEdge;
    this.tranDefaultEdge = dtEff > 0 ? dtEff : 0;
    try {
      return this.solveTranImpl(tstop, dt, method, opts);
    } finally {
      this.tranDefaultEdge = prevDefaultEdge;
    }
  }

  private solveTranImpl(
    tstop: number,
    dt: number,
    method: 'be' | 'trap' = 'be',
    opts: { uic?: boolean; tstart?: number; tmax?: number } = {},
  ): TranResult {
    if (!(tstop > 0)) throw new Error('transient stop time must be positive');
    if (!(dt > 0)) throw new Error('transient step must be positive');
    if (opts.tstart !== undefined && !(opts.tstart >= 0)) throw new Error('transient tstart must be >= 0');
    if (opts.tmax !== undefined && !(opts.tmax > 0)) throw new Error('transient tmax must be positive');
    const tstart = opts.tstart ?? 0;
    if (tstart >= tstop) throw new Error(`transient tstart (${tstart}) must be smaller than tstop (${tstop})`);
    // 固定步长：tmax 钳制步长（min(tstep, tmax)），与 SPICE "最大内部步长" 一致。
    const dtEff = opts.tmax !== undefined ? Math.min(dt, opts.tmax) : dt;
    const steps = Math.max(1, Math.round(tstop / dtEff));
    if (steps > 5_000_000) throw new Error(`transient needs ${steps} steps; increase dt`);
    // 输出窗口起点（以内部步为单位；向上取整保证首个采样 >= tstart）。
    // 1e-6 的斜率宽容差把 1e-3/1e-5 = 100.00000000000001 这类浮点商当作整除；
    // tstart 比一个步长还小时首个网格点 dt 才是 >= tstart 的采样（t=0 不能算）。
    const firstIndex = tstart > 0
      ? Math.max(1, Math.min(steps, Math.ceil(tstart / dtEff - 1e-6)))
      : 0;
    const n = this.nodes.length;
    const branches = this.branchList('tran');
    const nb = branches.length;

    const warnings: string[] = [];
    let stateV = new Float64Array(n);
    let stateI = new Float64Array(nb);
    if (!opts.uic) {
      // SPICE semantics: the transient starts at the DC operating point, so
      // capacitors are pre-charged and inductors carry their DC current.
      const dc = this.solveDc();
      this.nodes.forEach((name, i) => (stateV[i] = dc.voltages[name]!));
      branches.forEach((e, i) => (stateI[i] = dc.branchCurrents[e.name] ?? 0));
    } else {
      const initial = this.solveInitialStateUic(dtEff, warnings);
      this.nodes.forEach((name, i) => (stateV[i] = initial.voltages[name] ?? 0));
      // `.ic i(L)=y` 直接指定电感初流（正方向 = 首节点→第二节点，与支路电流一致）；
      // 初始状态求解里电感以电流源参与，但 `.ic` 的设定值才是精确的 t=0 支路电流。
      branches.forEach((e, i) => {
        const icCurrent = e.kind === 'L' ? (this.ic.inductorCurrents.get(e.name) ?? e.params['ic']) : undefined;
        stateI[i] = icCurrent ?? initial.branchCurrents[e.name] ?? 0;
      });
    }
    let stateIc = new Float64Array(this.caps.length);
    let stateVl = new Float64Array(this.inds.length);
    let stateVd: Float64Array = new Float64Array(this.diodes.length);
    let stateVb: Float64Array = new Float64Array(this.bjts.length * 2);
    let stateVm: Float64Array = new Float64Array(this.mosfets.length * 3);
    // Newton state must start from the DC operating point (or the UIC initial
    // state), not zero: a 5.1 V zener cannot travel 5 V within the per-step
    // junction limit, so a zero start made every realistic zener .tran fail.
    this.diodes.forEach((e, d) => {
      stateVd[d] = this.nodeVoltage(stateV, e.nodes[0]!) - this.nodeVoltage(stateV, e.nodes[1]!);
    });
    this.bjts.forEach((e, q) => {
      const [c, b, em] = e.nodes as [string, string, string];
      const pol = this.compiledBjts[q]!.pol;
      stateVb[2 * q] = pol * (this.nodeVoltage(stateV, b) - this.nodeVoltage(stateV, em));
      stateVb[2 * q + 1] = pol * (this.nodeVoltage(stateV, b) - this.nodeVoltage(stateV, c));
    });
    this.mosfets.forEach((e, m) => {
      const [d, gate, s, bulk] = e.nodes as [string, string, string, string];
      const pol = this.compiledMos[m]!.pol;
      stateVm[3 * m] = pol * (this.nodeVoltage(stateV, gate) - this.nodeVoltage(stateV, s));
      stateVm[3 * m + 1] = pol * (this.nodeVoltage(stateV, d) - this.nodeVoltage(stateV, s));
      stateVm[3 * m + 2] = pol * (this.nodeVoltage(stateV, s) - this.nodeVoltage(stateV, bulk));
    });

    const outLen = steps + 1 - firstIndex;
    const times = new Float64Array(outLen);
    const nodeSamples = this.nodes.map(() => new Float64Array(outLen));
    const branchSamples = branches.map(() => new Float64Array(outLen));
    if (firstIndex === 0) {
      // t=0 采样：逐节点填充（不能 arr.set(stateV)：那是把 stateV 当作
      // "按时间排列的样本"，只有全节点等电位时才会凑巧正确）。
      nodeSamples.forEach((arr, i) => arr.fill(stateV[i]!));
      branchSamples.forEach((arr, i) => (arr[0] = stateI[i]!));
    }

    const nonlinear = this.diodes.length + this.bjts.length + this.mosfets.length > 0;
    const size = n + nb;
    const useDense = size > 0 && size <= this.denseFastThreshold;
    const tranBidx = this.branchIdxMap('tran');
    this.lastBranches = branches;

    // Pre-resolved capacitor / inductor endpoints for zero-allocation trap updates
    const capI = new Int32Array(this.caps.length);
    const capJ = new Int32Array(this.caps.length);
    const capVal = new Float64Array(this.caps.length);
    for (let c = 0; c < this.caps.length; c++) {
      const e = this.caps[c]!;
      capI[c] = this.index.get(e.nodes[0]!) ?? -1;
      capJ[c] = this.index.get(e.nodes[1]!) ?? -1;
      capVal[c] = e.value;
    }
    const indI = new Int32Array(this.inds.length);
    const indJ = new Int32Array(this.inds.length);
    for (let l = 0; l < this.inds.length; l++) {
      const e = this.inds[l]!;
      indI[l] = this.index.get(e.nodes[0]!) ?? -1;
      indJ[l] = this.index.get(e.nodes[1]!) ?? -1;
    }

    // Reusable scratch buffers (zero per-step allocations)
    const prevV = new Float64Array(n);
    let linearCsc: { indptr: Int32Array; indices: Int32Array; data: Float64Array } | undefined;
    let luReady = false;
    const flatNodeIdx = useDense ? new Int32Array(0) : new Int32Array(this.elements.length * 2);
    if (!useDense) {
      this.elements.forEach((e, ei) => {
        for (let p = 0; p < 2; p++) {
          const name = e.nodes[p];
          const at = name === undefined ? undefined : this.index.get(name);
          flatNodeIdx[2 * ei + p] = at === undefined ? -1 : at;
        }
      });
    }

    // Dense fast-path prebuilt linear bases & scratch buffers
    let denseBaseBe: Float64Array | undefined;
    let denseBaseTrap: Float64Array | undefined;
    let denseLuIpiv: Int32Array | undefined;
    let denseWorkA: Float64Array | undefined;
    let denseStepZ: Float64Array | undefined;
    let denseWorkZ: Float64Array | undefined;
    const denseSubBaseCache = new Map<number, Float64Array>();
    if (useDense) {
      denseBaseBe = this.buildDenseLinearBase('tran', size, dtEff, 'be').baseA;
      if (method === 'trap') {
        denseBaseTrap = this.buildDenseLinearBase('tran', size, dtEff, 'trap').baseA;
      }
      denseWorkA = new Float64Array(size * size);
      denseStepZ = new Float64Array(size);
      denseWorkZ = new Float64Array(size);
      if (!nonlinear) {
        denseLuIpiv = new Int32Array(size);
        if (!denseLuFactorInPlace(denseBaseBe, size, denseLuIpiv)) {
          throw new Error('matrix factorization failed: singular matrix');
        }
        if (denseBaseTrap) {
          // Defer trap LU until step 1 (we need its own ipiv if trap is used)
        }
      }
    }
    let denseTrapIpiv: Int32Array | undefined;
    if (useDense && !nonlinear && denseBaseTrap) {
      denseTrapIpiv = new Int32Array(size);
      if (!denseLuFactorInPlace(denseBaseTrap, size, denseTrapIpiv)) {
        throw new Error('matrix factorization failed: singular matrix');
      }
    }

    // Reusable Newton double buffers for nonlinear transient
    const tmpVdA = new Float64Array(stateVd.length);
    const tmpVbA = new Float64Array(stateVb.length);
    const tmpVmA = new Float64Array(stateVm.length);
    const tmpVdB = new Float64Array(stateVd.length);
    const tmpVbB = new Float64Array(stateVb.length);
    const tmpVmB = new Float64Array(stateVm.length);

    const solveNonlinearSubstep = (
      subDt: number,
      subTime: number,
      subMethod: 'be' | 'trap',
      baseV: Float64Array,
      baseI: Float64Array,
      baseIc: Float64Array,
      baseVl: Float64Array,
      initVd: Float64Array,
      initVb: Float64Array,
      initVm: Float64Array,
      gmin = 0,
      maxIters = 35,
      preBuiltBaseA?: Float64Array,
    ): { ok: boolean; x: Float64Array; vd: Float64Array; vb: Float64Array; vm: Float64Array } => {
      let curVd: Float64Array = tmpVdA;
      let curVb: Float64Array = tmpVbA;
      let curVm: Float64Array = tmpVmA;
      let nxtVd: Float64Array = tmpVdB;
      let nxtVb: Float64Array = tmpVbB;
      let nxtVm: Float64Array = tmpVmB;
      curVd.set(initVd);
      curVb.set(initVb);
      curVm.set(initVm);

      let sol: Float64Array = useDense ? denseWorkZ! : new Float64Array(size);
      const baseA = useDense
        ? (preBuiltBaseA ?? (subMethod === 'trap' ? denseBaseTrap! : denseBaseBe!))
        : undefined;
      if (useDense) {
        this.fillDenseLinearRhs('tran', denseStepZ!, tranBidx, n, subDt, subMethod, subTime, baseV, baseI, baseIc, baseVl);
      }

      const conservativeBjt = gmin > 0;
      for (let iter = 0; iter < maxIters; iter++) {
        if (useDense) {
          denseWorkA!.set(baseA!);
          denseWorkZ!.set(denseStepZ!);
          this.stampNonlinearDense(denseWorkA!, denseWorkZ!, size, n, curVd, curVb, curVm, gmin, subDt, initVd);
          if (!denseRealSolveInPlace(denseWorkA!, size, denseWorkZ!)) {
            return { ok: false, x: sol, vd: curVd, vb: curVb, vm: curVm };
          }
          sol = denseWorkZ!;
        } else {
          const { A, z } = this.assembleReal('tran', {
            dt: subDt,
            method: subMethod,
            stateV: baseV,
            stateI: baseI,
            stateIc: baseIc,
            stateVl: baseVl,
            vd: curVd,
            vb: curVb,
            vm: curVm,
            time: subTime,
            ...(gmin > 0 ? { gmin } : {}),
          });
          try {
            sol = this.solveReal(A, z, true);
          } catch {
            return { ok: false, x: sol, vd: curVd, vb: curVb, vm: curVm };
          }
        }
        const v = sol.subarray(0, n);
        const delta = this.updateNonlinearState(v, curVd, curVb, curVm, nxtVd, nxtVb, nxtVm, conservativeBjt);
        const sVd = curVd; curVd = nxtVd; nxtVd = sVd;
        const sVb = curVb; curVb = nxtVb; nxtVb = sVb;
        const sVm = curVm; curVm = nxtVm; nxtVm = sVm;
        if (delta < 1e-8) return { ok: true, x: sol, vd: curVd, vb: curVb, vm: curVm };
      }
      return { ok: false, x: sol, vd: curVd, vb: curVb, vm: curVm };
    };

    // Adaptive LTE + Breakpoint-Locking transient fast path for long nonlinear runs (N <= denseFastThreshold).
    // Locks onto every PULSE/PWL breakpoint, dampens hard-switching edges with 1 BE step,
    // stretches steps up to hMax in flat regions, and linearly interpolates onto the exact
    // requested .tran output grid (100% preserving output contract, .meas, and .four).
    if (useDense && nonlinear && steps >= 400) {
      const { staticBaseA, capStamps, indDiagStamps } = this.buildDenseStaticTranBase(size);
      const { points: bps, minPulsePeriod, maxSinFreq } = this.collectBreakpoints(tstop);
      const stepBaseA = new Float64Array(size * size);
      const vPrev = new Float64Array(n);
      const iPrev = new Float64Array(nb);
      const vPred = new Float64Array(n);
      const vBeforePrev = new Float64Array(n);
      vBeforePrev.set(stateV);

      let hMax = opts.tmax !== undefined ? Math.min(opts.tmax, dtEff * 8) : Math.min(tstop / 50, dtEff * 8);
      if (Number.isFinite(minPulsePeriod) && minPulsePeriod > 0) {
        hMax = Math.min(hMax, minPulsePeriod * 0.2);
      }
      if (maxSinFreq > 0) {
        hMax = Math.min(hMax, 1 / (40 * maxSinFreq));
      }
      if (hMax < dtEff) hMax = dtEff;
      const hMin = Math.max(dtEff * 1e-5, 1e-14);
      const tTol = Math.max(tstop * 1e-13, 1e-16);

      let t = 0;
      let h = Math.min(dtEff, hMax);
      let hPrev = 0;
      let bpIdx = 0;
      let forceBe = true; // First step always BE
      let nextOutStep = Math.max(1, firstIndex);
      let totalAccepted = 0;
      const maxAdaptiveSteps = Math.max(steps * 12, 200_000);

      // Scratch state arrays for Newton inside adaptive loop
      let adCurVd: Float64Array = tmpVdA;
      let adCurVb: Float64Array = tmpVbA;
      let adCurVm: Float64Array = tmpVmA;
      let adNxtVd: Float64Array = tmpVdB;
      let adNxtVb: Float64Array = tmpVbB;
      let adNxtVm: Float64Array = tmpVmB;

      while (t < tstop - tTol) {
        if (totalAccepted > maxAdaptiveSteps) {
          throw new Error(`adaptive transient exceeded step limit at t=${t}`);
        }
        while (bpIdx < bps.length && bps[bpIdx]! <= t + tTol) bpIdx++;
        const nextBp = bpIdx < bps.length ? bps[bpIdx]! : tstop;
        let hitBp = false;
        let hTry = h;
        if (t + hTry >= nextBp - tTol) {
          hTry = nextBp - t;
          hitBp = true;
        }
        if (t + hTry > tstop) {
          hTry = tstop - t;
          hitBp = true;
        }
        if (hTry <= 0) break;

        let accepted = false;
        let gmin = 0;
        let tryMethod: 'be' | 'trap' = method === 'be' || forceBe ? 'be' : 'trap';

        for (let attempt = 0; attempt < 24; attempt++) {
          const tNext = t + hTry;
          // Build stepBaseA = staticBaseA + C/L(hTry, tryMethod)
          stepBaseA.set(staticBaseA);
          const scale = (tryMethod === 'trap' ? 2 : 1) / hTry;
          for (let c = 0; c < capStamps.length; c++) {
            const cs = capStamps[c]!;
            const y = scale * cs.val;
            if (cs.i >= 0) stepBaseA[cs.i * size + cs.i]! += y;
            if (cs.j >= 0) stepBaseA[cs.j * size + cs.j]! += y;
            if (cs.i >= 0 && cs.j >= 0) {
              stepBaseA[cs.i * size + cs.j]! -= y;
              stepBaseA[cs.j * size + cs.i]! -= y;
            }
          }
          for (let l = 0; l < indDiagStamps.length; l++) {
            const ls = indDiagStamps[l]!;
            stepBaseA[ls.k * size + ls.k]! -= scale * ls.val;
          }

          this.fillDenseLinearRhs('tran', denseStepZ!, tranBidx, n, hTry, tryMethod, tNext, stateV, stateI, stateIc, stateVl);

          // Linear extrapolation predictor for LTE check & warm-start
          const extrapRatio = hPrev > 0 ? Math.min(2.0, hTry / hPrev) : 0;
          if (extrapRatio > 0) {
            for (let i = 0; i < n; i++) vPred[i] = stateV[i]! + (stateV[i]! - vBeforePrev[i]!) * extrapRatio;
          } else {
            vPred.set(stateV);
          }

          adCurVd.set(stateVd);
          adCurVb.set(stateVb);
          adCurVm.set(stateVm);

          let convergedStep = false;
          let itersUsed = 0;
          const maxIters = gmin > 0 ? 120 : 25;
          const conservativeBjt = attempt >= 2;
          for (let iter = 0; iter < maxIters; iter++) {
            itersUsed = iter + 1;
            denseWorkA!.set(stepBaseA);
            denseWorkZ!.set(denseStepZ!);
            this.stampNonlinearDense(denseWorkA!, denseWorkZ!, size, n, adCurVd, adCurVb, adCurVm, gmin, hTry, stateVd);
            if (!denseRealSolveInPlace(denseWorkA!, size, denseWorkZ!)) break;
            const v = denseWorkZ!.subarray(0, n);
            const delta = this.updateNonlinearState(v, adCurVd, adCurVb, adCurVm, adNxtVd, adNxtVb, adNxtVm, conservativeBjt);
            const sVd = adCurVd; adCurVd = adNxtVd; adNxtVd = sVd;
            const sVb = adCurVb; adCurVb = adNxtVb; adNxtVb = sVb;
            const sVm = adCurVm; adCurVm = adNxtVm; adNxtVm = sVm;
            if (delta < 1e-8) {
              convergedStep = true;
              break;
            }
          }

          if (!convergedStep) {
            hTry *= 0.5;
            hitBp = false;
            tryMethod = 'be';
            gmin = gmin === 0 ? 1e-12 : Math.min(1e-6, gmin * 10);
            if (hTry < hMin) throw new Error(`transient Newton did not converge at t=${tNext}`);
            continue;
          }

          // LTE check (skip on BE damping steps or very small steps)
          let maxErr = 0;
          if (tryMethod === 'trap' && hPrev > 0 && hTry > hMin * 2) {
            for (let i = 0; i < n; i++) {
              const vi = denseWorkZ![i]!;
              const vp = vPred[i]!;
              const scaleV = 2e-3 * Math.max(Math.abs(vi), Math.abs(vp)) + 2e-3;
              const err = Math.abs(vi - vp) / scaleV;
              if (err > maxErr) maxErr = err;
            }
            if (maxErr > 4.0 && hTry > dtEff * 0.5) {
              hTry = Math.max(dtEff * 0.5, hTry * 0.5);
              hitBp = false;
              continue;
            }
          }

          // Accept step!
          vPrev.set(stateV);
          iPrev.set(stateI);
          vBeforePrev.set(stateV);
          for (let i = 0; i < n; i++) stateV[i] = denseWorkZ![i]!;
          for (let b = 0; b < nb; b++) stateI[b] = denseWorkZ![n + b]!;
          stateVd.set(adCurVd);
          stateVb.set(adCurVb);
          stateVm.set(adCurVm);

          if (method === 'trap') {
            for (let c = 0; c < this.caps.length; c++) {
              const ci = capI[c]!;
              const cj = capJ[c]!;
              const dv = (ci >= 0 ? stateV[ci]! : 0) - (cj >= 0 ? stateV[cj]! : 0)
                - ((ci >= 0 ? vPrev[ci]! : 0) - (cj >= 0 ? vPrev[cj]! : 0));
              stateIc[c] = tryMethod === 'be' ? (capVal[c]! / hTry) * dv : (2 * capVal[c]! / hTry) * dv - stateIc[c]!;
            }
            for (let l = 0; l < this.inds.length; l++) {
              const li = indI[l]!;
              const lj = indJ[l]!;
              stateVl[l] = (li >= 0 ? stateV[li]! : 0) - (lj >= 0 ? stateV[lj]! : 0);
            }
          }

          // Interpolate onto exact requested .tran output grid points in (t, tNext]
          const tPrev = t;
          t = tNext;
          const invSpan = 1 / hTry;
          while (nextOutStep <= steps) {
            const tOut = nextOutStep * dtEff;
            if (tOut > t + tTol) break;
            const alpha = Math.max(0, Math.min(1, (tOut - tPrev) * invSpan));
            const outIdx = nextOutStep - firstIndex;
            if (outIdx >= 0 && outIdx < outLen) {
              times[outIdx] = tOut;
              const oneMinus = 1 - alpha;
              for (let i = 0; i < n; i++) nodeSamples[i]![outIdx] = vPrev[i]! * oneMinus + stateV[i]! * alpha;
              for (let b = 0; b < nb; b++) branchSamples[b]![outIdx] = iPrev[b]! * oneMinus + stateI[b]! * alpha;
            }
            nextOutStep++;
          }

          hPrev = hTry;
          totalAccepted++;
          // Update next step size
          if (hitBp && t < tstop - tTol) {
            // Just landed on a breakpoint: damp next step with BE and cap step to resolve edge
            forceBe = true;
            const nextEdge = bpIdx + 1 < bps.length ? bps[bpIdx + 1]! - t : dtEff;
            h = Math.max(hMin, Math.min(dtEff, nextEdge > 0 ? nextEdge : dtEff));
          } else {
            forceBe = false;
            if (itersUsed <= 6 && maxErr < 0.5) {
              h = Math.min(hMax, Math.max(hTry * 1.6, dtEff * 0.5));
            } else if (itersUsed > 14 || maxErr > 2.0) {
              h = Math.max(dtEff * 0.25, hTry * 0.75);
            } else {
              h = Math.min(hMax, Math.max(hTry * 1.25, dtEff * 0.5));
            }
          }
          accepted = true;
          break;
        }
        if (!accepted) throw new Error(`transient Newton did not converge at t=${t}`);
      }

      // Fill any final sample clipped by floating-point rounding
      while (nextOutStep <= steps) {
        const outIdx = nextOutStep - firstIndex;
        if (outIdx >= 0 && outIdx < outLen) {
          times[outIdx] = nextOutStep * dtEff;
          for (let i = 0; i < n; i++) nodeSamples[i]![outIdx] = stateV[i]!;
          for (let b = 0; b < nb; b++) branchSamples[b]![outIdx] = stateI[b]!;
        }
        nextOutStep++;
      }

      const voltages: Record<string, Float64Array> = {};
      this.nodes.forEach((name, i) => (voltages[name] = nodeSamples[i]!));
      const branchCurrents: Record<string, Float64Array> = {};
      branches.forEach((e, i) => (branchCurrents[e.name] = branchSamples[i]!));
      return { times, voltages, branchCurrents, warnings };
    }

    // Reusable substep recovery buffers
    const subCurV = new Float64Array(n);
    const subCurI = new Float64Array(nb);
    const subCurIc = new Float64Array(this.caps.length);
    const subCurVl = new Float64Array(this.inds.length);
    const subCurVd = new Float64Array(stateVd.length);
    const subCurVb = new Float64Array(stateVb.length);
    const subCurVm = new Float64Array(stateVm.length);
    const subLastX = new Float64Array(size);

    // Collect discontinuous sources (PULSE/PWL) for SPICE-style breakpoint damping:
    // stepping across a hard switching edge with pure trapezoidal causes +/-2Δt
    // ringing on inductors/capacitors; taking 1 Backward-Euler step at transitions
    // eliminates ringing while preserving 2nd-order accuracy everywhere else.
    const pulseSources = nonlinear
      ? this.elements.filter((e) => (e.kind === 'V' || e.kind === 'I') && (e.source?.kind === 'pulse' || e.source?.kind === 'pwl'))
      : [];
    const prevSrcVals = new Float64Array(pulseSources.length);
    for (let p = 0; p < pulseSources.length; p++) prevSrcVals[p] = this.sourceAt(pulseSources[p]!, 0);
    let dampNextStep = false;

    for (let step = 0; step < steps; step++) {
      const tTarget = (step + 1) * dtEff;
      let isTransition = false;
      for (let p = 0; p < pulseSources.length; p++) {
        const curVal = this.sourceAt(pulseSources[p]!, tTarget);
        if (curVal !== prevSrcVals[p]!) {
          isTransition = true;
          prevSrcVals[p] = curVal;
        }
      }
      const useBeStep = method === 'be' || step === 0 || isTransition || dampNextStep;
      const stepMethod: 'be' | 'trap' = useBeStep ? 'be' : 'trap';
      dampNextStep = isTransition;
      prevV.set(stateV);

      let x: Float64Array;
      let usedStepHalving = false;
      if (!nonlinear) {
        if (useDense) {
          this.fillDenseLinearRhs('tran', denseWorkZ!, tranBidx, n, dtEff, stepMethod, tTarget, stateV, stateI, stateIc, stateVl);
          if (stepMethod === 'trap') {
            denseLuSolveInPlace(denseBaseTrap!, size, denseTrapIpiv!, denseWorkZ!);
          } else {
            denseLuSolveInPlace(denseBaseBe!, size, denseLuIpiv!, denseWorkZ!);
          }
          x = denseWorkZ!;
        } else {
          const needMatrix = step === 0 || (method === 'trap' && step === 1);
          if (needMatrix) {
            const { A, z } = this.assembleReal('tran', {
              dt: dtEff,
              method: stepMethod,
              stateV,
              stateI,
              stateIc,
              stateVl,
              time: tTarget,
            });
            linearCsc = A.build();
            x = this.solveRealCsc(linearCsc, z);
            luReady = true;
          } else {
            const z = this.assembleRhsReal({
              dt: dtEff,
              method: stepMethod,
              stateV,
              stateI,
              stateIc,
              stateVl,
              time: tTarget,
              nodeIdx: flatNodeIdx,
              bidx: tranBidx,
              branches,
            });
            x = this.solveRealCsc(linearCsc!, z, luReady);
          }
        }
      } else {
        const primary = solveNonlinearSubstep(
          dtEff,
          tTarget,
          stepMethod,
          stateV,
          stateI,
          stateIc,
          stateVl,
          stateVd,
          stateVb,
          stateVm,
          0,
          35,
        );
        if (primary.ok) {
          x = primary.x;
          stateVd.set(primary.vd);
          stateVb.set(primary.vb);
          stateVm.set(primary.vm);
        } else {
          // Adaptive step-halving retry (up to 64 substeps with Backward Euler damping)
          // to cross stiff switching edges without failing the entire transient.
          let recovered = false;
          x = subLastX;
          for (const subCount of [2, 4, 8, 16, 32, 64]) {
            const subDt = dtEff / subCount;
            let subBaseA: Float64Array | undefined;
            if (useDense) {
              subBaseA = denseSubBaseCache.get(subCount);
              if (!subBaseA) {
                subBaseA = this.buildDenseLinearBase('tran', size, subDt, 'be').baseA;
                denseSubBaseCache.set(subCount, subBaseA);
              }
            }
            subCurV.set(stateV);
            subCurI.set(stateI);
            subCurIc.set(stateIc);
            subCurVl.set(stateVl);
            subCurVd.set(stateVd);
            subCurVb.set(stateVb);
            subCurVm.set(stateVm);
            let allOk = true;
            for (let sub = 0; sub < subCount; sub++) {
              const subTime = step * dtEff + (sub + 1) * subDt;
              const res = solveNonlinearSubstep(
                subDt,
                subTime,
                'be',
                subCurV,
                subCurI,
                subCurIc,
                subCurVl,
                subCurVd,
                subCurVb,
                subCurVm,
                1e-12,
                50,
                subBaseA,
              );
              if (!res.ok) {
                allOk = false;
                break;
              }
              subLastX.set(res.x);
              for (let c = 0; c < this.caps.length; c++) {
                const ci = capI[c]!;
                const cj = capJ[c]!;
                const dv = (ci >= 0 ? subLastX[ci]! : 0) - (cj >= 0 ? subLastX[cj]! : 0)
                  - ((ci >= 0 ? subCurV[ci]! : 0) - (cj >= 0 ? subCurV[cj]! : 0));
                subCurIc[c] = (capVal[c]! / subDt) * dv;
              }
              for (let i = 0; i < n; i++) subCurV[i] = subLastX[i]!;
              for (let b = 0; b < nb; b++) subCurI[b] = subLastX[n + b]!;
              for (let l = 0; l < this.inds.length; l++) {
                const li = indI[l]!;
                const lj = indJ[l]!;
                subCurVl[l] = (li >= 0 ? subCurV[li]! : 0) - (lj >= 0 ? subCurV[lj]! : 0);
              }
              subCurVd.set(res.vd);
              subCurVb.set(res.vb);
              subCurVm.set(res.vm);
            }
            if (allOk) {
              x = subLastX;
              stateVd.set(subCurVd);
              stateVb.set(subCurVb);
              stateVm.set(subCurVm);
              recovered = true;
              usedStepHalving = true;
              break;
            }
          }
          if (!recovered) throw new Error(`transient Newton did not converge at t=${tTarget}`);
        }
      }

      for (let i = 0; i < n; i++) stateV[i] = x[i]!;
      for (let b = 0; b < nb; b++) stateI[b] = x[n + b]!;
      if (method === 'trap') {
        if (usedStepHalving) {
          stateIc.set(subCurIc);
          dampNextStep = true;
        } else {
          for (let c = 0; c < this.caps.length; c++) {
            const ci = capI[c]!;
            const cj = capJ[c]!;
            const dv = (ci >= 0 ? stateV[ci]! : 0) - (cj >= 0 ? stateV[cj]! : 0)
              - ((ci >= 0 ? prevV[ci]! : 0) - (cj >= 0 ? prevV[cj]! : 0));
            stateIc[c] = stepMethod === 'be' ? (capVal[c]! / dtEff) * dv : (2 * capVal[c]! / dtEff) * dv - stateIc[c]!;
          }
        }
        for (let l = 0; l < this.inds.length; l++) {
          const li = indI[l]!;
          const lj = indJ[l]!;
          stateVl[l] = (li >= 0 ? stateV[li]! : 0) - (lj >= 0 ? stateV[lj]! : 0);
        }
      }

      // 只保存 tstart 之后的采样（内部积分不跳过：固定步长引擎没有稳态捷径）。
      const outIdx = step + 1 - firstIndex;
      if (outIdx >= 0) {
        times[outIdx] = tTarget;
        for (let i = 0; i < n; i++) nodeSamples[i]![outIdx] = stateV[i]!;
        for (let b = 0; b < nb; b++) branchSamples[b]![outIdx] = stateI[b]!;
      }
    }

    const voltages: Record<string, Float64Array> = {};
    this.nodes.forEach((name, i) => (voltages[name] = nodeSamples[i]!));
    const branchCurrents: Record<string, Float64Array> = {};
    branches.forEach((e, i) => (branchCurrents[e.name] = branchSamples[i]!));
    return { times, voltages, branchCurrents, warnings };
  }

  solveAc(freqs: ArrayLike<number>): AcResult {
    const nf = freqs.length;
    const n = this.nodes.length;
    const times = new Float64Array(nf);
    const nodeRe = this.nodes.map(() => new Float64Array(nf));
    const nodeIm = this.nodes.map(() => new Float64Array(nf));
    // Linearize nonlinear devices at the DC operating point first; the resulting
    // real stamps are part of the base matrix. The position-table fast path is
    // disabled for such circuits because its base reconstruction predates the
    // small-signal stamps.
    const small = this.acSmallSignalStamps();
    if (small) this.acFastDisabled = true;
    const { branches, entries } = this.acAssemblyPlan();
    this.lastBranches = branches;
    const size = n + branches.length;
    const branchRe = branches.map(() => new Float64Array(nf));
    const branchIm = branches.map(() => new Float64Array(nf));

    if (size > 0 && size <= this.denseFastThreshold) {
      // Zero-allocation dense complex fast path (covers both linear and linearized nonlinear circuits).
      const baseRe = new Float64Array(size * size);
      const baseIm = new Float64Array(size * size);
      const baseZRe = new Float64Array(size);
      const baseZIm = new Float64Array(size);
      const varyingC: Array<{ ii: number; jj: number; val: number }> = [];
      const varyingL: Array<{ ii: number; jj: number; val: number }> = [];

      const emitDense: AcEmitter = {
        pair: (e, i, j, code, sign) => {
          if (code === AC_COEF_C || code === AC_COEF_L) return;
          acCoeff(code, e, 0, 1);
          baseRe[i * size + j]! += sign * AC_COEF[0]!;
          baseIm[i * size + j]! += sign * AC_COEF[1]!;
        },
        rhs: (e, i, code, sign) => {
          acCoeff(code, e, 0, 1);
          baseZRe[i]! += sign * AC_COEF[0]!;
          baseZIm[i]! += sign * AC_COEF[1]!;
        },
      };
      for (const entry of entries) {
        if (entry.e.kind === 'C') {
          varyingC.push({ ii: entry.ii, jj: entry.jj, val: entry.e.value });
        } else if (entry.e.kind === 'L') {
          varyingL.push({ ii: entry.ii, jj: entry.jj, val: entry.e.value });
        } else {
          emitAcEntry(entry, emitDense);
        }
      }
      if (small) {
        const addG = (i: number, j: number, g: number): void => {
          if (i >= 0) baseRe[i * size + i]! += g;
          if (j >= 0) baseRe[j * size + j]! += g;
          if (i >= 0 && j >= 0) {
            baseRe[i * size + j]! -= g;
            baseRe[j * size + i]! -= g;
          }
        };
        const addVccs = (r1: number, r2: number, c1: number, c2: number, g: number): void => {
          if (r1 >= 0 && c1 >= 0) baseRe[r1 * size + c1]! += g;
          if (r1 >= 0 && c2 >= 0) baseRe[r1 * size + c2]! -= g;
          if (r2 >= 0 && c1 >= 0) baseRe[r2 * size + c1]! -= g;
          if (r2 >= 0 && c2 >= 0) baseRe[r2 * size + c2]! += g;
        };
        for (const d of small.diodes) {
          addG(d.a, d.c, d.gd);
          if (d.cd > 0) varyingC.push({ ii: d.a, jj: d.c, val: d.cd });
        }
        for (const q of small.bjts) {
          addG(q.b, q.e, q.gbe);
          addG(q.b, q.c, q.gbc);
          addVccs(q.c, q.e, q.b, q.e, q.gm);
          addVccs(q.c, q.e, q.b, q.c, -q.gmr);
        }
        for (const m of small.mosfets) {
          addVccs(m.d, m.s, m.g, m.s, m.gm);
          addVccs(m.d, m.s, m.d, m.s, m.gds);
          if (m.gmb !== 0) addVccs(m.d, m.s, m.b, m.s, m.gmb);
        }
      }

      const workRe = new Float64Array(size * size);
      const workIm = new Float64Array(size * size);
      const workZRe = new Float64Array(size);
      const workZIm = new Float64Array(size);

      for (let f = 0; f < nf; f++) {
        const freq = freqs[f]!;
        times[f] = freq;
        const w = 2 * Math.PI * freq;
        workRe.set(baseRe);
        workIm.set(baseIm);
        workZRe.set(baseZRe);
        workZIm.set(baseZIm);

        for (let k = 0; k < varyingC.length; k++) {
          const item = varyingC[k]!;
          const yIm = w * item.val;
          const ii = item.ii;
          const jj = item.jj;
          if (ii >= 0) workIm[ii * size + ii]! += yIm;
          if (jj >= 0) workIm[jj * size + jj]! += yIm;
          if (ii >= 0 && jj >= 0) {
            workIm[ii * size + jj]! -= yIm;
            workIm[jj * size + ii]! -= yIm;
          }
        }
        for (let k = 0; k < varyingL.length; k++) {
          const item = varyingL[k]!;
          const yIm = -1 / (w * item.val);
          const ii = item.ii;
          const jj = item.jj;
          if (ii >= 0) workIm[ii * size + ii]! += yIm;
          if (jj >= 0) workIm[jj * size + jj]! += yIm;
          if (ii >= 0 && jj >= 0) {
            workIm[ii * size + jj]! -= yIm;
            workIm[jj * size + ii]! -= yIm;
          }
        }

        if (!denseComplexSolveInPlace(workRe, workIm, size, workZRe, workZIm)) {
          throw new Error('complex matrix factorization failed: singular matrix');
        }
        for (let i = 0; i < n; i++) {
          nodeRe[i]![f] = workZRe[i]!;
          nodeIm[i]![f] = workZIm[i]!;
        }
        for (let b = 0; b < branches.length; b++) {
          branchRe[b]![f] = workZRe[n + b]!;
          branchIm[b]![f] = workZIm[n + b]!;
        }
      }
    } else {
      for (let f = 0; f < nf; f++) {
        const freq = freqs[f]!;
        times[f] = freq;
        const sIm = 2 * Math.PI * freq;
        let x: { re: Float64Array; im: Float64Array };
        if (this.acFast) {
          // Fast path: reused pattern, constant part computed once, only C/L
          // contributions (and the factorization) change per frequency.
          const pattern = this.acFast;
          pattern.re.set(pattern.baseRe);
          pattern.im.set(pattern.baseIm);
          this.applyAcVarying(pattern.varying, sIm, pattern.re, pattern.im);
          x = this.factorizeFastAc(pattern);
        } else {
          const s = { re: 0, im: sIm };
          const { A, zRe, zIm } = this.assembleAc(s, small);
          const csc = A.build();
          x = this.factorizeAndSolveComplex(size, csc.indptr, csc.indices, csc.re, csc.im, zRe, zIm);
          if (f === 0 && !this.acFastDisabled) {
            // Derive the position table from the matrix we just solved, then use it
            // for the remaining frequencies (guarded by an exactness check).
            this.acFast = this.buildAcFast(csc, s, entries, size);
            if (!this.acFast) this.acFastDisabled = true;
          }
        }
        for (let i = 0; i < n; i++) {
          nodeRe[i]![f] = x.re[i]!;
          nodeIm[i]![f] = x.im[i]!;
        }
        for (let b = 0; b < branches.length; b++) {
          branchRe[b]![f] = x.re[n + b]!;
          branchIm[b]![f] = x.im[n + b]!;
        }
      }
    }

    const voltages: Record<string, { re: Float64Array; im: Float64Array }> = {};
    this.nodes.forEach((name, i) => (voltages[name] = { re: nodeRe[i]!, im: nodeIm[i]! }));
    const branchCurrents: Record<string, { re: Float64Array; im: Float64Array }> = {};
    branches.forEach((e, b) => (branchCurrents[e.name] = { re: branchRe[b]!, im: branchIm[b]! }));
    return { freqs: times, voltages, branchCurrents };
  }

  /** Log/linear sweep matching SPICE `.ac dec|oct|lin`. */
  acSweep(fmin: number, fmax: number, ppd = 10, scale: 'dec' | 'oct' | 'lin' = 'dec'): AcResult {
    if (!(fmin > 0) || !(fmax > fmin)) throw new Error('AC sweep needs 0 < fmin < fmax');
    let freqs: number[];
    if (scale === 'lin') {
      const points = Math.max(2, ppd);
      freqs = Array.from({ length: points }, (_, i) => fmin + (fmax - fmin) * i / (points - 1));
    } else {
      const ratio = scale === 'oct' ? Math.log2(fmax / fmin) : Math.log10(fmax / fmin);
      const points = Math.max(2, Math.round(ppd * ratio) + 1);
      freqs = Array.from({ length: points }, (_, i) => fmin * Math.pow(fmax / fmin, i / (points - 1)));
    }
    return this.solveAc(freqs);
  }
}
