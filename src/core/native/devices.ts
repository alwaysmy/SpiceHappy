/**
 * Pure device evaluators, CSC matrix accumulators, and AC plan helpers
 * for the native MNA engine.
 */

import type { NativeElement } from './netlist.js';
import { evalBehavioralDual, type BehEvalContext, type CompiledBehavioralExpr } from './behavioral.js';

/** Exact CODATA 2018 Boltzmann constant / elementary charge (V/K). */
export const K_OVER_Q = 1.380649e-23 / 1.602176634e-19;
/** Nominal SPICE thermal voltage at T_nom = 27 °C (300.15 K): ~0.02586492578 V. */
export const VT = K_OVER_Q * 300.15;
export const DEFAULT_IS = 1e-14;
export const DEFAULT_N = 1.0;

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
export class RealCscBuilder {
  private readonly slotOf = new Map<number, number>();
  private readonly keys: number[] = [];
  private readonly values: number[] = [];

  constructor(readonly n: number) {}

  add(i: number, j: number, v: number): void {
    if (v === 0) return;
    if (!Number.isFinite(v)) {
      throw new Error(`non-finite MNA matrix entry (${v}) at (${i}, ${j})`);
    }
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

  /** Reserve a structural non-zero slot (i, j) even when its static value is 0. */
  reserve(i: number, j: number): void {
    if (i < 0 || j < 0) return;
    const key = i * this.n + j;
    if (!this.slotOf.has(key)) {
      this.slotOf.set(key, this.keys.length);
      this.keys.push(key);
      this.values.push(0);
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

/**
 * Pre-compiled CSC sparsity pattern for real DC/transient MNA matrices.
 *
 * Eliminates per-Newton `RealCscBuilder` Map lookups, column sorting, and
 * typed-array allocations. `indptr` and `indices` stay reference-identical
 * across every Newton iteration so `solveRealCsc` hits the O(1) symbolic
 * reuse fast path (`klu_refactor`).
 */
export class RealFastPattern {
  readonly n: number;
  readonly indptr: Int32Array;
  readonly indices: Int32Array;
  readonly baseData: Float64Array;
  readonly stepData: Float64Array;
  readonly data: Float64Array;
  readonly csc: { indptr: Int32Array; indices: Int32Array; data: Float64Array };
  private readonly slotMap: Map<number, number>[];

  constructor(builder: RealCscBuilder) {
    this.n = builder.n;
    const built = builder.build();
    this.indptr = built.indptr;
    this.indices = built.indices;
    this.baseData = built.data;
    this.stepData = new Float64Array(built.data.length);
    this.data = new Float64Array(built.data.length);
    this.csc = { indptr: this.indptr, indices: this.indices, data: this.data };
    this.slotMap = Array.from({ length: this.n }, () => new Map<number, number>());
    for (let j = 0; j < this.n; j++) {
      const start = this.indptr[j]!;
      const end = this.indptr[j + 1]!;
      const col = this.slotMap[j]!;
      for (let p = start; p < end; p++) {
        col.set(this.indices[p]!, p);
      }
    }
  }

  /** Resolve a structural CSC data index for (row, col), or -1 if grounded. */
  slot(r: number, c: number): number {
    if (r < 0 || c < 0) return -1;
    const idx = this.slotMap[c]?.get(r);
    if (idx === undefined) {
      throw new Error(`RealFastPattern: entry (${r}, ${c}) missing from symbolic sparsity pattern`);
    }
    return idx;
  }

  resetStepFromBase(): void {
    this.stepData.set(this.baseData);
  }

  resetWorkFromStep(): void {
    this.data.set(this.stepData);
  }
}

/** Complex counterpart of `RealCscBuilder` (AC matrices). */
export class ComplexCscBuilder {
  private readonly slotOf = new Map<number, number>();
  private readonly keys: number[] = [];
  private readonly reValues: number[] = [];
  private readonly imValues: number[] = [];

  constructor(readonly n: number) {}

  add(i: number, j: number, re: number, im: number): void {
    if (re === 0 && im === 0) return;
    if (!Number.isFinite(re) || !Number.isFinite(im)) {
      throw new Error(`non-finite complex MNA matrix entry (${re}, ${im}) at (${i}, ${j})`);
    }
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

export interface NonlinearCapCurrents {
  diodeI: Float64Array[];
  bjtIbe: Float64Array[];
  bjtIbc: Float64Array[];
  mosIgs: Float64Array[];
  mosIgd: Float64Array[];
  mosIgb: Float64Array[];
  mosIbd: Float64Array[];
  mosIbs: Float64Array[];
  jfetIgs: Float64Array[];
  jfetIgd: Float64Array[];
}

export interface TranResult {
  times: Float64Array;
  /** node name → samples (length = times.length) */
  voltages: Record<string, Float64Array>;
  branchCurrents: Record<string, Float64Array>;
  /** Exact integration companion-model currents for capacitors (name → samples). */
  capCurrents?: Record<string, Float64Array>;
  /** Exact integration companion-model displacement currents for nonlinear devices. */
  nlCapCurrents?: NonlinearCapCurrents;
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
export interface AcPlanEntry {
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
export interface AcSmallSignal {
  diodes: Array<{ a: number; c: number; gd: number; cd: number }>;
  bjts: Array<{ c: number; b: number; e: number; gbe: number; gbc: number; gm: number; gmr: number; cbe: number; cbc: number }>;
  mosfets: Array<{ d: number; g: number; s: number; b: number; gm: number; gds: number; gmb: number; gbd: number; gbs: number; cgs: number; cgd: number; cgb: number; cbd: number; cbs: number }>;
  jfetCaps: Array<{ g: number; s: number; d: number; cgs: number; cgd: number }>;
  triplets: Array<{ r: number; c: number; g: number }>;
}

/**
 * AC coefficient codes. One definition shared by the direct builder path and the
 * cached position-table path, so the two cannot diverge.
 */
export const AC_COEF_CONST = 0; // (1, 0) — voltage-source / VCVS / CCVS branch stamp
export const AC_COEF_R = 1; // (1/R, 0)
export const AC_COEF_C = 2; // (s.re*C, s.im*C)
export const AC_COEF_L = 3; // (ar/den, -ai/den) — see acCoeff
export const AC_COEF_VALUE = 4; // (e.value, 0) — E/G/F/H gain
export const AC_COEF_SOURCE = 5; // (acMag*cos, acMag*sin) — V/I source RHS

/** Scratch pair returned by `acCoeff` (no per-stamp object allocation). */
export const AC_COEF = new Float64Array(2);

/** Evaluate one AC coefficient pair into `AC_COEF`. */
export function acCoeff(code: number, e: NativeElement, sRe: number, sIm: number): void {
  switch (code) {
    case AC_COEF_CONST:
      AC_COEF[0] = 1;
      AC_COEF[1] = 0;
      return;
    case AC_COEF_R: {
      const r = e.value === 0 ? 1e-6 : e.value;
      AC_COEF[0] = 1 / r;
      AC_COEF[1] = 0;
      return;
    }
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
export interface AcEmitter {
  pair(e: NativeElement, i: number, j: number, code: number, sign: 1 | -1): void;
  rhs(e: NativeElement, i: number, code: number, sign: 1 | -1): void;
}

export function emitAcBranch(emit: AcEmitter, e: NativeElement, pi: number, mi: number, k: number): void {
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
export function emitAcEntry(entry: AcPlanEntry, emit: AcEmitter): void {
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
export interface AcVarWrite {
  /** data-array position in the cached CSC */
  pos: number;
  /** 0 = real part, 1 = imaginary part */
  comp: 0 | 1;
  sign: 1 | -1;
}

/** A C/L element plus the matrix writes it performs at every frequency. */
export interface AcVaryingElement {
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
export interface AcFastPattern {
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
  smallCaps?: Array<{ pos: number; cap: number }>;
}

export interface CompiledDiode {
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
  kf: number;
  af: number;
  hasCap: boolean;
}

export const EPS_OX = 3.453133e-11; // 3.9 * 8.854187817e-12 F/m (SPICE3f5)

export interface CompiledBjt {
  c: number;
  b: number;
  e: number;
  pol: number;
  isat: number;
  bf: number;
  br: number;
  vaf: number;
  varEarly: number;
  ikf: number;
  ikr: number;
  ise: number;
  vte: number;
  isc: number;
  vtc: number;
  vtf: number;
  vtr: number;
  vcrit: number;
  cje: number;
  vje: number;
  mje: number;
  cjc: number;
  vjc: number;
  mjc: number;
  fc: number;
  tf: number;
  tr: number;
  itf: number;
  vtfCap: number;
  xtf: number;
  kf: number;
  af: number;
  hasCap: boolean;
}

export interface CompiledMos {
  d: number;
  g: number;
  s: number;
  b: number;
  pol: number;
  isVdmos: boolean;
  mtriode: number;
  vto0: number;
  beta: number;
  lam: number;
  gamma: number;
  phi: number;
  isat: number;
  vt: number;
  vcrit: number;
  lEff: number;
  cox: number;
  noiseOxideCap: number;
  oxideCap: number;
  cgsOvl: number;
  cgdOvl: number;
  cgbOvl: number;
  cgdmax: number;
  cgdmin: number;
  vdmosA: number;
  cgsVdmos: number;
  czbd: number;
  czbs: number;
  pb: number;
  mj: number;
  fc: number;
  fcpb: number;
  f1: number;
  f2: number;
  f3: number;
  kf: number;
  af: number;
  hasCap: boolean;
}

/** Public transient integration methods selectable via `.options method=...` or `solveTran`. */
export type NativeTranMethod = 'be' | 'trap' | 'modtrap' | 'gear';

/** Per-step internal integrator (`modtrap` runs Trap internally + 3-point post-filter on output). */
export type StepIntegrator = 'be' | 'trap' | 'gear';

/**
 * Unified 1-step / 2-step companion coefficients for `dx/dt`:
 *   dx/dt ≈ a0 * x_n - (a1 * x_{n-1} - a2 * x_{n-2} + b1 * xdot_{n-1})
 * - BE:    a0 = 1/h,             a1 = 1/h,       a2 = 0,               b1 = 0
 * - Trap:  a0 = 2/h,             a1 = 2/h,       a2 = 0,               b1 = 1
 * - Gear2: a0 = (1+2r)/(h(1+r)), a1 = (1+r)/h,   a2 = r^2/(h(1+r)),    b1 = 0
 *   where r = h / hPrev (falls back to BE when hPrev <= 0).
 */
export interface StepIntegratorCoeffs {
  readonly method: StepIntegrator;
  readonly a0: number;
  readonly a1: number;
  readonly a2: number;
  readonly b1: number;
}

export function stepIntegratorCoeffs(
  method: StepIntegrator,
  dt: number,
  dtPrev = 0,
): StepIntegratorCoeffs {
  if (!(dt > 0) || !Number.isFinite(dt)) return { method: 'be', a0: 0, a1: 0, a2: 0, b1: 0 };
  if (method === 'trap') {
    const k = 2 / dt;
    return { method: 'trap', a0: k, a1: k, a2: 0, b1: 1 };
  }
  if (method === 'gear' && dtPrev > 0 && Number.isFinite(dtPrev)) {
    const invDt = 1 / dt;
    const invDtPrev = 1 / dtPrev;
    const invSum = 1 / (dt + dtPrev);
    return {
      method: 'gear',
      a0: invDt + invSum,
      a1: invDt + invDtPrev,
      a2: (dt * invSum) * invDtPrev,
      b1: 0,
    };
  }
  const k = 1 / dt;
  return { method: 'be', a0: k, a1: k, a2: 0, b1: 0 };
}

export interface NonlinearCapState {
  dQPrev: Float64Array;
  dQPrev2: Float64Array;
  dIPrev: Float64Array;
  bQbePrev: Float64Array;
  bQbePrev2: Float64Array;
  bIbePrev: Float64Array;
  bQbcPrev: Float64Array;
  bQbcPrev2: Float64Array;
  bIbcPrev: Float64Array;
  mQbdPrev: Float64Array;
  mQbdPrev2: Float64Array;
  mIbdPrev: Float64Array;
  mQbsPrev: Float64Array;
  mQbsPrev2: Float64Array;
  mIbsPrev: Float64Array;
  mQgdPrev: Float64Array;
  mQgdPrev2: Float64Array;
  mCgsPrev: Float64Array;
  mIgsPrev: Float64Array;
  mVgsPrev: Float64Array;
  mDqGsPrev: Float64Array;
  mCgdPrev: Float64Array;
  mIgdPrev: Float64Array;
  mVgdPrev: Float64Array;
  mDqGdPrev: Float64Array;
  mCgbPrev: Float64Array;
  mIgbPrev: Float64Array;
  mVgbPrev: Float64Array;
  mDqGbPrev: Float64Array;
  jQgsPrev: Float64Array;
  jQgsPrev2: Float64Array;
  jIgsPrev: Float64Array;
  jQgdPrev: Float64Array;
  jQgdPrev2: Float64Array;
  jIgdPrev: Float64Array;
}

/** Exact SPICE3 PN-junction depletion charge and capacitance. */
export function junctionDepletionChargeAndCap(
  v: number,
  cz: number,
  vj: number,
  mj: number,
  fc: number,
): { q: number; cap: number } {
  if (cz <= 0) return { q: 0, cap: 0 };
  const fcpb = fc * vj;
  if (v < fcpb) {
    const u = Math.max(1e-6, 1 - v / vj);
    const cap = cz * Math.pow(u, -mj);
    const q = Math.abs(1 - mj) < 1e-6
      ? -cz * vj * Math.log(u)
      : (cz * vj / (1 - mj)) * (1 - Math.pow(u, 1 - mj));
    return { q, cap };
  }
  const f1 = Math.pow(1 - fc, -1 - mj);
  const qFcpb = Math.abs(1 - mj) < 1e-6
    ? -cz * vj * Math.log(1 - fc)
    : (cz * vj / (1 - mj)) * (1 - Math.pow(1 - fc, 1 - mj));
  const f2 = 1 - fc * (1 + mj);
  const f3 = mj / vj;
  const dv = v - fcpb;
  const cap = cz * f1 * (f2 + f3 * v);
  const q = qFcpb + cz * f1 * (f2 * dv + 0.5 * f3 * (v * v - fcpb * fcpb));
  return { q, cap };
}

const BJT_EXP_MAX = 50;
const BJT_EXP_MIN = -50;
const BJT_E_MAX = Math.exp(BJT_EXP_MAX);
const BJT_E_MIN = Math.exp(BJT_EXP_MIN);

const BJT_GP_SCRATCH = {
  ibe: 0,
  ibc: 0,
  iCe: 0,
  gbe: 0,
  gbc: 0,
  gm: 0,
  gmr: 0,
  ifwd: 0,
  irev: 0,
  gmfRaw: 0,
  gmrRaw: 0,
};

/** Exact SPICE3f5 Gummel-Poon BJT DC currents and analytical partial derivatives. */
export function evalBjtGummelPoon(
  dev: CompiledBjt,
  vbe: number,
  vbc: number,
): {
  ibe: number;
  ibc: number;
  iCe: number;
  gbe: number;
  gbc: number;
  gm: number;
  gmr: number;
  ifwd: number;
  irev: number;
  gmfRaw: number;
  gmrRaw: number;
} {
  const eb = vbe / dev.vtf;
  let exb: number;
  let dexb: number;
  if (eb > BJT_EXP_MAX) {
    exb = BJT_E_MAX * (1 + eb - BJT_EXP_MAX);
    dexb = BJT_E_MAX;
  } else if (eb < BJT_EXP_MIN) {
    exb = BJT_E_MIN;
    dexb = 0;
  } else {
    exb = Math.exp(eb);
    dexb = exb;
  }
  const ec = vbc / dev.vtr;
  let exc: number;
  let dexc: number;
  if (ec > BJT_EXP_MAX) {
    exc = BJT_E_MAX * (1 + ec - BJT_EXP_MAX);
    dexc = BJT_E_MAX;
  } else if (ec < BJT_EXP_MIN) {
    exc = BJT_E_MIN;
    dexc = 0;
  } else {
    exc = Math.exp(ec);
    dexc = exc;
  }
  const isat = dev.isat;
  const ifwd = isat * (exb - 1);
  const irev = isat * (exc - 1);
  const gmfRaw = (isat / dev.vtf) * dexb;
  const gmrRaw = (isat / dev.vtr) * dexc;

  // Non-ideal B-E / B-C base recombination currents (ISE/NE, ISC/NC)
  let iben = 0;
  let gben = 0;
  if (dev.ise > 0) {
    const ebn = vbe / dev.vte;
    let exbn: number;
    let dexbn: number;
    if (ebn > BJT_EXP_MAX) {
      exbn = BJT_E_MAX * (1 + ebn - BJT_EXP_MAX);
      dexbn = BJT_E_MAX;
    } else if (ebn < BJT_EXP_MIN) {
      exbn = BJT_E_MIN;
      dexbn = 0;
    } else {
      exbn = Math.exp(ebn);
      dexbn = exbn;
    }
    iben = dev.ise * (exbn - 1);
    gben = (dev.ise / dev.vte) * dexbn;
  }
  let ibcn = 0;
  let gbcn = 0;
  if (dev.isc > 0) {
    const ecn = vbc / dev.vtc;
    let excn: number;
    let dexcn: number;
    if (ecn > BJT_EXP_MAX) {
      excn = BJT_E_MAX * (1 + ecn - BJT_EXP_MAX);
      dexcn = BJT_E_MAX;
    } else if (ecn < BJT_EXP_MIN) {
      excn = BJT_E_MIN;
      dexcn = 0;
    } else {
      excn = Math.exp(ecn);
      dexcn = excn;
    }
    ibcn = dev.isc * (excn - 1);
    gbcn = (dev.isc / dev.vtc) * dexcn;
  }

  const ibe = ifwd / dev.bf + iben + 1e-12 * vbe;
  const ibc = irev / dev.br + ibcn + 1e-12 * vbc;
  const gbe = gmfRaw / dev.bf + gben + 1e-12;
  const gbc = gmrRaw / dev.br + gbcn + 1e-12;

  const iBaseCe = isat * (exb - exc);

  if (dev.vaf <= 0 && dev.varEarly <= 0 && dev.ikf <= 0 && dev.ikr <= 0) {
    BJT_GP_SCRATCH.ibe = ibe;
    BJT_GP_SCRATCH.ibc = ibc;
    BJT_GP_SCRATCH.iCe = iBaseCe;
    BJT_GP_SCRATCH.gbe = gbe;
    BJT_GP_SCRATCH.gbc = gbc;
    BJT_GP_SCRATCH.gm = gmfRaw;
    BJT_GP_SCRATCH.gmr = gmrRaw;
    BJT_GP_SCRATCH.ifwd = ifwd;
    BJT_GP_SCRATCH.irev = irev;
    BJT_GP_SCRATCH.gmfRaw = gmfRaw;
    BJT_GP_SCRATCH.gmrRaw = gmrRaw;
    return BJT_GP_SCRATCH;
  }

  // SPICE3f5 Gummel-Poon base charge factor: qb = 0.5 * q1 * (1 + sqrt(1 + 4*q2))
  const invVaf = dev.vaf > 0 ? 1 / dev.vaf : 0;
  const invVar = dev.varEarly > 0 ? 1 / dev.varEarly : 0;
  const q1DenomRaw = 1 - vbc * invVaf - vbe * invVar;
  const q1Clamped = q1DenomRaw <= 0.1;
  const q1Denom = q1Clamped ? 0.1 : q1DenomRaw;
  const q1 = 1 / q1Denom;
  const dq1Dvbe = !q1Clamped && invVar > 0 ? q1 * q1 * invVar : 0;
  const dq1Dvbc = !q1Clamped && invVaf > 0 ? q1 * q1 * invVaf : 0;

  let qb: number;
  let dqbDvbe: number;
  let dqbDvbc: number;
  if (dev.ikf > 0 || dev.ikr > 0) {
    const q2 = (dev.ikf > 0 ? ifwd / dev.ikf : 0) + (dev.ikr > 0 ? irev / dev.ikr : 0);
    const dq2Dvbe = dev.ikf > 0 ? gmfRaw / dev.ikf : 0;
    const dq2Dvbc = dev.ikr > 0 ? gmrRaw / dev.ikr : 0;
    const arg = 1 + 4 * q2;
    const sqarg = arg > 1e-12 ? Math.sqrt(arg) : 1e-6;
    const dsqDq2 = arg > 1e-12 ? 2 / sqarg : 0;
    qb = 0.5 * q1 * (1 + sqarg);
    dqbDvbe = 0.5 * (dq1Dvbe * (1 + sqarg) + q1 * dsqDq2 * dq2Dvbe);
    dqbDvbc = 0.5 * (dq1Dvbc * (1 + sqarg) + q1 * dsqDq2 * dq2Dvbc);
  } else {
    qb = q1;
    dqbDvbe = dq1Dvbe;
    dqbDvbc = dq1Dvbc;
  }

  const invQb = 1 / qb;
  const invQb2 = invQb * invQb;
  const iCe = iBaseCe * invQb;
  const gm = (gmfRaw * qb - iBaseCe * dqbDvbe) * invQb2;
  const gmr = (gmrRaw * qb + iBaseCe * dqbDvbc) * invQb2;

  BJT_GP_SCRATCH.ibe = ibe;
  BJT_GP_SCRATCH.ibc = ibc;
  BJT_GP_SCRATCH.iCe = iCe;
  BJT_GP_SCRATCH.gbe = gbe;
  BJT_GP_SCRATCH.gbc = gbc;
  BJT_GP_SCRATCH.gm = gm;
  BJT_GP_SCRATCH.gmr = gmr;
  BJT_GP_SCRATCH.ifwd = ifwd;
  BJT_GP_SCRATCH.irev = irev;
  BJT_GP_SCRATCH.gmfRaw = gmfRaw;
  BJT_GP_SCRATCH.gmrRaw = gmrRaw;
  return BJT_GP_SCRATCH;
}

/** Linear-continuation exponential matching SPICE3 diode/BJT junction clamp. */
export function expLin(arg: number, maxArg: number): number {
  if (arg > maxArg) {
    const emax = Math.exp(maxArg);
    return emax * (1 + arg - maxArg);
  }
  if (arg < -maxArg) return Math.exp(-maxArg);
  return Math.exp(arg);
}

/** Exact SPICE3 Gummel-Poon BJT depletion + diffusion charge and capacitance. */
export function bjtChargeAndCap(
  dev: CompiledBjt,
  vbe: number,
  vbc: number,
  ifwd: number,
  irev: number,
  gmf: number,
  gmr: number,
): { qbe: number; cbe: number; cbeBc: number; qbc: number; cbc: number } {
  const depBe = dev.cje > 0
    ? junctionDepletionChargeAndCap(vbe, dev.cje, dev.vje, dev.mje, dev.fc)
    : { q: 0, cap: 0 };
  const depBc = dev.cjc > 0
    ? junctionDepletionChargeAndCap(vbc, dev.cjc, dev.vjc, dev.mjc, dev.fc)
    : { q: 0, cap: 0 };
  let tfEff = dev.tf;
  let cbeDiff = dev.tf * gmf;
  let cbeBc = 0;
  if (dev.tf > 0 && dev.xtf > 0 && ifwd > 0) {
    const rawExpArg = dev.vtfCap > 0 ? vbc / (1.44 * dev.vtfCap) : 0;
    const expArg = dev.vtfCap > 0 ? Math.max(-50, Math.min(40, rawExpArg)) : 0;
    const argtf = dev.xtf * Math.exp(expArg);
    const ratio = dev.itf > 0 ? ifwd / (ifwd + dev.itf) : 1;
    const temp = argtf * ratio * ratio;
    tfEff = dev.tf * (1 + temp);
    const dTempDif = dev.itf > 0 ? (2 * argtf * ratio * dev.itf) / ((ifwd + dev.itf) * (ifwd + dev.itf)) : 0;
    cbeDiff = (tfEff + dev.tf * ifwd * dTempDif) * gmf;
    if (dev.vtfCap > 0 && rawExpArg > -50 && rawExpArg < 40) {
      cbeBc = (dev.tf * ifwd * temp) / (1.44 * dev.vtfCap);
    }
  }
  return {
    qbe: tfEff * ifwd + depBe.q,
    cbe: cbeDiff + depBe.cap,
    cbeBc,
    qbc: dev.tr * irev + depBc.q,
    cbc: dev.tr * gmr + depBc.cap,
  };
}

/** Exact SPICE3f5 DEVqmeyer intrinsic gate capacitances (forward-mode vds >= 0). */
function evalMeyerIntrinsic(
  vgs: number,
  vds: number,
  von: number,
  phi: number,
  cox: number,
): [number, number, number] {
  if (cox <= 0) return [0, 0, 0];
  const vgst = vgs - von;
  if (vgst <= -phi) return [0, 0, cox];
  if (vgst <= -0.5 * phi) return [0, 0, (-vgst / phi) * cox];
  if (vgst <= 0) {
    return [(2 / 3) * cox * (1 + (2 * vgst) / phi), 0, (-vgst / phi) * cox];
  }
  const vdsat = vgst;
  if (vds >= vdsat) return [(2 / 3) * cox, 0, 0];
  const vddif = 2 * vdsat - vds;
  const vddif1 = vdsat - vds;
  const vddif2 = vddif * vddif;
  return [
    (2 / 3) * cox * (1 - (vddif1 * vddif1) / vddif2),
    (2 / 3) * cox * (1 - (vdsat * vdsat) / vddif2),
    0,
  ];
}

function evalMosVon(dev: CompiledMos, vsbEff: number): number {
  if (dev.gamma <= 0 || vsbEff === 0) return dev.vto0;
  const arg = Math.max(0.01, dev.phi + vsbEff);
  return dev.vto0 + dev.gamma * (Math.sqrt(arg) - Math.sqrt(dev.phi));
}

function evalMosJunction(
  v: number,
  cz: number,
  pb: number,
  mj: number,
  fcpb: number,
  f1: number,
  f2: number,
  f3: number,
): [number, number] {
  if (cz <= 0) return [0, 0];
  if (v < fcpb) {
    const arg = Math.max(1e-6, 1 - v / pb);
    const sarg = Math.pow(arg, -mj);
    const cap = cz * sarg;
    const q = Math.abs(1 - mj) > 1e-6
      ? (cz * pb * (1 - arg * sarg)) / (1 - mj)
      : -cz * pb * Math.log(arg);
    return [cap, q];
  }
  const cap = (cz / f2) * (f3 + (mj * v) / pb);
  const q = cz * f1 + (cz / f2) * (f3 * (v - fcpb) + (0.5 * mj * (v * v - fcpb * fcpb)) / pb);
  return [cap, q];
}

const VDMOS_C0 = Math.PI / (Math.PI + 2);

/** Exact LTspice VDMOS nonlinear gate-drain charge and capacitance. */
export function evalVdmosQgdCgd(
  vgd: number,
  cgdmax: number,
  cgdmin: number,
  a: number,
): { q: number; cap: number } {
  if (cgdmax <= 0 && cgdmin <= 0) return { q: 0, cap: 0 };
  const span = cgdmax - cgdmin;
  if (Math.abs(span) <= 1e-18 || a <= 0) {
    return { q: cgdmin * vgd, cap: cgdmin };
  }
  const u = a * vgd;
  let f: number;
  let intF: number;
  if (u >= 0) {
    f = VDMOS_C0 + (1 - VDMOS_C0) * Math.tanh(u);
    const logCosh = u > 20 ? u - Math.LN2 : Math.log(Math.cosh(u));
    intF = VDMOS_C0 * u + (1 - VDMOS_C0) * logCosh;
  } else {
    const atanU = Math.atan(u);
    f = VDMOS_C0 * (1 + (2 / Math.PI) * atanU);
    intF = VDMOS_C0 * (u + (2 / Math.PI) * (u * atanU - 0.5 * Math.log1p(u * u)));
  }
  return {
    cap: cgdmin + span * f,
    q: cgdmin * vgd + (span / a) * intF,
  };
}

/** Exact SPICE3f5 Level-1 Meyer gate + bulk junction capacitances & junction charges (and VDMOS Cgs/Cgd). */
export function evalMosCaps(
  dev: CompiledMos,
  vgs: number,
  vds: number,
  vsb: number,
  vbd: number,
  vbs: number,
): { cgs: number; cgd: number; cgb: number; cbd: number; cbs: number; qbd: number; qbs: number; qgd: number } {
  if (!dev.hasCap) return { cgs: 0, cgd: 0, cgb: 0, cbd: 0, cbs: 0, qbd: 0, qbs: 0, qgd: 0 };
  if (dev.isVdmos) {
    const vgd = vgs - vds;
    const { q: qgd, cap: cgd } = evalVdmosQgdCgd(vgd, dev.cgdmax, dev.cgdmin, dev.vdmosA);
    return { cgs: dev.cgsVdmos, cgd, cgb: 0, cbd: 0, cbs: 0, qbd: 0, qbs: 0, qgd };
  }
  let cgsI = 0;
  let cgdI = 0;
  let cgbI = 0;
  if (dev.oxideCap > 0) {
    if (vds >= 0) {
      const von = evalMosVon(dev, vsb);
      [cgsI, cgdI, cgbI] = evalMeyerIntrinsic(vgs, vds, von, dev.phi, dev.oxideCap);
    } else {
      const vgd = vgs - vds;
      const vsbRev = vsb + vds;
      const von = evalMosVon(dev, vsbRev);
      const [effGs, effGd, effGb] = evalMeyerIntrinsic(vgd, -vds, von, dev.phi, dev.oxideCap);
      cgsI = effGd;
      cgdI = effGs;
      cgbI = effGb;
    }
  }
  const [cbd, qbd] = evalMosJunction(vbd, dev.czbd, dev.pb, dev.mj, dev.fcpb, dev.f1, dev.f2, dev.f3);
  const [cbs, qbs] = evalMosJunction(vbs, dev.czbs, dev.pb, dev.mj, dev.fcpb, dev.f1, dev.f2, dev.f3);
  return {
    cgs: cgsI + dev.cgsOvl,
    cgd: cgdI + dev.cgdOvl,
    cgb: cgbI + dev.cgbOvl,
    cbd,
    cbs,
    qbd,
    qbs,
    qgd: 0,
  };
}

/** Exact SPICE3 diode depletion + diffusion charge and small-signal capacitance. */
export function diodeChargeAndCap(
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
export function evalMosLevel1(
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
  if (dev.gamma > 0) {
    const rawArg = dev.phi + vsb;
    const clamped = rawArg <= 0.01;
    const sArg = Math.sqrt(clamped ? 0.01 : rawArg);
    if (vsb !== 0) {
      vth = dev.vto0 + dev.gamma * (sArg - Math.sqrt(dev.phi));
    }
    dvthDvsb = clamped ? 0 : dev.gamma / (2 * sArg);
  }

  const vov = vgs - vth;
  let idd = 0;
  let gm = 0;
  let gds = 0;
  if (vov > 0) {
    const beta = dev.beta;
    const lam = dev.lam;
    const onePlusLam = 1 + lam * vds;
    const mt = dev.mtriode;
    if (mt === 1) {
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
    } else {
      const mVds = mt * vds;
      if (mVds < vov) {
        const quad = vov * mVds - 0.5 * mVds * mVds;
        idd = beta * quad * onePlusLam;
        gm = beta * mVds * onePlusLam;
        gds = beta * mt * (vov - mVds) * onePlusLam + beta * quad * lam;
      } else {
        const halfVov2 = 0.5 * vov * vov;
        idd = beta * halfVov2 * onePlusLam;
        gm = beta * vov * onePlusLam;
        gds = beta * halfVov2 * lam;
      }
    }
  }
  const gmb = gm * dvthDvsb;
  if (!rev) {
    MOS_L1_SCRATCH.idd = idd;
    MOS_L1_SCRATCH.gm = gm;
    MOS_L1_SCRATCH.gds = gds;
    MOS_L1_SCRATCH.gmb = gmb;
    return MOS_L1_SCRATCH;
  }
  // Reverse mode: id_phys = -idd_rev; d(-idd_rev)/d(vgsIn) = -gm,
  // d(-idd_rev)/d(vdsIn) = gds + gm - gmb, d(-idd_rev)/d(vsbIn) = gmb -> d/d(vbsIn) = -gmb
  MOS_L1_SCRATCH.idd = -idd;
  MOS_L1_SCRATCH.gm = -gm;
  MOS_L1_SCRATCH.gds = gds + gm + gmb;
  MOS_L1_SCRATCH.gmb = -gmb;
  return MOS_L1_SCRATCH;
}

const MOS_L1_SCRATCH = { idd: 0, gm: 0, gds: 0, gmb: 0 };
const SW_EVAL_SCRATCH = { g: 0, dg: 0 };

export interface CompiledSwitch {
  kind: 'S' | 'W';
  a: number;
  b: number;
  ca: number;
  cb: number;
  ctrlSrc?: string;
  lnGoff: number;
  lnGon: number;
  goff?: number;
  gon?: number;
  voff: number;
  von: number;
}

export interface CompiledBehavioral {
  e: NativeElement;
  kind: 'v' | 'i';
  a: number;
  b: number;
  expr: CompiledBehavioralExpr;
  ddtOffset: number;
  idtOffset: number;
  varValues: Float64Array;
  grad: Float64Array;
  /** Lazily cached node indices for voltage variables (`vr.kind === 'v'`). */
  varPosIdx?: Int32Array;
  varNegIdx?: Int32Array;
  /** Reusable scratch map & result container for zero-allocation Newton stamping. */
  partialsScratch?: Map<number, number>;
  resultScratch?: { val: number; partials: Map<number, number> };
}

export function fillBehavioralVarValues(
  beh: CompiledBehavioral,
  curX: Float64Array,
  nodeIndex: Map<string, number>,
  bidx: Map<string, number>,
  fallbackCurrents?: ReadonlyMap<string, number>,
): Float64Array {
  const vars = beh.expr.vars;
  const nVars = vars.length;
  let posIdx = beh.varPosIdx;
  let negIdx = beh.varNegIdx;
  if (posIdx === undefined || negIdx === undefined) {
    posIdx = new Int32Array(nVars);
    negIdx = new Int32Array(nVars);
    for (let i = 0; i < nVars; i++) {
      const vr = vars[i]!;
      if (vr.kind === 'v') {
        posIdx[i] = vr.pos ? (nodeIndex.get(vr.pos) ?? -1) : -1;
        negIdx[i] = vr.neg ? (nodeIndex.get(vr.neg) ?? -1) : -1;
      } else {
        posIdx[i] = -1;
        negIdx[i] = -1;
      }
    }
    beh.varPosIdx = posIdx;
    beh.varNegIdx = negIdx;
  }
  const vv = beh.varValues;
  for (let i = 0; i < nVars; i++) {
    const vr = vars[i]!;
    if (vr.kind === 'v') {
      const ia = posIdx[i]!;
      const ib = negIdx[i]!;
      vv[i] = (ia >= 0 ? curX[ia]! : 0) - (ib >= 0 ? curX[ib]! : 0);
    } else {
      const kb = bidx.get(vr.source) ?? -1;
      vv[i] = kb >= 0 ? curX[kb]! : (fallbackCurrents?.get(vr.source) ?? 0);
    }
  }
  return vv;
}

export function evalBehavioralMna(
  beh: CompiledBehavioral,
  curX: Float64Array,
  nodeIndex: Map<string, number>,
  bidx: Map<string, number>,
  ctx?: BehEvalContext,
  fallbackCurrents?: ReadonlyMap<string, number>,
): { val: number; partials: Map<number, number> } {
  const vars = beh.expr.vars;
  const nVars = vars.length;
  const vv = fillBehavioralVarValues(beh, curX, nodeIndex, bidx, fallbackCurrents);
  const posIdx = beh.varPosIdx!;
  const negIdx = beh.varNegIdx!;
  if (ctx !== undefined) {
    ctx.ddtOffset = beh.ddtOffset;
    ctx.idtOffset = beh.idtOffset;
  }
  const grad = beh.grad;
  const val = evalBehavioralDual(beh.expr, vv, grad, ctx);
  if (!Number.isFinite(val)) {
    throw new Error(`behavioral source ${beh.e.name} evaluated to non-finite value (${val})`);
  }
  let partials = beh.partialsScratch;
  if (partials === undefined) {
    partials = new Map<number, number>();
    beh.partialsScratch = partials;
  } else {
    partials.clear();
  }
  for (let i = 0; i < nVars; i++) {
    const g = grad[i]!;
    if (g === 0) continue;
    if (!Number.isFinite(g)) {
      throw new Error(`behavioral source ${beh.e.name} produced non-finite derivative (${g})`);
    }
    const vr = vars[i]!;
    if (vr.kind === 'v') {
      const ia = posIdx[i]!;
      const ib = negIdx[i]!;
      if (ia >= 0) partials.set(ia, (partials.get(ia) ?? 0) + g);
      if (ib >= 0) partials.set(ib, (partials.get(ib) ?? 0) - g);
    } else {
      const kb = bidx.get(vr.source) ?? -1;
      if (kb >= 0) partials.set(kb, (partials.get(kb) ?? 0) + g);
    }
  }
  let res = beh.resultScratch;
  if (res === undefined) {
    res = { val, partials };
    beh.resultScratch = res;
  } else {
    res.val = val;
    res.partials = partials;
  }
  return res;
}

export function evalSmoothSwitch(sw: CompiledSwitch, ctrl: number): { g: number; dg: number } {
  const span = sw.von - sw.voff;
  if (Math.abs(span) < 1e-12) {
    SW_EVAL_SCRATCH.g = ctrl >= sw.von ? (sw.gon ?? Math.exp(sw.lnGon)) : (sw.goff ?? Math.exp(sw.lnGoff));
    SW_EVAL_SCRATCH.dg = 0;
    return SW_EVAL_SCRATCH;
  }
  const uRaw = (ctrl - sw.voff) / span;
  if (uRaw <= 0) {
    SW_EVAL_SCRATCH.g = sw.goff ?? Math.exp(sw.lnGoff);
    SW_EVAL_SCRATCH.dg = 0;
    return SW_EVAL_SCRATCH;
  }
  if (uRaw >= 1) {
    SW_EVAL_SCRATCH.g = sw.gon ?? Math.exp(sw.lnGon);
    SW_EVAL_SCRATCH.dg = 0;
    return SW_EVAL_SCRATCH;
  }
  const s = uRaw * uRaw * (3 - 2 * uRaw);
  const dsDu = 6 * uRaw * (1 - uRaw);
  const dLnG = sw.lnGon - sw.lnGoff;
  const g = Math.exp(sw.lnGoff + s * dLnG);
  SW_EVAL_SCRATCH.g = g;
  SW_EVAL_SCRATCH.dg = (g * dLnG * dsDu) / span;
  return SW_EVAL_SCRATCH;
}

export interface CompiledLinear {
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


export interface CompiledJfet {
  d: number;
  g: number;
  s: number;
  pol: number;
  isMesfet: boolean;
  vto: number;
  beta: number;
  lambda: number;
  alpha: number;
  b: number;
  isat: number;
  nvt: number;
  vcrit: number;
  cgs: number;
  cgd: number;
  pb: number;
  fc: number;
  kf: number;
  af: number;
  hasCap: boolean;
}

export interface CompiledCoupling {
  l1Name: string;
  l2Name: string;
  m: number;
}

export interface CompiledTline {
  name: string;
  n1p: number;
  n1m: number;
  n2p: number;
  n2m: number;
  z0: number;
  td: number;
  b1Name: string;
  b2Name: string;
  histT: number[];
  histV1: number[];
  histI1: number[];
  histV2: number[];
  histI2: number[];
}

export function evalJfetOrMesfet(
  dev: CompiledJfet,
  vgsRaw: number,
  vdsRaw: number,
): { id: number; gm: number; gds: number; igs: number; ggs: number; igd: number; ggd: number } {
  const vgs = dev.pol * vgsRaw;
  const vds = dev.pol * vdsRaw;
  const vgd = vgs - vds;

  const argMax = 35;
  const vMax = argMax * dev.nvt;
  const exMax = Math.exp(argMax);
  const gMax = (dev.isat / dev.nvt) * exMax;
  const iMax = dev.isat * (exMax - 1);

  let igs: number;
  let ggs: number;
  if (vgs > vMax) {
    igs = iMax + gMax * (vgs - vMax) + 1e-12 * vgs;
    ggs = gMax + 1e-12;
  } else {
    const exGs = Math.exp(Math.max(vgs / dev.nvt, -50));
    igs = dev.isat * (exGs - 1) + 1e-12 * vgs;
    ggs = (dev.isat / dev.nvt) * exGs + 1e-12;
  }

  let igd: number;
  let ggd: number;
  if (vgd > vMax) {
    igd = iMax + gMax * (vgd - vMax) + 1e-12 * vgd;
    ggd = gMax + 1e-12;
  } else {
    const exGd = Math.exp(Math.max(vgd / dev.nvt, -50));
    igd = dev.isat * (exGd - 1) + 1e-12 * vgd;
    ggd = (dev.isat / dev.nvt) * exGd + 1e-12;
  }

  const rev = vds < 0;
  const vdsEff = rev ? -vds : vds;
  const vgsEff = rev ? vgd : vgs;
  const vgst = vgsEff - dev.vto;

  let ids = 0;
  let gmEff = 0;
  let gdsEff = 1e-12;

  if (vgst > 0) {
    if (dev.isMesfet) {
      const denom = 1 + dev.b * vgst;
      const base = (dev.beta * vgst * vgst) / denom;
      const dBaseDvg = (dev.beta * vgst * (2 + dev.b * vgst)) / (denom * denom);
      const lam = 1 + dev.lambda * vdsEff;
      const th = Math.tanh(dev.alpha * vdsEff);
      const dThDvds = dev.alpha * (1 - th * th);
      ids = base * lam * th;
      gmEff = dBaseDvg * lam * th;
      gdsEff = base * (dev.lambda * th + lam * dThDvds) + 1e-12;
    } else {
      const lam = 1 + dev.lambda * vdsEff;
      if (vdsEff < vgst) {
        const quad = vdsEff * (2 * vgst - vdsEff);
        ids = dev.beta * quad * lam;
        gmEff = 2 * dev.beta * vdsEff * lam;
        gdsEff = dev.beta * (2 * (vgst - vdsEff) * lam + quad * dev.lambda) + 1e-12;
      } else {
        ids = dev.beta * vgst * vgst * lam;
        gmEff = 2 * dev.beta * vgst * lam;
        gdsEff = dev.beta * vgst * vgst * dev.lambda + 1e-12;
      }
    }
  }

  let id: number;
  let gm: number;
  let gds: number;
  if (!rev) {
    id = ids;
    gm = gmEff;
    gds = gdsEff;
  } else {
    id = -ids;
    gm = -gmEff;
    gds = gmEff + gdsEff;
  }

  return { id, gm, gds, igs, ggs, igd, ggd };
}

/** Exact SPICE3f5 JFET/MESFET gate-source & gate-drain depletion charges and capacitances (m=0.5). */
export function evalJfetCaps(
  dev: CompiledJfet,
  vgsRaw: number,
  vdsRaw: number,
): { qgs: number; cgs: number; qgd: number; cgd: number } {
  if (!dev.hasCap) return { qgs: 0, cgs: 0, qgd: 0, cgd: 0 };
  const vgs = dev.pol * vgsRaw;
  const vgd = dev.pol * (vgsRaw - vdsRaw);
  const gs = dev.cgs > 0 ? junctionDepletionChargeAndCap(vgs, dev.cgs, dev.pb, 0.5, dev.fc) : { q: 0, cap: 0 };
  const gd = dev.cgd > 0 ? junctionDepletionChargeAndCap(vgd, dev.cgd, dev.pb, 0.5, dev.fc) : { q: 0, cap: 0 };
  return { qgs: gs.q, cgs: gs.cap, qgd: gd.q, cgd: gd.cap };
}

export function interpTlineHistory(tl: CompiledTline, tDelayed: number): { v1: number; i1: number; v2: number; i2: number } {
  const ht = tl.histT;
  const len = ht.length;
  if (len === 0) return { v1: 0, i1: 0, v2: 0, i2: 0 };
  if (tDelayed <= ht[0]!) {
    return { v1: tl.histV1[0]!, i1: tl.histI1[0]!, v2: tl.histV2[0]!, i2: tl.histI2[0]! };
  }
  if (tDelayed >= ht[len - 1]!) {
    return { v1: tl.histV1[len - 1]!, i1: tl.histI1[len - 1]!, v2: tl.histV2[len - 1]!, i2: tl.histI2[len - 1]! };
  }
  let lo = 0;
  let hi = len - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (ht[mid]! <= tDelayed) lo = mid;
    else hi = mid;
  }
  const span = ht[hi]! - ht[lo]!;
  const a = span > 0 ? (tDelayed - ht[lo]!) / span : 0;
  return {
    v1: tl.histV1[lo]! + a * (tl.histV1[hi]! - tl.histV1[lo]!),
    i1: tl.histI1[lo]! + a * (tl.histI1[hi]! - tl.histI1[lo]!),
    v2: tl.histV2[lo]! + a * (tl.histV2[hi]! - tl.histV2[lo]!),
    i2: tl.histI2[lo]! + a * (tl.histI2[hi]! - tl.histI2[lo]!),
  };
}

