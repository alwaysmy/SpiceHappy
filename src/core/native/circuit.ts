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
  diodes: Array<{ a: number; c: number; gd: number }>;
  bjts: Array<{ c: number; b: number; e: number; gbe: number; gbc: number; gm: number; gmr: number }>;
  mosfets: Array<{ d: number; g: number; s: number; gm: number; gds: number }>;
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
      if (e.value === 0) throw new Error(`resistor ${e.name} has zero resistance`);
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

  private realCache: { indptr: Int32Array; indices: Int32Array; data: Float64Array; solver: SparseSolver } | undefined;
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
    return this.elements.filter((e) => {
      if (e.kind === 'V' || e.kind === 'E' || e.kind === 'H') return true;
      if (mode === 'init') return e.kind === 'C';
      return e.kind === 'L' && mode !== 'ac';
    });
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
      let tt = t - s.td;
      if (Number.isFinite(s.per) && s.per > 0) tt %= s.per;
      if (s.tr > 0 && tt < s.tr) return s.v1 + (s.v2 - s.v1) * (tt / s.tr);
      if (tt < s.tr + s.pw) return s.v2;
      if (s.tf > 0 && tt < s.tr + s.pw + s.tf) return s.v2 + (s.v1 - s.v2) * ((tt - s.tr - s.pw) / s.tf);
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
      vb?: Float64Array;
      vm?: Float64Array;
      sourceOverride?: { name: string; value: number };
      time?: number;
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
          if (e.value === 0) throw new Error(`resistor ${e.name} has zero resistance`);
          g(i, j, 1 / e.value);
          break;
        case 'I':
          cur(i, j, o.sourceOverride?.name === e.name
            ? o.sourceOverride.value
            : mode === 'dc'
              ? e.value
              : this.sourceAt(e, o.time ?? 0));
          break;
        case 'C':
          if (mode === 'init') {
            // UIC 一致性初值：电容 = 按 `.ic v(node)=x` 的电压差钉住的理想电压源
            // （未指定的节点按 0 V；无 `.ic` 时即原来的 0 V 初值）。
            const k = bidx.get(e.name);
            if (k === undefined) throw new Error(`capacitor ${e.name} has no initial-condition row`);
            const vcap = this.icVoltage(i) - this.icVoltage(j);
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
            const icCurrent = this.ic.inductorCurrents.get(e.name);
            if (icCurrent !== undefined && icCurrent !== 0) cur(i, j, icCurrent);
            break;
          }
          const k = bidx.get(e.name);
          if (k === undefined) throw new Error(`inductor ${e.name} has no branch row`);
          if (mode === 'dc') {
            branch(i, j, k, 0);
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
          const value = o.sourceOverride?.name === e.name
            ? o.sourceOverride.value
            : mode === 'dc'
              ? e.value
              : this.sourceAt(e, o.time ?? 0);
          branch(i, j, k, value);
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
      for (let d = 0; d < this.diodes.length; d++) {
        const e = this.diodes[d]!;
        const [i, j] = e.nodes as [string, string];
        const params = this.paramsOf(e);
        const isat = params['is'] ?? DEFAULT_IS;
        const nvt = (params['n'] ?? DEFAULT_N) * VT;
        const vdi = o.vd?.[d] ?? 0;
        const bv = params['bv'];
        const ibv = params['ibv'] ?? 1e-3; // SPICE default IBV, not IS
        // Forward/reverse Shockley current (junction voltage is clamped only in
        // the forward exponential to avoid overflow).
        const v = Math.max(Math.min(vdi, 40 * nvt), -50 * nvt);
        const ex = Math.exp(v / nvt);
        let idd = isat * (ex - 1);
        let gd = isat / nvt * ex;
        if (bv !== undefined && bv > 0 && ibv > 0) {
          // Reverse breakdown (Zener/avalanche) as a *continuous* exponential
          // knee: i_bd = -IBV * exp(-(vd + BV)/(N*VT)). Unlike a hard
          // if(vd < -BV) switch this is smooth through the knee, so damped
          // Newton converges instead of oscillating across the discontinuity.
          // At vd = -BV it is -IBV; for vd > -BV it decays as the physical
          // reverse leakage tail and is negligible by 0 V.
          const eb = Math.exp(Math.max(Math.min(-(vdi + bv) / nvt, 60), -60));
          const ib = ibv * eb;
          idd -= ib;
          gd += ib / nvt;
        }
        g(i, j, gd);
        cur(i, j, idd - gd * vdi);
      }

      for (let q = 0; q < this.bjts.length; q++) {
        const e = this.bjts[q]!;
        const [c, b, em] = e.nodes as [string, string, string];
        const params = this.paramsOf(e);
        const isat = params['is'] ?? DEFAULT_IS;
        const bf = params['bf'] ?? 100;
        const br = params['br'] ?? 1;
        const vbe = o.vb?.[2 * q] ?? 0;
        const vbc = o.vb?.[2 * q + 1] ?? 0;
        const exb = Math.exp(Math.max(Math.min(vbe / VT, 40), -50));
        const exc = Math.exp(Math.max(Math.min(vbc / VT, 40), -50));
        const ibe = isat / bf * (exb - 1);
        const ibc = isat / br * (exc - 1);
        const gbe = isat / bf / VT * exb;
        const gbc = isat / br / VT * exc;
        const gm = isat / VT * exb;
        const gmr = isat / VT * exc;
        g(b, em, gbe);
        cur(b, em, ibe - gbe * vbe);
        g(b, c, gbc);
        cur(b, c, ibc - gbc * vbc);
        cur(c, em, isat * (exb - exc) - gm * vbe + gmr * vbc);
        vccs(c, em, b, em, gm);
        vccs(c, em, b, c, -gmr);
      }

      for (let m = 0; m < this.mosfets.length; m++) {
        const e = this.mosfets[m]!;
        const [d, gate, s, bulk] = e.nodes as [string, string, string, string];
        const params = this.paramsOf(e);
        const vto = params['vto'] ?? 1;
        const kp = params['kp'] ?? 1e-3;
        const lam = params['lambda'] ?? 0;
        const vgs = o.vm?.[2 * m] ?? 0;
        const vds = o.vm?.[2 * m + 1] ?? 0;
        const vov = vgs - vto;
        let idd = 0;
        let gm = 0;
        let gds = 0;
        if (vov <= 0) {
          idd = 0;
        } else if (vds < vov) {
          idd = kp * (vov * vds - 0.5 * vds * vds) * (1 + lam * vds);
          gm = kp * vds * (1 + lam * vds);
          gds = kp * (vov - vds) * (1 + lam * vds) + kp * (vov * vds - 0.5 * vds * vds) * lam;
        } else {
          idd = 0.5 * kp * vov * vov * (1 + lam * vds);
          gm = kp * vov * (1 + lam * vds);
          gds = 0.5 * kp * vov * vov * lam;
        }
        cur(d, s, idd - gm * vgs - gds * vds);
        vccs(d, s, gate, s, gm);
        vccs(d, s, d, s, gds);
        void bulk;
      }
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
    for (const e of this.diodes) {
      const [a, c] = e.nodes as [string, string];
      const params = this.paramsOf(e);
      const isat = params['is'] ?? DEFAULT_IS;
      const nvt = (params['n'] ?? DEFAULT_N) * VT;
      const vd = v(a) - v(c);
      const vc = Math.max(Math.min(vd, 40 * nvt), -50 * nvt);
      let gd = (isat / nvt) * Math.exp(vc / nvt);
      const bv = params['bv'];
      const ibv = params['ibv'] ?? 1e-3;
      if (bv !== undefined && bv > 0 && ibv > 0) {
        const ib = ibv * Math.exp(Math.max(Math.min(-(vd + bv) / nvt, 60), -60));
        gd += ib / nvt;
      }
      diodes.push({ a: idx(a), c: idx(c), gd });
    }
    const bjts: AcSmallSignal['bjts'] = [];
    for (const e of this.bjts) {
      const [c, b, em] = e.nodes as [string, string, string];
      const params = this.paramsOf(e);
      const isat = params['is'] ?? DEFAULT_IS;
      const bf = params['bf'] ?? 100;
      const br = params['br'] ?? 1;
      const vbe = v(b) - v(em);
      const vbc = v(b) - v(c);
      const exb = Math.exp(Math.max(Math.min(vbe / VT, 40), -50));
      const exc = Math.exp(Math.max(Math.min(vbc / VT, 40), -50));
      bjts.push({
        c: idx(c),
        b: idx(b),
        e: idx(em),
        gbe: isat / bf / VT * exb,
        gbc: isat / br / VT * exc,
        gm: isat / VT * exb,
        gmr: isat / VT * exc,
      });
    }
    const mosfets: AcSmallSignal['mosfets'] = [];
    for (const e of this.mosfets) {
      const [d, gate, s] = e.nodes as [string, string, string];
      const params = this.paramsOf(e);
      const vto = params['vto'] ?? 1;
      const kp = params['kp'] ?? 1e-3;
      const lam = params['lambda'] ?? 0;
      const vgs = v(gate) - v(s);
      const vds = v(d) - v(s);
      const vov = vgs - vto;
      let gm = 0;
      let gds = 0;
      if (vov > 0) {
        if (vds < vov) {
          gm = kp * vds * (1 + lam * vds);
          gds = kp * (vov - vds) * (1 + lam * vds) + kp * (vov * vds - 0.5 * vds * vds) * lam;
        } else {
          gm = kp * vov * (1 + lam * vds);
          gds = 0.5 * kp * vov * vov * lam;
        }
      }
      mosfets.push({ d: idx(d), g: idx(gate), s: idx(s), gm, gds });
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
      for (const d of small.diodes) addG(d.a, d.c, d.gd);
      for (const q of small.bjts) {
        addG(q.b, q.e, q.gbe);
        addG(q.b, q.c, q.gbc);
        addVccs(q.c, q.e, q.b, q.e, q.gm);
        addVccs(q.c, q.e, q.b, q.c, -q.gmr);
      }
      for (const m of small.mosfets) {
        addVccs(m.d, m.s, m.g, m.s, m.gm);
        addVccs(m.d, m.s, m.d, m.s, m.gds);
      }
    }
    return { A, zRe, zIm };
  }
  // ---- solving ------------------------------------------------------------

  private solveReal(A: RealCscBuilder, z: Float64Array): Float64Array {
    return this.solveRealCsc(A.build(), z);
  }

  private solveRealCsc(
    csc: { indptr: Int32Array; indices: Int32Array; data: Float64Array },
    z: Float64Array,
    assumeSameLu = false,
  ): Float64Array {
    const { indptr, indices, data } = csc;
    const n = indptr.length - 1;
    let solver: SparseSolver;
    if (assumeSameLu && this.realCache) {
      solver = this.realCache.solver;
    } else if (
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
    let residual = 0;
    const acc = new Float64Array(n);
    for (let j = 0; j < n; j++) {
      for (let k = indptr[j]!; k < indptr[j + 1]!; k++) {
        acc[indices[k]!]! += data[k]! * x[j]!;
      }
    }
    let scale = 1;
    for (let i = 0; i < n; i++) {
      residual = Math.max(residual, Math.abs(acc[i]! - z[i]!));
      scale = Math.max(scale, Math.abs(z[i]!));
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
    let vm = new Float64Array(this.mosfets.length * 2);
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
        if (touched([c, b, em])) {
          vb[2 * q] = guess(b) - guess(em);
          vb[2 * q + 1] = guess(b) - guess(c);
        }
      });
      this.mosfets.forEach((e, m) => {
        const [d, gate, s] = e.nodes as [string, string, string];
        if (touched([d, gate, s])) {
          vm[2 * m] = guess(gate) - guess(s);
          vm[2 * m + 1] = guess(d) - guess(s);
        }
      });
    }
    let x: Float64Array = new Float64Array(n);

    let converged = false;
    let iterations = 0;
    for (let iter = 0; iter < this.maxNewton; iter++) {
      iterations = iter + 1;
      const { A, z } = this.assembleReal(mode, { vd, vb, vm, ...(override ? { sourceOverride: override } : {}) });
      x = this.solveReal(A, z);
      const v = x.subarray(0, n);
      const nvd = new Float64Array(vd.length);
      for (let d = 0; d < this.diodes.length; d++) {
        const e = this.diodes[d]!;
        const next = this.nodeVoltage(v, e.nodes[0]!) - this.nodeVoltage(v, e.nodes[1]!);
        const bv = this.paramsOf(e)['bv'];
        nvd[d] = NativeCircuit.limit(next, vd[d]!, 0.2);
      }
      const nvb = new Float64Array(vb.length);
      for (let q = 0; q < this.bjts.length; q++) {
        const e = this.bjts[q]!;
        const [c, b, em] = e.nodes as [string, string, string];
        nvb[2 * q] = NativeCircuit.limit(this.nodeVoltage(v, b) - this.nodeVoltage(v, em), vb[2 * q]!);
        nvb[2 * q + 1] = NativeCircuit.limit(this.nodeVoltage(v, b) - this.nodeVoltage(v, c), vb[2 * q + 1]!);
      }
      const nvm = new Float64Array(vm.length);
      for (let m = 0; m < this.mosfets.length; m++) {
        const e = this.mosfets[m]!;
        const [d, gate, s] = e.nodes as [string, string, string];
        nvm[2 * m] = NativeCircuit.limit(this.nodeVoltage(v, gate) - this.nodeVoltage(v, s), vm[2 * m]!);
        nvm[2 * m + 1] = NativeCircuit.limit(this.nodeVoltage(v, d) - this.nodeVoltage(v, s), vm[2 * m + 1]!);
      }
      let delta = 0;
      for (let i = 0; i < vd.length; i++) delta = Math.max(delta, Math.abs(nvd[i]! - vd[i]!));
      for (let i = 0; i < vb.length; i++) delta = Math.max(delta, Math.abs(nvb[i]! - vb[i]!));
      for (let i = 0; i < vm.length; i++) delta = Math.max(delta, Math.abs(nvm[i]! - vm[i]!));
      if (process.env['SPICEHAPPY_NATIVE_DEBUG']) console.error('ITER', iter, 'delta', delta, 'vd', Array.from(vd), 'nvd', Array.from(nvd), 'x', Array.from(v).slice(0,3));
      vd = nvd;
      vb = nvb;
      vm = nvm;
      if (delta < 1e-8) {
        converged = true;
        break;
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
      vm: new Float64Array(this.mosfets.length * 2),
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
        const icCurrent = e.kind === 'L' ? this.ic.inductorCurrents.get(e.name) : undefined;
        stateI[i] = icCurrent ?? initial.branchCurrents[e.name] ?? 0;
      });
    }
    let stateIc = new Float64Array(this.caps.length);
    let stateVl = new Float64Array(this.inds.length);
    let stateVd = new Float64Array(this.diodes.length);
    let stateVb = new Float64Array(this.bjts.length * 2);
    let stateVm = new Float64Array(this.mosfets.length * 2);
    // Newton state must start from the DC operating point (or the UIC initial
    // state), not zero: a 5.1 V zener cannot travel 5 V within the per-step
    // junction limit, so a zero start made every realistic zener .tran fail.
    this.diodes.forEach((e, d) => {
      stateVd[d] = this.nodeVoltage(stateV, e.nodes[0]!) - this.nodeVoltage(stateV, e.nodes[1]!);
    });
    this.bjts.forEach((e, q) => {
      const [c, b, em] = e.nodes as [string, string, string];
      stateVb[2 * q] = this.nodeVoltage(stateV, b) - this.nodeVoltage(stateV, em);
      stateVb[2 * q + 1] = this.nodeVoltage(stateV, b) - this.nodeVoltage(stateV, c);
    });
    this.mosfets.forEach((e, m) => {
      const [d, gate, s] = e.nodes as [string, string, string];
      stateVm[2 * m] = this.nodeVoltage(stateV, gate) - this.nodeVoltage(stateV, s);
      stateVm[2 * m + 1] = this.nodeVoltage(stateV, d) - this.nodeVoltage(stateV, s);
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
    let linearCsc: { indptr: Int32Array; indices: Int32Array; data: Float64Array } | undefined;
    let luReady = false;
    const flatNodeIdx = new Int32Array(this.elements.length * 2);
    this.elements.forEach((e, ei) => {
      for (let p = 0; p < 2; p++) {
        const name = e.nodes[p];
        const at = name === undefined ? undefined : this.index.get(name);
        flatNodeIdx[2 * ei + p] = at === undefined ? -1 : at;
      }
    });
    const tranBidx = new Map<string, number>();
    branches.forEach((e, i) => tranBidx.set(e.name, n + i));

    for (let step = 0; step < steps; step++) {
      const stepMethod: 'be' | 'trap' = method === 'trap' && step === 0 ? 'be' : method;
      const prevV = stateV.slice();

      let x: Float64Array;
      if (!nonlinear) {
        const needMatrix = step === 0 || (method === 'trap' && step === 1);
        if (needMatrix) {
          const { A, z } = this.assembleReal('tran', {
            dt: dtEff,
            method: stepMethod,
            stateV,
            stateI,
            stateIc,
            stateVl,
            time: (step + 1) * dtEff,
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
            time: (step + 1) * dtEff,
            nodeIdx: flatNodeIdx,
            bidx: tranBidx,
            branches,
          });
          x = this.solveRealCsc(linearCsc!, z, luReady);
        }
      } else {
        let vd = stateVd;
        let vb = stateVb;
        let vm = stateVm;
        let converged = false;
        x = new Float64Array(n + nb);
        for (let iter = 0; iter < 300; iter++) {
          const { A, z } = this.assembleReal('tran', { dt: dtEff, method: stepMethod, stateV, stateI, stateIc, stateVl, vd, vb, vm, time: (step + 1) * dtEff });
          x = this.solveReal(A, z);
          const v = x.subarray(0, n);
          const nvd = new Float64Array(vd.length);
          for (let d = 0; d < this.diodes.length; d++) {
            const e = this.diodes[d]!;
            const bv = this.paramsOf(e)['bv'];
            nvd[d] = NativeCircuit.limit(
              this.nodeVoltage(v, e.nodes[0]!) - this.nodeVoltage(v, e.nodes[1]!),
              vd[d]!,
              0.2,
            );
          }
          const nvb = new Float64Array(vb.length);
          for (let q = 0; q < this.bjts.length; q++) {
            const e = this.bjts[q]!;
            const [c, b, em] = e.nodes as [string, string, string];
            nvb[2 * q] = NativeCircuit.limit(this.nodeVoltage(v, b) - this.nodeVoltage(v, em), vb[2 * q]!);
            nvb[2 * q + 1] = NativeCircuit.limit(this.nodeVoltage(v, b) - this.nodeVoltage(v, c), vb[2 * q + 1]!);
          }
          const nvm = new Float64Array(vm.length);
          for (let m = 0; m < this.mosfets.length; m++) {
            const e = this.mosfets[m]!;
            const [d, gate, s] = e.nodes as [string, string, string];
            nvm[2 * m] = NativeCircuit.limit(this.nodeVoltage(v, gate) - this.nodeVoltage(v, s), vm[2 * m]!);
            nvm[2 * m + 1] = NativeCircuit.limit(this.nodeVoltage(v, d) - this.nodeVoltage(v, s), vm[2 * m + 1]!);
          }
          let delta = 0;
          for (let i = 0; i < vd.length; i++) delta = Math.max(delta, Math.abs(nvd[i]! - vd[i]!));
          for (let i = 0; i < vb.length; i++) delta = Math.max(delta, Math.abs(nvb[i]! - vb[i]!));
          for (let i = 0; i < vm.length; i++) delta = Math.max(delta, Math.abs(nvm[i]! - vm[i]!));
          vd = nvd;
          vb = nvb;
          vm = nvm;
          if (delta < 1e-8) {
            converged = true;
            break;
          }
        }
        if (!converged) throw new Error(`transient Newton did not converge at t=${(step + 1) * dtEff}`);
        stateVd = vd;
        stateVb = vb;
        stateVm = vm;
      }

      stateV = new Float64Array(x.subarray(0, n));
      stateI = new Float64Array(x.subarray(n, n + nb));
      if (method === 'trap') {
        const nIc = new Float64Array(this.caps.length);
        for (let c = 0; c < this.caps.length; c++) {
          const e = this.caps[c]!;
          const [i, j] = e.nodes as [string, string];
          const dv = this.nodeVoltage(stateV, i) - this.nodeVoltage(stateV, j)
            - (this.nodeVoltage(prevV, i) - this.nodeVoltage(prevV, j));
          nIc[c] = step === 0 ? (e.value / dtEff) * dv : (2 * e.value / dtEff) * dv - stateIc[c]!;
        }
        stateIc = nIc;
        const nVl = new Float64Array(this.inds.length);
        for (let l = 0; l < this.inds.length; l++) {
          const e = this.inds[l]!;
          nVl[l] = this.nodeVoltage(stateV, e.nodes[0]!) - this.nodeVoltage(stateV, e.nodes[1]!);
        }
        stateVl = nVl;
      }

      // 只保存 tstart 之后的采样（内部积分不跳过：固定步长引擎没有稳态捷径）。
      const outIdx = step + 1 - firstIndex;
      if (outIdx >= 0) {
        times[outIdx] = (step + 1) * dtEff;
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
