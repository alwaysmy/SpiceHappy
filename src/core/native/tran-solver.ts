/**
 * Transient (`.tran`) integration engine for NativeCircuit:
 *  - Adaptive LTE + Breakpoint-Locking Trapezoidal/BE solver
 *  - Fixed-step LU-reuse linear fast path & nonlinear substep/cmin recovery
 *  - UIC consistent initial state solver
 */

import { denseLuFactorInPlace, denseLuSolveInPlace, denseRealSolveInPlace } from './dense-fast.js';
import type { BehavioralTranState } from './behavioral.js';
import type { NativeElement } from './netlist.js';
import {
  stepIntegratorCoeffs,
  type DcResult,
  type NativeTranMethod,
  type NonlinearCapCurrents,
  type NonlinearCapState,
  type StepIntegrator,
  type TranResult,
} from './devices.js';
import type { NativeCircuit } from './circuit.js';

/**
 * 3-point binomial anti-ringing post-filter (Modified Trap / `m3avg`) applied strictly
 * to interior output waveform samples after integration completes. Never fed back into
 * Newton iterations, LTE estimation, or device history.
 */
export function applyModTrapFilter(arr: Float64Array, len: number): void {
  const n = Math.min(len, arr.length);
  if (n < 3) return;
  let prev = arr[0]!;
  for (let k = 1; k < n - 1; k++) {
    const cur = arr[k]!;
    const next = arr[k + 1]!;
    arr[k] = 0.25 * prev + 0.5 * cur + 0.25 * next;
    prev = cur;
  }
}

function applyModTrapToOutputs(
  outLen: number,
  nodeSamples: Float64Array[],
  branchSamples: Float64Array[],
  capSamples: Float64Array[],
  nlCapSamples?: NonlinearCapCurrents,
): void {
  for (let i = 0; i < nodeSamples.length; i++) applyModTrapFilter(nodeSamples[i]!, outLen);
  for (let i = 0; i < branchSamples.length; i++) applyModTrapFilter(branchSamples[i]!, outLen);
  for (let i = 0; i < capSamples.length; i++) applyModTrapFilter(capSamples[i]!, outLen);
  if (nlCapSamples !== undefined) {
    for (const arr of nlCapSamples.diodeI) applyModTrapFilter(arr, outLen);
    for (const arr of nlCapSamples.bjtIbe) applyModTrapFilter(arr, outLen);
    for (const arr of nlCapSamples.bjtIbc) applyModTrapFilter(arr, outLen);
    for (const arr of nlCapSamples.mosIgs) applyModTrapFilter(arr, outLen);
    for (const arr of nlCapSamples.mosIgd) applyModTrapFilter(arr, outLen);
    for (const arr of nlCapSamples.mosIgb) applyModTrapFilter(arr, outLen);
    for (const arr of nlCapSamples.mosIbd) applyModTrapFilter(arr, outLen);
    for (const arr of nlCapSamples.mosIbs) applyModTrapFilter(arr, outLen);
    for (const arr of nlCapSamples.jfetIgs) applyModTrapFilter(arr, outLen);
    for (const arr of nlCapSamples.jfetIgd) applyModTrapFilter(arr, outLen);
  }
}

function solveInitialStateUic(this: NativeCircuit, dt: number, warnings: string[]): DcResult {
  try {
    return this.solveOperatingPoint('init');
  } catch (err) {
    warnings.push(
      `UIC initial state is singular (${(err as Error).message}); t=0 sample uses the limit of a short backward-Euler step instead`,
    );
    return shortStepLimitUic.call(this, dt);
  }
}

/** One backward-Euler step with a tiny step: the t→0+ limit for conflicting cap ICs. */
function shortStepLimitUic(this: NativeCircuit, dt: number): DcResult {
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
    vm: new Float64Array(this.mosfets.length * 5),
    curX: new Float64Array(n + branches.length),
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

export interface TranFraHook {
  /** Extra breakpoints (e.g. FRA segment start, measurement window start, segment end). */
  extraBreakpoints: readonly number[];
  /** Force the adaptive integrator even for purely linear circuits. */
  forceAdaptive?: boolean;
  /** Dynamic maximum step size at time `t` (e.g. `1 / (32 * f_active)`). */
  segmentHMax?: (t: number) => number;
  /** Override max adaptive step budget for long multi-decade FRA sweeps. */
  maxAdaptiveSteps?: number;
  /** Override default PULSE rise/fall edge time so `dtGrid = tstop/200` never distorts PULSE sources. */
  defaultEdge?: number;
  /**
   * Called on every accepted internal integration step `[tPrev, tNext]` with raw
   * unfiltered node voltages (`vPrev`, `vNext`) and branch currents (`iPrev`, `iNext`).
   */
  onAcceptedStep: (
    tPrev: number,
    tNext: number,
    vPrev: Float64Array,
    vNext: Float64Array,
    iPrev: Float64Array,
    iNext: Float64Array,
  ) => void;
}

export function solveTranImpl(
  this: NativeCircuit,
  tstop: number,
  dt: number,
  method: NativeTranMethod = 'be',
  opts: { uic?: boolean; tstart?: number; tmax?: number; deferModTrap?: boolean; fraHook?: TranFraHook } = {},
): TranResult {
  const baseIntegrator: StepIntegrator = method === 'modtrap' ? 'trap' : method;
  const applyModTrap = method === 'modtrap' && !opts.deferModTrap;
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
  let initialUic: DcResult | undefined;
  // Clear any prior run's transmission-line history before UIC / DC initialization
  // so singular-fallback UIC evaluation cannot read stale delayed waves.
  for (const tl of this.compiledTlines) {
    tl.histT = [];
    tl.histV1 = [];
    tl.histI1 = [];
    tl.histV2 = [];
    tl.histI2 = [];
  }
  if (!opts.uic) {
    // SPICE semantics: the transient starts at the DC operating point, so
    // capacitors are pre-charged and inductors carry their DC current.
    this.tranDcInit = true;
    let dc: DcResult;
    try { dc = this.solveDc(); } finally { this.tranDcInit = false; }
    this.nodes.forEach((name, i) => (stateV[i] = dc.voltages[name]!));
    branches.forEach((e, i) => (stateI[i] = dc.branchCurrents[e.name] ?? 0));
  } else {
    const initial = solveInitialStateUic.call(this, dtEff, warnings);
    initialUic = initial;
    this.nodes.forEach((name, i) => (stateV[i] = initial.voltages[name] ?? 0));
    // `.ic i(L)=y` 直接指定电感初流（正方向 = 首节点→第二节点，与支路电流一致）；
    // 初始状态求解里电感以电流源参与，但 `.ic` 的设定值才是精确的 t=0 支路电流。
    branches.forEach((e, i) => {
      const icCurrent = e.kind === 'L' ? (this.ic.inductorCurrents.get(e.name) ?? e.params['ic']) : undefined;
      stateI[i] = icCurrent ?? initial.branchCurrents[e.name] ?? 0;
    });
  }
  let stateIc = new Float64Array(this.caps.length);
  if (opts.uic) {
    this.caps.forEach((e, c) => (stateIc[c] = initialUic?.branchCurrents[e.name] ?? 0));
  }
  let stateVl = new Float64Array(this.inds.length);
  let stateVd: Float64Array = new Float64Array(this.diodes.length);
  let stateVb: Float64Array = new Float64Array(this.bjts.length * 2);
  let stateVm: Float64Array = new Float64Array(this.mosfets.length * 5);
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
    stateVm[5 * m] = pol * (this.nodeVoltage(stateV, gate) - this.nodeVoltage(stateV, s));
    stateVm[5 * m + 1] = pol * (this.nodeVoltage(stateV, d) - this.nodeVoltage(stateV, s));
    stateVm[5 * m + 2] = pol * (this.nodeVoltage(stateV, s) - this.nodeVoltage(stateV, bulk));
    stateVm[5 * m + 3] = pol * (this.nodeVoltage(stateV, bulk) - this.nodeVoltage(stateV, d));
    stateVm[5 * m + 4] = pol * (this.nodeVoltage(stateV, bulk) - this.nodeVoltage(stateV, s));
  });

  const outLen = steps + 1 - firstIndex;
  const times = new Float64Array(outLen);
  const nodeSamples = this.nodes.map(() => new Float64Array(outLen));
  const branchSamples = branches.map(() => new Float64Array(outLen));
  const nc = this.caps.length;
  const capSamples = this.caps.map(() => new Float64Array(outLen));
  if (firstIndex === 0) {
    // t=0 采样：逐节点填充（不能 arr.set(stateV)：那是把 stateV 当作
    // "按时间排列的样本"，只有全节点等电位时才会凑巧正确）。
    nodeSamples.forEach((arr, i) => arr.fill(stateV[i]!));
    branchSamples.forEach((arr, i) => (arr[0] = stateI[i]!));
    capSamples.forEach((arr, c) => (arr[0] = stateIc[c]!));
  }

  const nonlinear = this.hasAnyNonlinear;
  const size = n + nb;
  const hasDiscontinuousSrc =
    Boolean(opts.fraHook?.forceAdaptive) ||
    this.elements.some(
      (e) =>
        (e.kind === 'V' || e.kind === 'I') &&
        (e.source?.kind === 'pulse' ||
          e.source?.kind === 'pwl' ||
          e.source?.kind === 'exp' ||
          e.source?.kind === 'fra_sweep' ||
          e.source?.kind === 'startup_ramp' ||
          (e.source?.kind === 'sin' && (e.source.td > 0 || (e.source.freq > 0 && 1 / (40 * e.source.freq) < dtEff)))),
    ) ||
    this.compiledTlines.some((tl) => tl.td > 0 && tl.td * 0.5 < dtEff);
  const sparseFastEligible =
    this.compiledSwitches.length === 0 &&
    this.compiledBehaviorals.length === 0 &&
    this.compiledCouplings.length === 0 &&
    this.compiledTlines.length === 0;
  // For nonlinear circuits eligible for WASM resident NR (`nr_semi` / `nr_mos`) with a
  // solver that actually advertises the required WASM kernel:
  // - Circuits containing Level-1 MOSFETs beat JS dense starting at N >= 5 (heavy Meyer/junction
  //   cap evaluation in JS), while tiny N <= 4 circuits stay faster on JS dense.
  // - Pure Diode/BJT circuits cross over around N ~ 12-15 (tiny N=5..7 diode chains stay faster
  //   on JS dense due to KLU setup/boundary overhead).
  // For other nonlinear/discontinuous circuits (JFET/VDMOS/linear PULSE) with a pooled solver,
  // KLU symbolic-reuse overtakes JS dense around N ~ 64. Keep denseFastThreshold for S/W/B/K/T
  // and JS-dense fallback (`ownsSolvers === true`).
  const hasMos = this.mosSoa.count > 0;
  const staticNrEligible =
    sparseFastEligible &&
    nonlinear &&
    this.compiledJfets.length === 0 &&
    (this.compiledDiodes.length > 0 || this.compiledBjts.length > 0 || hasMos) &&
    (!hasMos || this.mosSoa.allSimpleLevel1);
  const probeSolver =
    staticNrEligible
      ? (this.realCache?.solver ?? (!this.ownsSolvers && this.hasCustomRealFactory ? this.realFactory() : undefined))
      : undefined;
  const pureMosNoCap =
    hasMos &&
    this.compiledDiodes.length === 0 &&
    this.compiledBjts.length === 0 &&
    !this.hasAnyNonlinearCap();
  const solverSupportsWasmNr =
    probeSolver !== undefined &&
    (pureMosNoCap
      ? probeSolver.supportsNrMosStepKernel === true || probeSolver.supportsNrSemiStepKernel === true
      : probeSolver.supportsNrSemiStepKernel === true);
  const wasmNrEligible = staticNrEligible && solverSupportsWasmNr;
  const tranDenseThreshold = wasmNrEligible
    ? Math.min(this.denseFastThreshold, hasMos ? 4 : 12)
    : sparseFastEligible && !this.ownsSolvers && (nonlinear || hasDiscontinuousSrc)
      ? Math.min(this.denseFastThreshold, 64)
      : this.denseFastThreshold;
  const useDense = size > 0 && size <= tranDenseThreshold;
  const tranBidx = this.branchIdxMap('tran');
  this.lastBranches = branches;

  // Pre-resolved capacitor / inductor endpoints for zero-allocation trap updates
  if (this.compiledTlines.length > 0) {
    const bidxTr = this.branchIdxMap('tran');
    for (const tl of this.compiledTlines) {
      const k1 = bidxTr.get(tl.b1Name)!;
      const k2 = bidxTr.get(tl.b2Name)!;
      const v1 = (tl.n1p >= 0 ? stateV[tl.n1p]! : 0) - (tl.n1m >= 0 ? stateV[tl.n1m]! : 0);
      const v2 = (tl.n2p >= 0 ? stateV[tl.n2p]! : 0) - (tl.n2m >= 0 ? stateV[tl.n2m]! : 0);
      const i1 = stateI[k1 - n] ?? 0;
      const i2 = stateI[k2 - n] ?? 0;
      tl.histT = [0];
      tl.histV1 = [v1];
      tl.histI1 = [i1];
      tl.histV2 = [v2];
      tl.histI2 = [i2];
    }
  }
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
  let denseBaseGear: Float64Array | undefined;
  let denseLuIpiv: Int32Array | undefined;
  let denseWorkA: Float64Array | undefined;
  let denseStepZ: Float64Array | undefined;
  let denseWorkZ: Float64Array | undefined;
  const denseSubBaseCache = new Map<number, Float64Array>();
  if (useDense) {
    denseBaseBe = this.buildDenseLinearBase('tran', size, dtEff, 'be').baseA;
    if (baseIntegrator === 'trap') {
      denseBaseTrap = this.buildDenseLinearBase('tran', size, dtEff, 'trap').baseA;
    } else if (baseIntegrator === 'gear') {
      denseBaseGear = this.buildDenseLinearBase('tran', size, dtEff, 'gear', 0, dtEff).baseA;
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
  let denseGearIpiv: Int32Array | undefined;
  if (useDense && !nonlinear && denseBaseGear) {
    denseGearIpiv = new Int32Array(size);
    if (!denseLuFactorInPlace(denseBaseGear, size, denseGearIpiv)) {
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
    subMethod: StepIntegrator,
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
    cmin = 0,
    stepCapState?: NonlinearCapState,
    subDtPrev = 0,
    baseVPrev2?: Float64Array,
    baseIPrev2?: Float64Array,
    stepBehState?: BehavioralTranState,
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
      ? (preBuiltBaseA ?? (subMethod === 'trap' ? denseBaseTrap! : subMethod === 'gear' ? denseBaseGear! : denseBaseBe!))
      : undefined;
    if (useDense) {
      this.fillDenseLinearRhs('tran', denseStepZ!, tranBidx, n, subDt, subMethod, subTime, baseV, baseI, baseIc, baseVl, undefined, undefined, subDtPrev, baseVPrev2, baseIPrev2);
    }

    const conservativeBjt = gmin > 0;
    const stepPrevX = new Float64Array(size);
    stepPrevX.set(baseV, 0);
    stepPrevX.set(baseI, n);
    let curVj: Float64Array = new Float64Array(this.compiledJfets.length * 2);
    let nxtVj: Float64Array = new Float64Array(curVj.length);
    if (curVj.length > 0) this.initJfetState(baseV, curVj);
    const hasBeh = this.hasBehavioralOrSwitch;
    for (let iter = 0; iter < maxIters; iter++) {
      if (useDense) {
        denseWorkA!.set(baseA!);
        denseWorkZ!.set(denseStepZ!);
        if (cmin > 0 && subDt > 0) {
          const gC = cmin / subDt;
          for (let ni = 0; ni < n; ni++) {
            denseWorkA![ni * size + ni]! += gC;
            denseWorkZ![ni]! += gC * baseV[ni]!;
          }
        }
        this.stampNonlinearDense(denseWorkA!, denseWorkZ!, size, n, curVd, curVb, curVm, gmin, subDt, initVd, stepPrevX, tranBidx, initVb, initVm, subMethod, stepCapState, curVj, subDtPrev, subTime, stepBehState);
        if (!denseRealSolveInPlace(denseWorkA!, size, denseWorkZ!)) {
          return { ok: false, x: sol, vd: curVd, vb: curVb, vm: curVm };
        }
        sol = denseWorkZ!;
      } else {
        const { A, z } = this.assembleReal('tran', {
          dt: subDt,
          dtPrev: subDtPrev,
          method: subMethod,
          stateV: baseV,
          stateI: baseI,
          ...(baseVPrev2 !== undefined ? { stateVPrev2: baseVPrev2 } : {}),
          ...(baseIPrev2 !== undefined ? { stateIPrev2: baseIPrev2 } : {}),
          stateIc: baseIc,
          stateVl: baseVl,
          vd: curVd,
          prevVd: initVd,
          vb: curVb,
          prevVb: initVb,
          vm: curVm,
          prevVm: initVm,
          vj: curVj,
          curX: stepPrevX,
          time: subTime,
          ...(stepCapState !== undefined ? { capState: stepCapState } : {}),
          ...(stepBehState !== undefined ? { behState: stepBehState } : {}),
          ...(gmin > 0 ? { gmin } : {}),
        });
        try {
          sol = this.solveReal(A, z, true);
        } catch {
          return { ok: false, x: sol, vd: curVd, vb: curVb, vm: curVm };
        }
      }
      const v = sol.subarray(0, n);
      let delta = this.updateNonlinearState(v, curVd, curVb, curVm, nxtVd, nxtVb, nxtVm, conservativeBjt);
      if (curVj.length > 0) {
        const jDelta = this.updateJfetState(v, curVj, nxtVj, conservativeBjt);
        if (jDelta > delta) delta = jDelta;
      }
      if (hasBeh) {
        let maxDiff = 0;
        for (let k = 0; k < size; k++) {
          const diff = Math.abs(sol[k]! - stepPrevX[k]!) / (1 + Math.abs(sol[k]!));
          if (diff > maxDiff) maxDiff = diff;
        }
        if (maxDiff > delta) delta = maxDiff;
        if (iter >= 8 && maxDiff > 1e-4) {
          const alpha = iter >= 24 ? 0.25 : 0.5;
          for (let k = 0; k < size; k++) stepPrevX[k] = stepPrevX[k]! + alpha * (sol[k]! - stepPrevX[k]!);
        } else {
          stepPrevX.set(sol);
        }
      } else {
        stepPrevX.set(sol);
      }
      const sVd = curVd; curVd = nxtVd; nxtVd = sVd;
      const sVb = curVb; curVb = nxtVb; nxtVb = sVb;
      const sVm = curVm; curVm = nxtVm; nxtVm = sVm;
      const sVj = curVj; curVj = nxtVj; nxtVj = sVj;
      if (delta < 1e-8) return { ok: true, x: sol, vd: curVd, vb: curVb, vm: curVm };
    }
    return { ok: false, x: sol, vd: curVd, vb: curVb, vm: curVm };
  };

  const capState = this.initNonlinearCapState(stateVd, stateVb, stateVm, stateV);
  const ndNl = this.compiledDiodes.length;
  const nqNl = this.compiledBjts.length;
  const nmNl = this.compiledMos.length;
  const njNl = this.compiledJfets.length;
  const nlCapSamples: NonlinearCapCurrents | undefined = capState
    ? {
        diodeI: Array.from({ length: ndNl }, () => new Float64Array(outLen)),
        bjtIbe: Array.from({ length: nqNl }, () => new Float64Array(outLen)),
        bjtIbc: Array.from({ length: nqNl }, () => new Float64Array(outLen)),
        mosIgs: Array.from({ length: nmNl }, () => new Float64Array(outLen)),
        mosIgd: Array.from({ length: nmNl }, () => new Float64Array(outLen)),
        mosIgb: Array.from({ length: nmNl }, () => new Float64Array(outLen)),
        mosIbd: Array.from({ length: nmNl }, () => new Float64Array(outLen)),
        mosIbs: Array.from({ length: nmNl }, () => new Float64Array(outLen)),
        jfetIgs: Array.from({ length: njNl }, () => new Float64Array(outLen)),
        jfetIgd: Array.from({ length: njNl }, () => new Float64Array(outLen)),
      }
    : undefined;
  const copyCapState = (dst: NonlinearCapState, src: NonlinearCapState): void => {
    dst.dQPrev.set(src.dQPrev); dst.dQPrev2.set(src.dQPrev2); dst.dIPrev.set(src.dIPrev);
    dst.bQbePrev.set(src.bQbePrev); dst.bQbePrev2.set(src.bQbePrev2); dst.bIbePrev.set(src.bIbePrev);
    dst.bQbcPrev.set(src.bQbcPrev); dst.bQbcPrev2.set(src.bQbcPrev2); dst.bIbcPrev.set(src.bIbcPrev);
    dst.mQbdPrev.set(src.mQbdPrev); dst.mQbdPrev2.set(src.mQbdPrev2); dst.mIbdPrev.set(src.mIbdPrev);
    dst.mQbsPrev.set(src.mQbsPrev); dst.mQbsPrev2.set(src.mQbsPrev2); dst.mIbsPrev.set(src.mIbsPrev);
    dst.mCgsPrev.set(src.mCgsPrev); dst.mIgsPrev.set(src.mIgsPrev);
    dst.mCgdPrev.set(src.mCgdPrev); dst.mIgdPrev.set(src.mIgdPrev);
    dst.mQgdPrev.set(src.mQgdPrev); dst.mQgdPrev2.set(src.mQgdPrev2);
    dst.mCgbPrev.set(src.mCgbPrev); dst.mIgbPrev.set(src.mIgbPrev);
    dst.mVgsPrev.set(src.mVgsPrev); dst.mDqGsPrev.set(src.mDqGsPrev);
    dst.mVgdPrev.set(src.mVgdPrev); dst.mDqGdPrev.set(src.mDqGdPrev);
    dst.mVgbPrev.set(src.mVgbPrev); dst.mDqGbPrev.set(src.mDqGbPrev);
    dst.jQgsPrev.set(src.jQgsPrev); dst.jQgsPrev2.set(src.jQgsPrev2); dst.jIgsPrev.set(src.jIgsPrev);
    dst.jQgdPrev.set(src.jQgdPrev); dst.jQgdPrev2.set(src.jQgdPrev2); dst.jIgdPrev.set(src.jIgdPrev);
  };
  const subCapState: NonlinearCapState | undefined = capState
    ? {
        dQPrev: new Float64Array(capState.dQPrev.length), dQPrev2: new Float64Array(capState.dQPrev2.length), dIPrev: new Float64Array(capState.dIPrev.length),
        bQbePrev: new Float64Array(capState.bQbePrev.length), bQbePrev2: new Float64Array(capState.bQbePrev2.length), bIbePrev: new Float64Array(capState.bIbePrev.length),
        bQbcPrev: new Float64Array(capState.bQbcPrev.length), bQbcPrev2: new Float64Array(capState.bQbcPrev2.length), bIbcPrev: new Float64Array(capState.bIbcPrev.length),
        mQbdPrev: new Float64Array(capState.mQbdPrev.length), mQbdPrev2: new Float64Array(capState.mQbdPrev2.length), mIbdPrev: new Float64Array(capState.mIbdPrev.length),
        mQbsPrev: new Float64Array(capState.mQbsPrev.length), mQbsPrev2: new Float64Array(capState.mQbsPrev2.length), mIbsPrev: new Float64Array(capState.mIbsPrev.length),
        mQgdPrev: new Float64Array(capState.mQgdPrev.length), mQgdPrev2: new Float64Array(capState.mQgdPrev2.length),
        mCgsPrev: new Float64Array(capState.mCgsPrev.length), mIgsPrev: new Float64Array(capState.mIgsPrev.length),
        mCgdPrev: new Float64Array(capState.mCgdPrev.length), mIgdPrev: new Float64Array(capState.mIgdPrev.length),
        mCgbPrev: new Float64Array(capState.mCgbPrev.length), mIgbPrev: new Float64Array(capState.mIgbPrev.length),
        mVgsPrev: new Float64Array(capState.mVgsPrev.length), mDqGsPrev: new Float64Array(capState.mDqGsPrev.length),
        mVgdPrev: new Float64Array(capState.mVgdPrev.length), mDqGdPrev: new Float64Array(capState.mDqGdPrev.length),
        mVgbPrev: new Float64Array(capState.mVgbPrev.length), mDqGbPrev: new Float64Array(capState.mDqGbPrev.length),
        jQgsPrev: new Float64Array(capState.jQgsPrev.length), jQgsPrev2: new Float64Array(capState.jQgsPrev2.length), jIgsPrev: new Float64Array(capState.jIgsPrev.length),
        jQgdPrev: new Float64Array(capState.jQgdPrev.length), jQgdPrev2: new Float64Array(capState.jQgdPrev2.length), jIgdPrev: new Float64Array(capState.jIgdPrev.length),
      }
    : undefined;
  const subPrevVm = capState ? new Float64Array(stateVm.length) : undefined;
  const initFullX = new Float64Array(size);
  initFullX.set(stateV, 0);
  initFullX.set(stateI, n);
  const behState = this.initBehavioralTranState(initFullX, tranBidx, 0);
  const copyBehState = (dst: BehavioralTranState, src: BehavioralTranState): void => {
    dst.ddtXPrev.set(src.ddtXPrev);
    dst.ddtXPrev2.set(src.ddtXPrev2);
    dst.idtXPrev.set(src.idtXPrev);
    dst.idtYPrev.set(src.idtYPrev);
    dst.idtYPrev2.set(src.idtYPrev2);
    dst.idtWasReset.set(src.idtWasReset);
  };
  const subBehState: BehavioralTranState | undefined = behState
    ? {
        ddtXPrev: new Float64Array(behState.ddtXPrev.length),
        ddtXPrev2: new Float64Array(behState.ddtXPrev2.length),
        idtXPrev: new Float64Array(behState.idtXPrev.length),
        idtYPrev: new Float64Array(behState.idtYPrev.length),
        idtYPrev2: new Float64Array(behState.idtYPrev2.length),
        idtWasReset: new Uint8Array(behState.idtWasReset.length),
      }
    : undefined;
  const nlPrevDI = capState ? new Float64Array(ndNl) : undefined;
  const nlPrevBIbe = capState ? new Float64Array(nqNl) : undefined;
  const nlPrevBIbc = capState ? new Float64Array(nqNl) : undefined;
  const nlPrevMIgs = capState ? new Float64Array(nmNl) : undefined;
  const nlPrevMIgd = capState ? new Float64Array(nmNl) : undefined;
  const nlPrevMIgb = capState ? new Float64Array(nmNl) : undefined;
  const nlPrevMIbd = capState ? new Float64Array(nmNl) : undefined;
  const nlPrevMIbs = capState ? new Float64Array(nmNl) : undefined;
  const nlPrevJIgs = capState ? new Float64Array(njNl) : undefined;
  const nlPrevJIgd = capState ? new Float64Array(njNl) : undefined;

  // Unified Adaptive LTE + Breakpoint-Locking transient path:
  // - Dense (N <= tranDenseThreshold): ALL nonlinear circuits and any linear circuit
  //   with discontinuous sources (PULSE/PWL/EXP) so narrow pulses are never stepped over.
  // - Sparse (N > tranDenseThreshold): ALL nonlinear circuits and linear circuits with
  //   discontinuous sources (including S/W/B/K/T) using pre-compiled `RealFastPattern`
  //   + KLU symbolic reuse + SPICE3 device bypass.
  const useSparseFastAdaptive =
    !useDense &&
    (nonlinear || hasDiscontinuousSrc);
  if (opts.fraHook?.forceAdaptive && !((useDense && (nonlinear || hasDiscontinuousSrc)) || useSparseFastAdaptive)) {
    throw new Error(
      `native backend: .fra requires adaptive transient integration, which is not supported for this circuit configuration (matrix size=${size})`,
    );
  }
  if ((useDense && (nonlinear || hasDiscontinuousSrc)) || useSparseFastAdaptive) {
    const denseStatic = useDense ? this.buildDenseStaticTranBase(size) : undefined;
    const sparsePlan = useSparseFastAdaptive ? this.getOrBuildSparsePlan(size) : undefined;
    const { points: bps, minPulsePeriod, maxSinFreq, tlineSrcBps } = this.collectBreakpoints(
      tstop,
      opts.fraHook?.extraBreakpoints,
    );
    const stepBaseA = useDense ? new Float64Array(size * size) : undefined;
    const adStepZ = useDense ? denseStepZ! : new Float64Array(size);
    const adWorkZ = useDense ? denseWorkZ! : new Float64Array(size);
    const adSolVec = useSparseFastAdaptive ? new Float64Array(size) : adWorkZ;
    let solVec: Float64Array = adWorkZ;
    const vPrev = new Float64Array(n);
    const iPrev = new Float64Array(nb);
    const icPrev = new Float64Array(nc);
    const vPred = new Float64Array(n);
    const vLtePred = new Float64Array(n);
    const vBeforePrev = new Float64Array(n);
    const vPrev2 = new Float64Array(n);
    const iBeforePrev = new Float64Array(nb);
    const adPrevX = new Float64Array(size);
    vBeforePrev.set(stateV);
    vPrev2.set(stateV);
    iBeforePrev.set(stateI);

    let hMax = opts.tmax !== undefined ? opts.tmax : Math.min(tstop / 50, dtEff * 8);
    if (!opts.fraHook?.segmentHMax && opts.tmax === undefined && hMax < dtEff) {
      hMax = dtEff;
    }
    if (Number.isFinite(minPulsePeriod) && minPulsePeriod > 0) {
      hMax = Math.min(hMax, minPulsePeriod * 0.2);
    }
    if (maxSinFreq > 0) {
      hMax = Math.min(hMax, 1 / (40 * maxSinFreq));
    }
    if (this.compiledTlines.length > 0) {
      for (const tl of this.compiledTlines) {
        if (tl.td > 0) hMax = Math.min(hMax, tl.td * 0.5);
      }
    }
    const hMin = Math.max(1e-15, tstop * 1e-12);
    const tTol = Math.max(tstop * 1e-13, 1e-16);

    let t = 0;
    const initSegCap = opts.fraHook?.segmentHMax ? opts.fraHook.segmentHMax(0) : hMax;
    let h = Math.min(dtEff, hMax, initSegCap > 0 ? initSegCap : hMax);
    let hPrev = 0;
    let hPrev2 = 0;
    let bpIdx = 0;
    let forceBe = true; // First step always BE
    let nextOutStep = Math.max(1, firstIndex);
    let totalAccepted = 0;
    let maxGminUsed = 0;
    let gminFallbackSteps = 0;
    let maxCminUsed = 0;
    let cminFallbackSteps = 0;
    const minStepsFromHMax = hMax > 0 && Number.isFinite(hMax) ? Math.ceil(tstop / hMax) : 0;
    const baseAdaptiveBudget = Math.max(steps * 12, 200_000, opts.fraHook?.maxAdaptiveSteps ?? 0);
    const bpStepFactor = this.compiledTlines.length > 0 ? 12 : 4;
    const MAX_ADAPTIVE_STEPS_HARD_CAP = Math.max(baseAdaptiveBudget, 20_000_000);
    const physicalAdaptiveBudget = Math.min(
      MAX_ADAPTIVE_STEPS_HARD_CAP,
      minStepsFromHMax * 4 + bps.length * bpStepFactor,
    );
    const maxAdaptiveSteps = Math.max(baseAdaptiveBudget, physicalAdaptiveBudget);
    let consumedTlineBps = 0;

    // Exact LU factor cache for linear adaptive dense steps (e.g. PULSE/PWL plateaus at hMax)
    const adLinearLu = useDense && !nonlinear ? new Float64Array(size * size) : undefined;
    const adLinearIpiv = useDense && !nonlinear ? new Int32Array(size) : undefined;
    let cachedLinearH = -1;
    let cachedLinearDtPrev = -1;
    let cachedLinearMethod: StepIntegrator | '' = '';
    // Sparse step-matrix cache: avoid re-stamping static C/L/K/cmin when (scale, gC) unchanged
    let lastSparseScale = Number.NaN;
    let lastSparseGc = Number.NaN;
    // Flat typed-array RHS descriptors for fast tran RHS assembly (zero rhsPlan object iteration)
    const useFastTranRhs = this.compiledCouplings.length === 0 && this.compiledTlines.length === 0;
    const rhsPlan = useFastTranRhs ? this.getRhsPlan('tran', tranBidx, n) : [];
    const vSrcEls: NativeElement[] = [];
    const vBranchRowList: number[] = [];
    const iSrcEls: NativeElement[] = [];
    const iSrcIList: number[] = [];
    const iSrcJList: number[] = [];
    for (let idx = 0; idx < rhsPlan.length; idx++) {
      const entry = rhsPlan[idx]!;
      const item = entry.item;
      if (item.kind === 'V') {
        vSrcEls.push(item.e);
        vBranchRowList.push(entry.branchRow);
      } else if (item.kind === 'I') {
        iSrcEls.push(item.e);
        iSrcIList.push(item.i);
        iSrcJList.push(item.j);
      }
    }
    const vBranchRows = Int32Array.from(vBranchRowList);
    const iSrcI = Int32Array.from(iSrcIList);
    const iSrcJ = Int32Array.from(iSrcJList);
    const indBranchRows = new Int32Array(this.inds.length);
    const indBranchOffs = new Int32Array(this.inds.length);
    for (let li = 0; li < this.inds.length; li++) {
      const k = tranBidx.get(this.inds[li]!.name)!;
      indBranchRows[li] = k;
      indBranchOffs[li] = k - n;
    }

    // Scratch state arrays for Newton inside adaptive loop
    let adCurVd: Float64Array = tmpVdA;
    let adCurVb: Float64Array = tmpVbA;
    let adCurVm: Float64Array = tmpVmA;
    let adNxtVd: Float64Array = tmpVdB;
    let adNxtVb: Float64Array = tmpVbB;
    let adNxtVm: Float64Array = tmpVmB;
    const stateVj = new Float64Array(this.compiledJfets.length * 2);
    let adCurVj: Float64Array = new Float64Array(this.compiledJfets.length * 2);
    let adNxtVj: Float64Array = new Float64Array(this.compiledJfets.length * 2);
    const adPrevVm = capState !== undefined ? new Float64Array(stateVm.length) : undefined;
    const canUseWasmNrMosBase =
      !useDense &&
      nonlinear &&
      !this.hasBehavioralOrSwitch &&
      this.compiledCouplings.length === 0 &&
      this.compiledTlines.length === 0 &&
      capState === undefined &&
      this.compiledDiodes.length === 0 &&
      this.compiledBjts.length === 0 &&
      this.compiledJfets.length === 0 &&
      this.mosSoa.count > 0 &&
      this.mosSoa.allSimpleLevel1 &&
      sparsePlan !== undefined &&
      !sparsePlan.hasAnyMosCap;
    const canUseWasmNrSemiBase =
      !canUseWasmNrMosBase &&
      !useDense &&
      nonlinear &&
      !this.hasBehavioralOrSwitch &&
      this.compiledCouplings.length === 0 &&
      this.compiledTlines.length === 0 &&
      this.compiledJfets.length === 0 &&
      sparsePlan !== undefined &&
      (this.compiledDiodes.length > 0 || this.compiledBjts.length > 0 || this.mosSoa.count > 0) &&
      (this.mosSoa.count === 0 || this.mosSoa.allSimpleLevel1);
    const syncStateVmFromV = (): void => {
      const ms = this.mosSoa;
      for (let m = 0, baseM = 0; m < ms.count; m++, baseM += 5) {
        const dIdx = ms.d[m]!;
        const gIdx = ms.g[m]!;
        const sIdx = ms.s[m]!;
        const bIdx = ms.b[m]!;
        const pol = ms.pol[m]!;
        const vd = dIdx >= 0 ? stateV[dIdx]! : 0;
        const vg = gIdx >= 0 ? stateV[gIdx]! : 0;
        const vs = sIdx >= 0 ? stateV[sIdx]! : 0;
        const vb = bIdx >= 0 ? stateV[bIdx]! : 0;
        stateVm[baseM] = pol * (vg - vs);
        stateVm[baseM + 1] = pol * (vd - vs);
        stateVm[baseM + 2] = pol * (vs - vb);
        stateVm[baseM + 3] = pol * (vb - vd);
        stateVm[baseM + 4] = pol * (vb - vs);
      }
    };
    const syncStateSemiFromV = (): void => {
      for (let d = 0; d < this.compiledDiodes.length; d++) {
        const dev = this.compiledDiodes[d]!;
        const va = dev.a >= 0 ? stateV[dev.a]! : 0;
        const vc = dev.c >= 0 ? stateV[dev.c]! : 0;
        stateVd[d] = va - vc;
      }
      for (let q = 0; q < this.compiledBjts.length; q++) {
        const dev = this.compiledBjts[q]!;
        const vb = dev.b >= 0 ? stateV[dev.b]! : 0;
        const vc = dev.c >= 0 ? stateV[dev.c]! : 0;
        const ve = dev.e >= 0 ? stateV[dev.e]! : 0;
        stateVb[2 * q] = dev.pol * (vb - ve);
        stateVb[2 * q + 1] = dev.pol * (vb - vc);
      }
      if (this.mosSoa.count > 0) syncStateVmFromV();
    };
    const semiDCapBuf =
      canUseWasmNrSemiBase && capState !== undefined && this.compiledDiodes.length > 0
        ? new Float64Array(this.compiledDiodes.length * 3)
        : null;
    const semiBCapBuf =
      canUseWasmNrSemiBase && capState !== undefined && this.compiledBjts.length > 0
        ? new Float64Array(this.compiledBjts.length * 6)
        : null;
    const semiMCapBuf =
      canUseWasmNrSemiBase && capState !== undefined && this.mosSoa.count > 0
        ? new Float64Array(this.mosSoa.count * 18)
        : null;
    const semiOutMCapsI =
      canUseWasmNrSemiBase && capState !== undefined && this.mosSoa.count > 0
        ? new Float64Array(this.mosSoa.count * 5)
        : null;
    const packSemiCapsToBuf = (): void => {
      if (capState === undefined) return;
      if (semiDCapBuf !== null) {
        for (let d = 0; d < this.compiledDiodes.length; d++) {
          semiDCapBuf[3 * d] = capState.dQPrev[d]!;
          semiDCapBuf[3 * d + 1] = capState.dQPrev2[d]!;
          semiDCapBuf[3 * d + 2] = capState.dIPrev[d]!;
        }
      }
      if (semiBCapBuf !== null) {
        for (let q = 0; q < this.compiledBjts.length; q++) {
          semiBCapBuf[6 * q] = capState.bQbePrev[q]!;
          semiBCapBuf[6 * q + 1] = capState.bQbePrev2[q]!;
          semiBCapBuf[6 * q + 2] = capState.bIbePrev[q]!;
          semiBCapBuf[6 * q + 3] = capState.bQbcPrev[q]!;
          semiBCapBuf[6 * q + 4] = capState.bQbcPrev2[q]!;
          semiBCapBuf[6 * q + 5] = capState.bIbcPrev[q]!;
        }
      }
      if (semiMCapBuf !== null) {
        for (let m = 0; m < this.mosSoa.count; m++) {
          const o = 18 * m;
          semiMCapBuf[o] = capState.mQbdPrev[m]!;
          semiMCapBuf[o + 1] = capState.mQbdPrev2[m]!;
          semiMCapBuf[o + 2] = capState.mIbdPrev[m]!;
          semiMCapBuf[o + 3] = capState.mQbsPrev[m]!;
          semiMCapBuf[o + 4] = capState.mQbsPrev2[m]!;
          semiMCapBuf[o + 5] = capState.mIbsPrev[m]!;
          semiMCapBuf[o + 6] = capState.mCgsPrev[m]!;
          semiMCapBuf[o + 7] = capState.mCgdPrev[m]!;
          semiMCapBuf[o + 8] = capState.mCgbPrev[m]!;
          semiMCapBuf[o + 9] = capState.mIgsPrev[m]!;
          semiMCapBuf[o + 10] = capState.mIgdPrev[m]!;
          semiMCapBuf[o + 11] = capState.mIgbPrev[m]!;
          semiMCapBuf[o + 12] = capState.mVgsPrev[m]!;
          semiMCapBuf[o + 13] = capState.mVgdPrev[m]!;
          semiMCapBuf[o + 14] = capState.mVgbPrev[m]!;
          semiMCapBuf[o + 15] = capState.mDqGsPrev[m]!;
          semiMCapBuf[o + 16] = capState.mDqGdPrev[m]!;
          semiMCapBuf[o + 17] = capState.mDqGbPrev[m]!;
        }
      }
    };
    const syncSemiCapFromWasm = (): boolean => {
      if (capState === undefined) return true;
      if (!this.realCache?.solver.getNrSemiCapState) return false;
      if (!this.realCache.solver.getNrSemiCapState(semiDCapBuf, semiBCapBuf, semiMCapBuf)) return false;
      if (semiDCapBuf !== null) {
        for (let d = 0; d < this.compiledDiodes.length; d++) {
          capState.dQPrev[d] = semiDCapBuf[3 * d]!;
          capState.dQPrev2[d] = semiDCapBuf[3 * d + 1]!;
          capState.dIPrev[d] = semiDCapBuf[3 * d + 2]!;
        }
      }
      if (semiBCapBuf !== null) {
        for (let q = 0; q < this.compiledBjts.length; q++) {
          capState.bQbePrev[q] = semiBCapBuf[6 * q]!;
          capState.bQbePrev2[q] = semiBCapBuf[6 * q + 1]!;
          capState.bIbePrev[q] = semiBCapBuf[6 * q + 2]!;
          capState.bQbcPrev[q] = semiBCapBuf[6 * q + 3]!;
          capState.bQbcPrev2[q] = semiBCapBuf[6 * q + 4]!;
          capState.bIbcPrev[q] = semiBCapBuf[6 * q + 5]!;
        }
      }
      if (semiMCapBuf !== null) {
        for (let m = 0; m < this.mosSoa.count; m++) {
          const o = 18 * m;
          capState.mQbdPrev[m] = semiMCapBuf[o]!;
          capState.mQbdPrev2[m] = semiMCapBuf[o + 1]!;
          capState.mIbdPrev[m] = semiMCapBuf[o + 2]!;
          capState.mQbsPrev[m] = semiMCapBuf[o + 3]!;
          capState.mQbsPrev2[m] = semiMCapBuf[o + 4]!;
          capState.mIbsPrev[m] = semiMCapBuf[o + 5]!;
          capState.mCgsPrev[m] = semiMCapBuf[o + 6]!;
          capState.mCgdPrev[m] = semiMCapBuf[o + 7]!;
          capState.mCgbPrev[m] = semiMCapBuf[o + 8]!;
          capState.mIgsPrev[m] = semiMCapBuf[o + 9]!;
          capState.mIgdPrev[m] = semiMCapBuf[o + 10]!;
          capState.mIgbPrev[m] = semiMCapBuf[o + 11]!;
          capState.mVgsPrev[m] = semiMCapBuf[o + 12]!;
          capState.mVgdPrev[m] = semiMCapBuf[o + 13]!;
          capState.mVgbPrev[m] = semiMCapBuf[o + 14]!;
          capState.mDqGsPrev[m] = semiMCapBuf[o + 15]!;
          capState.mDqGdPrev[m] = semiMCapBuf[o + 16]!;
          capState.mDqGbPrev[m] = semiMCapBuf[o + 17]!;
        }
      }
      return true;
    };
    const mustSyncSemiCapFromWasm = (): void => {
      if (!syncSemiCapFromWasm()) {
        throw new Error('Failed to synchronize resident semiconductor capacitor history from WASM solver on fallback');
      }
    };
    const getSemiPackedParams = () => this.packWasmNrSemiParams(sparsePlan!);
    let wasmNrVmSeededToken = 0;
    let wasmNrStepDataUploaded = false;
    let wasmNrStepActive = false;
    let wasmNrSemiSeededToken = 0;
    let wasmNrSemiActive = false;

    // Online traveling-wave delayed-breakpoint scheduler for lossless transmission lines (T):
    // Mirrors SPICE3f5 TRAaccept: after landing on a breakpoint t_bp, checks each T-line's
    // outgoing traveling waves w1 = v1 + Z0*i1 and w2 = v2 + Z0*i2 on the next accepted step
    // and schedules t_bp + tl.td iff a genuine slope/step corner occurred on that line.
    // Provides unlimited reflection depth while keeping unrelated clocks/matched lines noise-free.
    const nTlines = this.compiledTlines.length;
    const tlineBpTimes: number[] = [];
    const tlineBpFromSrc: number[] = [];
    const MAX_TLINE_BP_HEAP = 200_000;
    const tlineLastSched = new Float64Array(nTlines);
    const tlinePendW1 = new Float64Array(nTlines);
    const tlinePendW2 = new Float64Array(nTlines);
    const tlinePendSlope1 = new Float64Array(nTlines);
    const tlinePendSlope2 = new Float64Array(nTlines);
    const tlineSrcBpIdx = new Int32Array(nTlines);
    const tlinePendCheck = new Uint8Array(nTlines);
    let pendingTlineBpT = nTlines > 0 ? 0 : -1;
    let pendingTlineSmooth = false;
    let pendingTlineFromSrc = false;
    if (nTlines > 0) {
      tlineLastSched.fill(-1);
      tlinePendCheck.fill(1);
      for (let ti = 0; ti < nTlines; ti++) {
        const tl = this.compiledTlines[ti]!;
        tlinePendW1[ti] = tl.histV1[0]! + tl.z0 * tl.histI1[0]!;
        tlinePendW2[ti] = tl.histV2[0]! + tl.z0 * tl.histI2[0]!;
      }
    }
    const pushTlineBp = (tb: number, fromSrc = 0): void => {
      if (!(tb > tTol && tb < tstop - tTol)) return;
      if (tlineBpTimes.length >= MAX_TLINE_BP_HEAP) {
        throw new Error(
          `transmission-line delayed breakpoint queue exceeded ${MAX_TLINE_BP_HEAP} pending events at t=${tb}`,
        );
      }
      let idx = tlineBpTimes.length;
      tlineBpTimes.push(tb);
      tlineBpFromSrc.push(fromSrc);
      while (idx > 0) {
        const parent = (idx - 1) >> 1;
        if (tlineBpTimes[parent]! <= tb) break;
        tlineBpTimes[idx] = tlineBpTimes[parent]!;
        tlineBpFromSrc[idx] = tlineBpFromSrc[parent]!;
        idx = parent;
      }
      tlineBpTimes[idx] = tb;
      tlineBpFromSrc[idx] = fromSrc;
    };
    const popTlineBp = (): number => {
      const fromSrc = tlineBpFromSrc[0]!;
      const lastT = tlineBpTimes.pop()!;
      const lastSrc = tlineBpFromSrc.pop()!;
      const len = tlineBpTimes.length;
      if (len > 0) {
        let idx = 0;
        while (true) {
          const left = (idx << 1) + 1;
          if (left >= len) break;
          const right = left + 1;
          const child = right < len && tlineBpTimes[right]! < tlineBpTimes[left]! ? right : left;
          if (tlineBpTimes[child]! >= lastT) break;
          tlineBpTimes[idx] = tlineBpTimes[child]!;
          tlineBpFromSrc[idx] = tlineBpFromSrc[child]!;
          idx = child;
        }
        tlineBpTimes[idx] = lastT;
        tlineBpFromSrc[idx] = lastSrc;
      }
      return fromSrc;
    };

    let deadbandKeepCount = 0;

    while (t < tstop - tTol) {
      const effectiveMaxAdaptiveSteps = Math.min(
        MAX_ADAPTIVE_STEPS_HARD_CAP,
        maxAdaptiveSteps + consumedTlineBps * 10,
      );
      if (totalAccepted > effectiveMaxAdaptiveSteps) {
        throw new Error(`adaptive transient exceeded step limit at t=${t}`);
      }
      while (bpIdx < bps.length && bps[bpIdx]! <= t + tTol) bpIdx++;
      while (tlineBpTimes.length > 0 && tlineBpTimes[0]! <= t + tTol) popTlineBp();
      const nextSrcBp = bpIdx < bps.length ? bps[bpIdx]! : tstop;
      const nextTlBp = tlineBpTimes.length > 0 ? tlineBpTimes[0]! : tstop;
      const nextBp = nextSrcBp < nextTlBp ? nextSrcBp : nextTlBp;
      let hitBp = false;
      let hTry = h;
      if (opts.fraHook?.segmentHMax) {
        const segCap = opts.fraHook.segmentHMax(t);
        if (segCap > 0 && hTry > segCap) hTry = segCap;
      }
      if (t + hTry >= nextBp - tTol) {
        hTry = nextBp - t;
        hitBp = true;
      } else if (nextBp - (t + hTry) < 0.1 * hTry) {
        // Lookahead anti-sliver rule: split into two balanced steps instead of leaving a tiny sliver
        hTry = 0.5 * (nextBp - t);
      }
      if (t + hTry > tstop) {
        hTry = tstop - t;
        hitBp = true;
      }
      if (hTry <= 0) break;

      let accepted = false;
      let gmin = 0;
      let cmin = 0;
      let lteRejects = 0;
      let tryMethod: StepIntegrator =
        baseIntegrator === 'be' || forceBe
          ? 'be'
          : baseIntegrator === 'gear'
            ? (hPrev > 0 && hTry <= 2.4 * hPrev ? 'gear' : 'be')
            : 'trap';

      for (let attempt = 0; attempt < 36; attempt++) {
        const tNext = t + hTry;
        const dtPrev = tryMethod === 'gear' ? hPrev : 0;
        const stepIc = stepIntegratorCoeffs(tryMethod, hTry, dtPrev);
        const scale = stepIc.a0;
        const reuseLinearDenseLu =
          useDense && !nonlinear && cmin === 0 && hTry === cachedLinearH && dtPrev === cachedLinearDtPrev && tryMethod === cachedLinearMethod;
        const gC = cmin > 0 && hTry > 0 ? cmin / hTry : 0;
        if (useDense) {
          if (!reuseLinearDenseLu) {
            // Build stepBaseA = staticBaseA + C/L(hTry, tryMethod)
            stepBaseA!.set(denseStatic!.staticBaseA);
            const capStamps = denseStatic!.capStamps;
            for (let c = 0; c < capStamps.length; c++) {
              const cs = capStamps[c]!;
              const y = scale * cs.val;
              if (cs.i >= 0) stepBaseA![cs.i * size + cs.i]! += y;
              if (cs.j >= 0) stepBaseA![cs.j * size + cs.j]! += y;
              if (cs.i >= 0 && cs.j >= 0) {
                stepBaseA![cs.i * size + cs.j]! -= y;
                stepBaseA![cs.j * size + cs.i]! -= y;
              }
            }
            const indDiagStamps = denseStatic!.indDiagStamps;
            for (let l = 0; l < indDiagStamps.length; l++) {
              const ls = indDiagStamps[l]!;
              stepBaseA![ls.k * size + ls.k]! -= scale * ls.val;
            }
          }
          if (gC > 0) {
            for (let ni = 0; ni < n; ni++) {
              stepBaseA![ni * size + ni]! += gC;
            }
          }
        } else if (scale !== lastSparseScale || gC !== lastSparseGc) {
          // Stamp dynamic C/L/K/cmin directly into pre-compiled sparse pattern stepData
          const sp = sparsePlan!;
          sp.pattern.resetStepFromBase();
          const sData = sp.pattern.stepData;
          const capSlots = sp.capSlots;
          const capVals = sp.capVals;
          for (let c = 0; c < capVals.length; c++) {
            const y = scale * capVals[c]!;
            const o = 4 * c;
            if (capSlots[o]! >= 0) sData[capSlots[o]!]! += y;
            if (capSlots[o + 1]! >= 0) sData[capSlots[o + 1]!]! += y;
            if (capSlots[o + 2]! >= 0) sData[capSlots[o + 2]!]! -= y;
            if (capSlots[o + 3]! >= 0) sData[capSlots[o + 3]!]! -= y;
          }
          const indSlots = sp.indSlots;
          const indVals = sp.indVals;
          for (let l = 0; l < indVals.length; l++) {
            sData[indSlots[l]!]! -= scale * indVals[l]!;
          }
          const couplingSlots = sp.couplingSlots;
          const couplingM = sp.couplingM;
          for (let ci = 0; ci < couplingM.length; ci++) {
            const mScale = scale * couplingM[ci]!;
            const o = 2 * ci;
            sData[couplingSlots[o]!]! -= mScale;
            sData[couplingSlots[o + 1]!]! -= mScale;
          }
          if (gC > 0) {
            const diag = sp.diagSlots;
            for (let ni = 0; ni < n; ni++) {
              sData[diag[ni]!]! += gC;
            }
          }
          lastSparseScale = scale;
          lastSparseGc = gC;
          wasmNrStepDataUploaded = false;
        }

        if (useFastTranRhs) {
          adStepZ.fill(0);
          const a1 = stepIc.a1;
          const a2 = stepIc.a2;
          const b1 = stepIc.b1;
          for (let vi = 0; vi < vSrcEls.length; vi++) {
            adStepZ[vBranchRows[vi]!]! += this.sourceAt(vSrcEls[vi]!, tNext);
          }
          for (let ii = 0; ii < iSrcEls.length; ii++) {
            const val = this.sourceAt(iSrcEls[ii]!, tNext);
            const ci = iSrcI[ii]!;
            const cj = iSrcJ[ii]!;
            if (ci >= 0) adStepZ[ci]! -= val;
            if (cj >= 0) adStepZ[cj]! += val;
          }
          if (a2 !== 0) {
            for (let c = 0; c < nc; c++) {
              const ci = capI[c]!;
              const cj = capJ[c]!;
              const vprev = (ci >= 0 ? stateV[ci]! : 0) - (cj >= 0 ? stateV[cj]! : 0);
              const vprev2 = (ci >= 0 ? vBeforePrev[ci]! : 0) - (cj >= 0 ? vBeforePrev[cj]! : 0);
              const iprev = b1 !== 0 ? stateIc[c]! : 0;
              const cur = -(capVal[c]! * (a1 * vprev - a2 * vprev2) + b1 * iprev);
              if (ci >= 0) adStepZ[ci]! -= cur;
              if (cj >= 0) adStepZ[cj]! += cur;
            }
          } else if (b1 !== 0) {
            for (let c = 0; c < nc; c++) {
              const ci = capI[c]!;
              const cj = capJ[c]!;
              const vprev = (ci >= 0 ? stateV[ci]! : 0) - (cj >= 0 ? stateV[cj]! : 0);
              const cur = -(capVal[c]! * a1 * vprev + b1 * stateIc[c]!);
              if (ci >= 0) adStepZ[ci]! -= cur;
              if (cj >= 0) adStepZ[cj]! += cur;
            }
          } else {
            for (let c = 0; c < nc; c++) {
              const ci = capI[c]!;
              const cj = capJ[c]!;
              const vprev = (ci >= 0 ? stateV[ci]! : 0) - (cj >= 0 ? stateV[cj]! : 0);
              const cur = -(capVal[c]! * a1 * vprev);
              if (ci >= 0) adStepZ[ci]! -= cur;
              if (cj >= 0) adStepZ[cj]! += cur;
            }
          }
          const inds = this.inds;
          for (let l = 0; l < inds.length; l++) {
            const off = indBranchOffs[l]!;
            const iprev = stateI[off]!;
            const iprev2 = a2 !== 0 ? iBeforePrev[off]! : 0;
            const vprev = b1 !== 0 ? stateVl[l]! : 0;
            adStepZ[indBranchRows[l]!]! += -(inds[l]!.value * (a1 * iprev - a2 * iprev2) + b1 * vprev);
          }
        } else {
          this.fillDenseLinearRhs('tran', adStepZ, tranBidx, n, hTry, tryMethod, tNext, stateV, stateI, stateIc, stateVl, undefined, undefined, dtPrev, vBeforePrev, iBeforePrev);
        }
        if (gC > 0) {
          for (let ni = 0; ni < n; ni++) {
            adStepZ[ni]! += gC * stateV[ni]!;
          }
        }

        // Linear extrapolation predictor for LTE check & Newton warm-start
        const extrapRatio = hPrev > 0 ? Math.min(2.0, hTry / hPrev) : 0;
        if (extrapRatio > 0) {
          for (let i = 0; i < n; i++) vPred[i] = stateV[i]! + (stateV[i]! - vBeforePrev[i]!) * extrapRatio;
        } else {
          vPred.set(stateV);
        }

        let convergedStep = false;
        let itersUsed = 0;
        const maxIters = !nonlinear ? 1 : (gmin > 0 ? 120 : 40);
        const conservativeBjt = attempt >= 2;
        adPrevX.set(stateV, 0);
        adPrevX.set(stateI, n);
        const hasBehAd = this.hasBehavioralOrSwitch;
        const warmStartVPred = nonlinear && extrapRatio > 0 && attempt === 0 && !forceBe;

        // Zero-copy WASM Newton-Raphson fast path for pure Level-1 MOSFET sparse circuits:
        // Phase 5B-2A resident-state step ABI skips JS updateNonlinearState, vm copy, and unchanged stepData copy.
        let handledByWasmNr = false;
        let usedWasmStepThisAttempt = false;
        let usedWasmSemiStepThisAttempt = false;
        if (canUseWasmNrMosBase) {
          const rc = this.realCache;
          const sp = sparsePlan!;
          if (
            rc !== undefined &&
            rc.solver.supportsNrMosStepKernel === true &&
            rc.solver.setupNrMos !== undefined &&
            rc.solver.setNrMosVm !== undefined &&
            rc.solver.solveNrMosStep !== undefined &&
            rc.solver.commitNrMosVm !== undefined &&
            this.realSymbolicToken > 0 &&
            rc.solver.realPatternToken === this.realSymbolicToken &&
            rc.indptr === sp.pattern.csc.indptr &&
            rc.indices === sp.pattern.csc.indices
          ) {
            let nrReady = rc.solver.nrMosPatternToken === this.realSymbolicToken;
            if (!nrReady) {
              const ms = this.mosSoa;
              nrReady = rc.solver.setupNrMos({
                nNodes: n,
                nSize: size,
                count: ms.count,
                d: ms.d,
                g: ms.g,
                s: ms.s,
                b: ms.b,
                pol: ms.pol,
                vto0: ms.vto0,
                beta: ms.beta,
                lam: ms.lam,
                gamma: ms.gamma,
                phi: ms.phi,
                isat: ms.isat,
                vt: ms.vt,
                vcrit: ms.vcrit,
                mosSlots16: sp.mosSlots,
                diagSlots: sp.diagSlots,
              });
              wasmNrVmSeededToken = 0;
              wasmNrStepDataUploaded = false;
            }
            if (nrReady && wasmNrVmSeededToken !== this.realSymbolicToken) {
              if (wasmNrStepActive) syncStateVmFromV();
              if (rc.solver.setNrMosVm(stateVm)) {
                wasmNrVmSeededToken = this.realSymbolicToken;
                wasmNrStepActive = true;
              }
            }
            if (nrReady && wasmNrVmSeededToken === this.realSymbolicToken) {
              const nrRes = rc.solver.solveNrMosStep(
                wasmNrStepDataUploaded ? null : sp.pattern.stepData,
                adStepZ,
                adPrevX,
                warmStartVPred ? vPred : null,
                gmin,
                maxIters,
                conservativeBjt,
                adSolVec,
                1e-8,
              );
              if (nrRes !== null) {
                wasmNrStepDataUploaded = true;
                itersUsed = nrRes.iters;
                convergedStep = nrRes.converged;
                if (convergedStep) solVec = adSolVec;
                handledByWasmNr = true;
                usedWasmStepThisAttempt = true;
              } else {
                wasmNrStepDataUploaded = false;
                wasmNrVmSeededToken = 0;
                if (wasmNrStepActive) {
                  syncStateVmFromV();
                  wasmNrStepActive = false;
                }
              }
            }
          }
        } else if (canUseWasmNrSemiBase) {
          // Phase 5B-2B: Unified zero-copy WASM resident NR kernel for Diode + BJT (Gummel-Poon) + Level-1 MOSFET
          // including Diode (Cjo/Vj/M/Fc/Tt) and BJT (Cje/Cjc/Tf/Tr/Itf/Vtf/Xtf) dynamic junction/diffusion caps.
          const rc = this.realCache;
          const sp = sparsePlan!;
          if (
            rc !== undefined &&
            rc.solver.supportsNrSemiStepKernel === true &&
            rc.solver.setupNrSemi !== undefined &&
            rc.solver.setNrSemiState !== undefined &&
            rc.solver.solveNrSemiStep !== undefined &&
            rc.solver.commitNrSemiState !== undefined &&
            this.realSymbolicToken > 0 &&
            rc.solver.realPatternToken === this.realSymbolicToken &&
            rc.indptr === sp.pattern.csc.indptr &&
            rc.indices === sp.pattern.csc.indices
          ) {
            let semiReady = rc.solver.nrSemiPatternToken === this.realSymbolicToken;
            if (!semiReady) {
              if (wasmNrSemiActive) {
                mustSyncSemiCapFromWasm();
                syncStateSemiFromV();
                wasmNrSemiActive = false;
              }
              const packed = getSemiPackedParams();
              semiReady = rc.solver.setupNrSemi({
                nNodes: n,
                nSize: size,
                nDiodes: this.compiledDiodes.length,
                nBjts: this.compiledBjts.length,
                nMos: this.mosSoa.count,
                dInt: packed.dInt,
                dDbl: packed.dDbl,
                bInt: packed.bInt,
                bDbl: packed.bDbl,
                mInt: packed.mInt,
                mDbl: packed.mDbl,
                diagSlots: sp.diagSlots,
              });
              wasmNrSemiSeededToken = 0;
              wasmNrStepDataUploaded = false;
            }
            if (semiReady && wasmNrSemiSeededToken !== this.realSymbolicToken) {
              if (wasmNrSemiActive) {
                mustSyncSemiCapFromWasm();
                syncStateSemiFromV();
                wasmNrSemiActive = false;
              }
              packSemiCapsToBuf();
              if (
                rc.solver.setNrSemiState(
                  this.compiledDiodes.length > 0 ? stateVd : null,
                  this.compiledBjts.length > 0 ? stateVb : null,
                  this.mosSoa.count > 0 ? stateVm : null,
                  semiDCapBuf,
                  semiBCapBuf,
                  semiMCapBuf,
                )
              ) {
                wasmNrSemiSeededToken = this.realSymbolicToken;
                wasmNrSemiActive = true;
              }
            }
            if (semiReady && wasmNrSemiSeededToken === this.realSymbolicToken) {
              const nrRes = rc.solver.solveNrSemiStep(
                wasmNrStepDataUploaded ? null : sp.pattern.stepData,
                adStepZ,
                adPrevX,
                warmStartVPred ? vPred : null,
                gmin,
                maxIters,
                conservativeBjt,
                stepIc.a0,
                stepIc.a1,
                stepIc.a2,
                stepIc.b1,
                adSolVec,
                1e-8,
              );
              if (nrRes !== null) {
                wasmNrStepDataUploaded = true;
                itersUsed = nrRes.iters;
                convergedStep = nrRes.converged;
                if (convergedStep) solVec = adSolVec;
                handledByWasmNr = true;
                usedWasmSemiStepThisAttempt = true;
              } else {
                wasmNrStepDataUploaded = false;
                wasmNrSemiSeededToken = 0;
                if (wasmNrSemiActive) {
                  mustSyncSemiCapFromWasm();
                  syncStateSemiFromV();
                  wasmNrSemiActive = false;
                }
              }
            }
          }
        }

        if (!handledByWasmNr) {
          if (wasmNrStepActive) {
            syncStateVmFromV();
            wasmNrStepActive = false;
            wasmNrVmSeededToken = 0;
            wasmNrStepDataUploaded = false;
          }
          if (wasmNrSemiActive) {
            mustSyncSemiCapFromWasm();
            syncStateSemiFromV();
            wasmNrSemiActive = false;
            wasmNrSemiSeededToken = 0;
            wasmNrStepDataUploaded = false;
          }
          if (warmStartVPred) {
            // Warm-start junction states from predicted voltage (safely limited via pnjlim/fetlim)
            this.updateNonlinearState(vPred, stateVd, stateVb, stateVm, adCurVd, adCurVb, adCurVm, false);
            if (adCurVj.length > 0) {
              this.initJfetState(stateV, stateVj);
              this.updateJfetState(vPred, stateVj, adCurVj, false);
            }
          } else {
            adCurVd.set(stateVd);
            adCurVb.set(stateVb);
            adCurVm.set(stateVm);
            if (adCurVj.length > 0) this.initJfetState(stateV, adCurVj);
          }

          // Fallback to legacy vmIo WASM NR ABI if resident-state step ABI is not exported
          if (canUseWasmNrMosBase) {
            const rc = this.realCache;
            const sp = sparsePlan!;
            if (
              rc !== undefined &&
              rc.solver.supportsNrMosKernel === true &&
              rc.solver.setupNrMos !== undefined &&
              rc.solver.solveNrMos !== undefined &&
              this.realSymbolicToken > 0 &&
              rc.solver.realPatternToken === this.realSymbolicToken &&
              rc.indptr === sp.pattern.csc.indptr &&
              rc.indices === sp.pattern.csc.indices
            ) {
              let nrReady = rc.solver.nrMosPatternToken === this.realSymbolicToken;
              if (!nrReady) {
                const ms = this.mosSoa;
                nrReady = rc.solver.setupNrMos({
                  nNodes: n,
                  nSize: size,
                  count: ms.count,
                  d: ms.d,
                  g: ms.g,
                  s: ms.s,
                  b: ms.b,
                  pol: ms.pol,
                  vto0: ms.vto0,
                  beta: ms.beta,
                  lam: ms.lam,
                  gamma: ms.gamma,
                  phi: ms.phi,
                  isat: ms.isat,
                  vt: ms.vt,
                  vcrit: ms.vcrit,
                  mosSlots16: sp.mosSlots,
                  diagSlots: sp.diagSlots,
                });
                wasmNrStepDataUploaded = false;
                wasmNrVmSeededToken = 0;
              }
              if (nrReady) {
                const nrRes = rc.solver.solveNrMos(
                  sp.pattern.stepData,
                  adStepZ,
                  adPrevX,
                  adCurVm,
                  gmin,
                  maxIters,
                  conservativeBjt,
                  adSolVec,
                  1e-8,
                );
                if (nrRes !== null) {
                  itersUsed = nrRes.iters;
                  convergedStep = nrRes.converged;
                  if (convergedStep) solVec = adSolVec;
                  handledByWasmNr = true;
                }
              }
            }
          }
        }

        for (let iter = 0; !handledByWasmNr && iter < maxIters; iter++) {
          itersUsed = iter + 1;
          if (useDense) {
            adWorkZ.set(adStepZ);
            if (!nonlinear && cmin === 0) {
              if (!reuseLinearDenseLu) {
                adLinearLu!.set(stepBaseA!);
                if (!denseLuFactorInPlace(adLinearLu!, size, adLinearIpiv!)) {
                  cachedLinearH = -1;
                  cachedLinearDtPrev = -1;
                  break;
                }
                cachedLinearH = hTry;
                cachedLinearDtPrev = dtPrev;
                cachedLinearMethod = tryMethod;
              }
              denseLuSolveInPlace(adLinearLu!, size, adLinearIpiv!, adWorkZ);
            } else {
              denseWorkA!.set(stepBaseA!);
              if (nonlinear) {
                const nlDtPrev = tryMethod === 'be' ? 0 : hPrev;
                this.stampNonlinearDense(denseWorkA!, adWorkZ, size, n, adCurVd, adCurVb, adCurVm, gmin, hTry, stateVd, adPrevX, tranBidx, stateVb, stateVm, tryMethod, capState, adCurVj, nlDtPrev, tNext, behState);
              }
              if (!denseRealSolveInPlace(denseWorkA!, size, adWorkZ)) break;
            }
            solVec = adWorkZ;
          } else {
            const sp = sparsePlan!;
            sp.pattern.resetWorkFromStep();
            adWorkZ.set(adStepZ);
            if (nonlinear) {
              const nlDtPrev = tryMethod === 'be' ? 0 : hPrev;
              this.stampNonlinearSparse(sp, adWorkZ, n, adCurVd, adCurVb, adCurVm, gmin, hTry, stateVd, stateVb, stateVm, tryMethod, capState, adPrevX, adCurVj, nlDtPrev, tNext, behState);
            }
            try {
              solVec = this.solveRealCscInto(sp.pattern.csc, adWorkZ, adSolVec, false, true);
            } catch {
              break;
            }
          }
          if (!nonlinear) {
            convergedStep = true;
            break;
          }
          let jDelta = this.updateNonlinearState(solVec, adCurVd, adCurVb, adCurVm, adNxtVd, adNxtVb, adNxtVm, conservativeBjt);
          if (adCurVj.length > 0) {
            const jfetDelta = this.updateJfetState(solVec, adCurVj, adNxtVj, conservativeBjt);
            if (jfetDelta > jDelta) jDelta = jfetDelta;
          }
          // SPICE3 reltol/vntol convergence check across all nodes (and branches for behavioral/switches)
          let mosRegionChanged = false;
          if (jDelta < 1e-6 && this.compiledMos.length > 0) {
            const mosList = this.compiledMos;
            for (let m = 0, baseM = 0; m < mosList.length; m++, baseM += 5) {
              const prevDs = adCurVm[baseM + 1]!;
              const nextDs = adNxtVm[baseM + 1]!;
              const prevRev = prevDs < 0;
              const nextRev = nextDs < 0;
              if (prevRev !== nextRev) {
                mosRegionChanged = true;
                break;
              }
              const dev = mosList[m]!;
              const prevGs = prevRev ? adCurVm[baseM]! - prevDs : adCurVm[baseM]!;
              const nextGs = nextRev ? adNxtVm[baseM]! - nextDs : adNxtVm[baseM]!;
              let prevVth = dev.vto0;
              let nextVth = dev.vto0;
              if (dev.gamma > 0) {
                const sqrtPhi = Math.sqrt(dev.phi);
                const prevSb = prevRev ? adCurVm[baseM + 2]! + prevDs : adCurVm[baseM + 2]!;
                const nextSb = nextRev ? adNxtVm[baseM + 2]! + nextDs : adNxtVm[baseM + 2]!;
                if (prevSb !== 0) prevVth += dev.gamma * (Math.sqrt(Math.max(0.01, dev.phi + prevSb)) - sqrtPhi);
                if (nextSb !== 0) nextVth += dev.gamma * (Math.sqrt(Math.max(0.01, dev.phi + nextSb)) - sqrtPhi);
              }
              if ((prevGs - prevVth <= 0) !== (nextGs - nextVth <= 0)) {
                mosRegionChanged = true;
                break;
              }
            }
          }
          let nodeConverged = !mosRegionChanged && jDelta < 1e-6;
          let maxRelDiff = 0;
          const checkLen = hasBehAd ? size : n;
          for (let k = 0; k < checkLen; k++) {
            const xNew = solVec[k]!;
            const xOld = adPrevX[k]!;
            const absDiff = Math.abs(xNew - xOld);
            if (nodeConverged) {
              const tol = 1e-4 * Math.max(Math.abs(xNew), Math.abs(xOld)) + 1e-6;
              if (absDiff > tol) nodeConverged = false;
            }
            if (hasBehAd) {
              const rel = absDiff / (1 + Math.abs(xNew));
              if (rel > maxRelDiff) maxRelDiff = rel;
            }
          }
          if (nodeConverged) {
            nodeConverged = this.checkNonlinearCurrentResidual(
              adCurVd,
              adNxtVd,
              adCurVb,
              adNxtVb,
              adCurVm,
              adNxtVm,
              adCurVj,
              adNxtVj,
              adPrevX,
              solVec,
              tranBidx,
              hTry,
              tryMethod === 'be' ? 0 : hPrev,
              tryMethod,
              tNext,
              behState,
            );
          }
          if (hasBehAd && iter >= 8 && maxRelDiff > 1e-4) {
            const alpha = iter >= 24 ? 0.25 : 0.5;
            for (let k = 0; k < size; k++) adPrevX[k] = adPrevX[k]! + alpha * (solVec[k]! - adPrevX[k]!);
          } else {
            adPrevX.set(solVec);
          }
          const sVd = adCurVd; adCurVd = adNxtVd; adNxtVd = sVd;
          const sVb = adCurVb; adCurVb = adNxtVb; adNxtVb = sVb;
          const sVm = adCurVm; adCurVm = adNxtVm; adNxtVm = sVm;
          const sVj = adCurVj; adCurVj = adNxtVj; adNxtVj = sVj;
          if (nodeConverged) {
            convergedStep = true;
            break;
          }
        }

        if (!convergedStep) {
          tryMethod = 'be';
          gmin = gmin === 0 ? 1e-12 : Math.min(1e-6, gmin * 10);
          const maxStepToBp = Math.max(0, Math.min(nextBp, tstop) - t);
          if (hTry * 0.5 >= hMin) {
            hTry *= 0.5;
            if (attempt >= 3) {
              cmin = cmin === 0 ? 1e-13 : Math.min(1e-10, cmin * 10);
            }
          } else {
            // Already at hMin: clamp to nextBp/tstop so retries never overshoot a breakpoint,
            // and escalate cmin/gmin before failing on stiff snap-through edges.
            hTry = maxStepToBp > 0 ? Math.min(hMin, maxStepToBp) : hMin;
            if (cmin >= 1e-10 && gmin >= 1e-6) {
              throw new Error(`transient Newton did not converge at t=${tNext}`);
            }
            cmin = cmin === 0 ? 1e-13 : Math.min(1e-10, cmin * 10);
          }
          hitBp = t + hTry >= nextBp - tTol || t + hTry >= tstop - tTol;
          continue;
        }

        if (gmin > 0) {
          gminFallbackSteps++;
          if (gmin > maxGminUsed) maxGminUsed = gmin;
        }
        if (cmin > 0) {
          cminFallbackSteps++;
          if (cmin > maxCminUsed) maxCminUsed = cmin;
        }

        // SPICE3 divided-difference LTE check (skip on BE damping steps or very small steps)
        let maxErr = 0;
        if ((tryMethod === 'trap' || tryMethod === 'gear') && hPrev > 0 && hTry > hMin * 2) {
          if (hPrev2 > 0 && !forceBe) {
            // 2nd-order quadratic divided-difference predictor (matches O(h^3) Trap/Gear2 LTE)
            const invH1 = 1 / hPrev;
            const invH2 = 1 / hPrev2;
            const quadCoeff = (hTry * (hTry + hPrev)) / (hPrev + hPrev2);
            // Exact O(h^3) LTE ratio vs quadratic divided-difference predictor:
            //   vi - vp = (1/6) * x''' * h * (h + h1) * (h + h1 + h2)
            //   Trap LTE  = (1/12) * |x'''| * h^3  => factor = h^2 / (2 * (h + h1) * (h + h1 + h2))
            //   Gear2 LTE = (h^2*(h+h1))/(6*(2h+h1)) * |x'''| => factor = h*(h+h1) / ((2h+h1)*(h+h1+h2))
            const lteFactor = tryMethod === 'gear'
              ? (hTry * (hTry + hPrev)) / ((2 * hTry + hPrev) * (hTry + hPrev + hPrev2))
              : (hTry * hTry) / (2 * (hTry + hPrev) * (hTry + hPrev + hPrev2));
            for (let i = 0; i < n; i++) {
              const vn = stateV[i]!;
              const vn1 = vBeforePrev[i]!;
              const vn2 = vPrev2[i]!;
              const d1 = (vn - vn1) * invH1;
              const d0 = (vn1 - vn2) * invH2;
              const vp = vn + hTry * d1 + quadCoeff * (d1 - d0);
              vLtePred[i] = vp;
              const vi = solVec[i]!;
              const scaleV = 1e-3 * Math.max(Math.abs(vi), Math.abs(vp)) + 2e-4;
              const err = (Math.abs(vi - vp) * lteFactor) / scaleV;
              if (err > maxErr) maxErr = err;
            }
          } else {
            for (let i = 0; i < n; i++) {
              const vi = solVec[i]!;
              const vp = vPred[i]!;
              const scaleV = 2e-3 * Math.max(Math.abs(vi), Math.abs(vp)) + 5e-4;
              const err = Math.abs(vi - vp) / scaleV;
              if (err > maxErr) maxErr = err;
            }
          }
          const lteLimit = hPrev2 > 0 ? 7.0 : 8.0;
          if (maxErr > lteLimit && hTry > hMin * 2) {
            lteRejects++;
            if (lteRejects >= 6) {
              // Persistent slope discontinuity / fast switching kink: damp with 1st-order BE
              tryMethod = 'be';
              hTry = Math.max(hMin, hTry * 0.5);
            } else {
              const shrink = hPrev2 > 0
                ? Math.max(0.25, Math.min(0.5, Math.cbrt(5.0 / maxErr)))
                : Math.max(0.25, Math.min(0.5, Math.sqrt(5.0 / maxErr)));
              hTry = Math.max(hMin, hTry * shrink);
            }
            hitBp = false;
            continue;
          }
        }

        // Accept step!
        vPrev2.set(vBeforePrev);
        vPrev.set(stateV);
        iPrev.set(stateI);
        icPrev.set(stateIc);
        vBeforePrev.set(stateV);
        iBeforePrev.set(stateI);
        for (let i = 0; i < n; i++) stateV[i] = solVec[i]!;
        for (let b = 0; b < nb; b++) stateI[b] = solVec[n + b]!;
        if (adPrevVm !== undefined) adPrevVm.set(stateVm);
        let committedSemiCapsInWasm = false;
        if (usedWasmStepThisAttempt) {
          if (!this.realCache?.solver.commitNrMosVm?.()) {
            wasmNrVmSeededToken = 0;
            wasmNrStepActive = false;
            syncStateVmFromV();
          }
        } else if (usedWasmSemiStepThisAttempt) {
          if (capState !== undefined) {
            nlPrevDI!.set(capState.dIPrev);
            nlPrevBIbe!.set(capState.bIbePrev);
            nlPrevBIbc!.set(capState.bIbcPrev);
            nlPrevMIgs!.set(capState.mIgsPrev);
            nlPrevMIgd!.set(capState.mIgdPrev);
            nlPrevMIgb!.set(capState.mIgbPrev);
            nlPrevMIbd!.set(capState.mIbdPrev);
            nlPrevMIbs!.set(capState.mIbsPrev);
          }
          const okCommit = this.realCache?.solver.commitNrSemiState?.(
            stepIc.a0,
            stepIc.a1,
            stepIc.a2,
            stepIc.b1,
            capState !== undefined ? capState.dIPrev : null,
            capState !== undefined ? capState.bIbePrev : null,
            capState !== undefined ? capState.bIbcPrev : null,
            semiOutMCapsI,
          );
          if (okCommit) {
            if (capState !== undefined && semiOutMCapsI !== null) {
              for (let m = 0; m < this.mosSoa.count; m++) {
                const o = 5 * m;
                capState.mIgsPrev[m] = semiOutMCapsI[o]!;
                capState.mIgdPrev[m] = semiOutMCapsI[o + 1]!;
                capState.mIgbPrev[m] = semiOutMCapsI[o + 2]!;
                capState.mIbdPrev[m] = semiOutMCapsI[o + 3]!;
                capState.mIbsPrev[m] = semiOutMCapsI[o + 4]!;
              }
            }
            committedSemiCapsInWasm = capState !== undefined;
          } else {
            mustSyncSemiCapFromWasm();
            wasmNrSemiSeededToken = 0;
            wasmNrSemiActive = false;
            wasmNrStepDataUploaded = false;
            syncStateSemiFromV();
          }
        } else {
          stateVd.set(adCurVd);
          stateVb.set(adCurVb);
          stateVm.set(adCurVm);
        }
        if (capState !== undefined && !committedSemiCapsInWasm) {
          nlPrevDI!.set(capState.dIPrev);
          nlPrevBIbe!.set(capState.bIbePrev);
          nlPrevBIbc!.set(capState.bIbcPrev);
          nlPrevMIgs!.set(capState.mIgsPrev);
          nlPrevMIgd!.set(capState.mIgdPrev);
          nlPrevMIgb!.set(capState.mIgbPrev);
          nlPrevMIbd!.set(capState.mIbdPrev);
          nlPrevMIbs!.set(capState.mIbsPrev);
          nlPrevJIgs!.set(capState.jIgsPrev);
          nlPrevJIgd!.set(capState.jIgdPrev);
          this.commitNonlinearCapState(capState, tryMethod, hTry, stateVd, stateVb, stateVm, adPrevVm!, stateV, dtPrev);
        }
        if (behState !== undefined) {
          this.commitBehavioralTranState(behState, tryMethod, hTry, tryMethod === 'be' ? 0 : hPrev, tNext, solVec, tranBidx);
        }
        if (nTlines > 0) {
          const dtPend = pendingTlineBpT >= 0 ? tNext - pendingTlineBpT : 0;
          for (let ti = 0; ti < nTlines; ti++) {
            const tl = this.compiledTlines[ti]!;
            const k1 = tranBidx.get(tl.b1Name)!;
            const k2 = tranBidx.get(tl.b2Name)!;
            const v1 = (tl.n1p >= 0 ? stateV[tl.n1p]! : 0) - (tl.n1m >= 0 ? stateV[tl.n1m]! : 0);
            const v2 = (tl.n2p >= 0 ? stateV[tl.n2p]! : 0) - (tl.n2m >= 0 ? stateV[tl.n2m]! : 0);
            const i1 = stateI[k1 - n] ?? 0;
            const i2 = stateI[k2 - n] ?? 0;
            if (pendingTlineBpT >= 0 && dtPend > 0 && tlinePendCheck[ti] === 1) {
              const w1Now = v1 + tl.z0 * i1;
              const w2Now = v2 + tl.z0 * i2;
              const s1Old = tlinePendSlope1[ti]!;
              const s2Old = tlinePendSlope2[ti]!;
              const s1New = (w1Now - tlinePendW1[ti]!) / dtPend;
              const s2New = (w2Now - tlinePendW2[ti]!) / dtPend;
              let s1Pred = s1Old;
              let s2Pred = s2Old;
              let isLinear1 = false;
              let isLinear2 = false;
              // Quadratic (2nd-order divided-difference) slope predictor when 3 smooth pre-breakpoint
              // samples exist: cancels smooth C^2 curvature (e.g. SIN/RC) while preserving 100% of
              // true PWL/PULSE slope discontinuities (including small pulses on steep ramps).
              const preLen = tl.histT.length;
              if (preLen >= 3) {
                const dt1 = tl.histT[preLen - 1]! - tl.histT[preLen - 2]!;
                const dt2 = tl.histT[preLen - 2]! - tl.histT[preLen - 3]!;
                if (dt1 > 0 && dt2 > 0) {
                  const w1P1 = tl.histV1[preLen - 2]! + tl.z0 * tl.histI1[preLen - 2]!;
                  const w2P1 = tl.histV2[preLen - 2]! + tl.z0 * tl.histI2[preLen - 2]!;
                  const w1P2 = tl.histV1[preLen - 3]! + tl.z0 * tl.histI1[preLen - 3]!;
                  const w2P2 = tl.histV2[preLen - 3]! + tl.z0 * tl.histI2[preLen - 3]!;
                  const s1Prev2 = (w1P1 - w1P2) / dt2;
                  const s2Prev2 = (w2P1 - w2P2) / dt2;
                  // On locally linear (zero-curvature) traveling waves originating from an explicit
                  // source corner, drop the 5e-4 smooth-curvature margin even if an adjacent
                  // unrelated clock breakpoint shrank dt1/dt2 below the quadratic extrapolation guard.
                  isLinear1 = Math.abs(s1Old - s1Prev2) <= 1e-5 * Math.max(Math.abs(s1Old), Math.abs(s1Prev2), 1e-12);
                  isLinear2 = Math.abs(s2Old - s2Prev2) <= 1e-5 * Math.max(Math.abs(s2Old), Math.abs(s2Prev2), 1e-12);
                  if (pendingTlineSmooth && dt1 + dtPend <= 4 * (dt2 + dt1)) {
                    const extrap = (dt1 + dtPend) / (dt2 + dt1);
                    s1Pred = s1Old + (s1Old - s1Prev2) * extrap;
                    s2Pred = s2Old + (s2Old - s2Prev2) * extrap;
                  }
                }
              }
              const dSlope1 = Math.abs(s1New - s1Pred);
              const dSlope2 = Math.abs(s2New - s2Pred);
              // Pure slope-discontinuity check (SPICE3f5 TRAaccept): invariant to DC bias and dtPend.
              // 5e-4 (0.05%) stays >10x above quadratic SIN curvature error (~4e-5); zero relative
              // floor when reflecting a source-origin corner on a locally linear wave.
              const dtMin = hPrev > 0 && hPrev < dtPend ? hPrev : dtPend;
              const physFloor = 1e-9 / tl.td;
              const rel1 = pendingTlineFromSrc && isLinear1 ? 0 : 5e-4;
              const rel2 = pendingTlineFromSrc && isLinear2 ? 0 : 5e-4;
              const tol1 =
                rel1 * Math.max(Math.abs(s1New), Math.abs(s1Pred), Math.abs(s1Old)) +
                (1e-13 * Math.max(Math.abs(w1Now), Math.abs(tlinePendW1[ti]!)) + 1e-14) / dtMin +
                physFloor;
              const tol2 =
                rel2 * Math.max(Math.abs(s2New), Math.abs(s2Pred), Math.abs(s2Old)) +
                (1e-13 * Math.max(Math.abs(w2Now), Math.abs(tlinePendW2[ti]!)) + 1e-14) / dtMin +
                physFloor;
              if (dSlope1 > tol1 || dSlope2 > tol2) {
                const tb = pendingTlineBpT + tl.td;
                if (tb - tlineLastSched[ti]! > tTol) {
                  tlineLastSched[ti] = tb;
                  pushTlineBp(tb, pendingTlineFromSrc ? 1 : 0);
                }
              }
            }
            tl.histT.push(tNext);
            tl.histV1.push(v1);
            tl.histI1.push(i1);
            tl.histV2.push(v2);
            tl.histI2.push(i2);
            // Sliding-window pruning: keep 1 bracket point <= tNext - td so long/FRA runs stay O(steps per td)
            const hLen = tl.histT.length;
            if (hLen > 4096) {
              const cutoff = tNext - tl.td;
              if (tl.histT[2048]! <= cutoff) {
                let lo = 0;
                let hi = hLen - 1;
                while (hi - lo > 1) {
                  const mid = (lo + hi) >> 1;
                  if (tl.histT[mid]! <= cutoff) lo = mid;
                  else hi = mid;
                }
                if (lo > 2048) {
                  tl.histT.splice(0, lo);
                  tl.histV1.splice(0, lo);
                  tl.histI1.splice(0, lo);
                  tl.histV2.splice(0, lo);
                  tl.histI2.splice(0, lo);
                }
              }
            }
          }
          pendingTlineBpT = -1;
          tlinePendCheck.fill(0);
        }

        for (let c = 0; c < nc; c++) {
          const ci = capI[c]!;
          const cj = capJ[c]!;
          const vNow = (ci >= 0 ? stateV[ci]! : 0) - (cj >= 0 ? stateV[cj]! : 0);
          const vP1 = (ci >= 0 ? vPrev[ci]! : 0) - (cj >= 0 ? vPrev[cj]! : 0);
          const vP2 = (ci >= 0 ? vPrev2[ci]! : 0) - (cj >= 0 ? vPrev2[cj]! : 0);
          stateIc[c] =
            capVal[c] === 0
              ? 0
              : capVal[c]! * (stepIc.a0 * vNow - stepIc.a1 * vP1 + stepIc.a2 * vP2) - stepIc.b1 * stateIc[c]!;
        }
        if (baseIntegrator === 'trap') {
          for (let l = 0; l < this.inds.length; l++) {
            const li = indI[l]!;
            const lj = indJ[l]!;
            stateVl[l] = (li >= 0 ? stateV[li]! : 0) - (lj >= 0 ? stateV[lj]! : 0);
          }
        }

        // Interpolate onto exact requested .tran output grid points in (t, tNext]
        const tPrev = t;
        t = tNext;
        opts.fraHook?.onAcceptedStep(tPrev, t, vPrev, stateV, iPrev, stateI);
        const invSpan = 1 / hTry;
        while (nextOutStep <= steps) {
          const tOut = Math.min(tstop, nextOutStep * dtEff);
          if (tOut > t + tTol) break;
          const alpha = Math.max(0, Math.min(1, (tOut - tPrev) * invSpan));
          const outIdx = nextOutStep - firstIndex;
          if (outIdx >= 0 && outIdx < outLen) {
            times[outIdx] = tOut;
            const oneMinus = 1 - alpha;
            for (let i = 0; i < n; i++) nodeSamples[i]![outIdx] = vPrev[i]! * oneMinus + stateV[i]! * alpha;
            for (let b = 0; b < nb; b++) branchSamples[b]![outIdx] = iPrev[b]! * oneMinus + stateI[b]! * alpha;
            for (let c = 0; c < nc; c++) capSamples[c]![outIdx] = icPrev[c]! * oneMinus + stateIc[c]! * alpha;
            if (capState !== undefined && nlCapSamples !== undefined) {
              for (let d = 0; d < ndNl; d++) nlCapSamples.diodeI[d]![outIdx] = nlPrevDI![d]! * oneMinus + capState.dIPrev[d]! * alpha;
              for (let q = 0; q < nqNl; q++) {
                nlCapSamples.bjtIbe[q]![outIdx] = nlPrevBIbe![q]! * oneMinus + capState.bIbePrev[q]! * alpha;
                nlCapSamples.bjtIbc[q]![outIdx] = nlPrevBIbc![q]! * oneMinus + capState.bIbcPrev[q]! * alpha;
              }
              for (let m = 0; m < nmNl; m++) {
                nlCapSamples.mosIgs[m]![outIdx] = nlPrevMIgs![m]! * oneMinus + capState.mIgsPrev[m]! * alpha;
                nlCapSamples.mosIgd[m]![outIdx] = nlPrevMIgd![m]! * oneMinus + capState.mIgdPrev[m]! * alpha;
                nlCapSamples.mosIgb[m]![outIdx] = nlPrevMIgb![m]! * oneMinus + capState.mIgbPrev[m]! * alpha;
                nlCapSamples.mosIbd[m]![outIdx] = nlPrevMIbd![m]! * oneMinus + capState.mIbdPrev[m]! * alpha;
                nlCapSamples.mosIbs[m]![outIdx] = nlPrevMIbs![m]! * oneMinus + capState.mIbsPrev[m]! * alpha;
              }
              for (let j = 0; j < njNl; j++) {
                nlCapSamples.jfetIgs[j]![outIdx] = nlPrevJIgs![j]! * oneMinus + capState.jIgsPrev[j]! * alpha;
                nlCapSamples.jfetIgd[j]![outIdx] = nlPrevJIgd![j]! * oneMinus + capState.jIgdPrev[j]! * alpha;
              }
            }
          }
          nextOutStep++;
        }

        const ltePrevHPrev2 = hPrev2;
        hPrev2 = hitBp || tryMethod === 'be' ? 0 : hPrev;
        hPrev = hTry;
        totalAccepted++;
        // Update next step size
        const localSegCap = opts.fraHook?.segmentHMax ? opts.fraHook.segmentHMax(t) : 0;
        const localHMax = localSegCap > 0 ? Math.min(hMax, localSegCap) : hMax;
        if (hitBp && t < tstop - tTol) {
          let hitSrcBp = false;
          let hitTlineBp = false;
          let hitTlineFromSrc = false;
          while (bpIdx < bps.length && bps[bpIdx]! <= t + tTol) {
            hitSrcBp = true;
            bpIdx++;
          }
          while (tlineBpTimes.length > 0 && tlineBpTimes[0]! <= t + tTol) {
            if (popTlineBp() !== 0) hitTlineFromSrc = true;
            hitTlineBp = true;
          }
          if (hitTlineBp && !hitSrcBp) {
            consumedTlineBps++;
          }
          if (nTlines > 0 && (hitSrcBp || hitTlineBp)) {
            let anyPendingCheck = false;
            tlinePendCheck.fill(0);
            for (let ti = 0; ti < nTlines; ti++) {
              const tl = this.compiledTlines[ti]!;
              let hitOwnSrcBp = false;
              if (hitSrcBp) {
                const ownBps = tlineSrcBps[ti]!;
                let sIdx = tlineSrcBpIdx[ti]!;
                while (sIdx < ownBps.length && ownBps[sIdx]! <= t + tTol) {
                  hitOwnSrcBp = true;
                  sIdx++;
                }
                tlineSrcBpIdx[ti] = sIdx;
              }
              if (hitOwnSrcBp) {
                // Explicit PWL/PULSE/EXP/B(time) corner in this T-line's own connected component:
                // propagate t + td unconditionally (invariant to pulse amplitude, ramp slope, or DC bias).
                const tb = t + tl.td;
                if (tb - tlineLastSched[ti]! > tTol) {
                  tlineLastSched[ti] = tb;
                  pushTlineBp(tb, 1);
                }
              } else if (hitTlineBp) {
                // Delayed T-line arrival: arm TRAaccept reflection corner detector for next step.
                tlinePendCheck[ti] = 1;
                anyPendingCheck = true;
                const hLen = tl.histT.length;
                const w1Cur = tl.histV1[hLen - 1]! + tl.z0 * tl.histI1[hLen - 1]!;
                const w2Cur = tl.histV2[hLen - 1]! + tl.z0 * tl.histI2[hLen - 1]!;
                tlinePendW1[ti] = w1Cur;
                tlinePendW2[ti] = w2Cur;
                if (hLen >= 2) {
                  const dtPrev = tl.histT[hLen - 1]! - tl.histT[hLen - 2]!;
                  const w1Prev = tl.histV1[hLen - 2]! + tl.z0 * tl.histI1[hLen - 2]!;
                  const w2Prev = tl.histV2[hLen - 2]! + tl.z0 * tl.histI2[hLen - 2]!;
                  tlinePendSlope1[ti] = dtPrev > 0 ? (w1Cur - w1Prev) / dtPrev : 0;
                  tlinePendSlope2[ti] = dtPrev > 0 ? (w2Cur - w2Prev) / dtPrev : 0;
                } else {
                  tlinePendSlope1[ti] = 0;
                  tlinePendSlope2[ti] = 0;
                }
              }
            }
            if (anyPendingCheck) {
              pendingTlineBpT = t;
              pendingTlineSmooth = ltePrevHPrev2 > 0;
              pendingTlineFromSrc = hitTlineFromSrc;
            }
          }
          // Just landed on a breakpoint: damp next step with a short BE step so narrow pulses
          // and fast edges are resolved accurately before resuming 2nd-order Trap/Gear2.
          // Never jump `h` upward above the pre-breakpoint controller step size (matching SPICE3
          // dctran.c): if an internal switching wave is already propagating at small `h`,
          // jumping `h` up on a BE step (which skips LTE) would teleport the wave across stages.
          forceBe = true;
          const nextSrcAfter = bpIdx < bps.length ? bps[bpIdx]! : Number.POSITIVE_INFINITY;
          const nextTlAfter = tlineBpTimes.length > 0 ? tlineBpTimes[0]! : Number.POSITIVE_INFINITY;
          const nextRealBp = nextSrcAfter < nextTlAfter ? nextSrcAfter : nextTlAfter;
          const edgeStep = Number.isFinite(nextRealBp) && nextRealBp > t ? (nextRealBp - t) * 0.1 : dtEff * 0.25;
          h = Math.max(hMin, Math.min(h, localHMax, dtEff * 0.25, edgeStep));
          deadbandKeepCount = 0;
        } else {
          forceBe = false;
          if (attempt > 0) deadbandKeepCount = 0;
          const rawStepCap =
            opts.fraHook?.segmentHMax
              ? localHMax
              : baseIntegrator === 'be' || !nonlinear
                ? Math.min(hMax, dtEff)
                : hMax;
          const stepCap = baseIntegrator === 'gear' && hPrev > 0 ? Math.min(rawStepCap, 2.0 * hPrev) : rawStepCap;
          if (maxErr > 0 && (tryMethod === 'trap' || tryMethod === 'gear')) {
            // Optimal cubic/quadratic LTE step-size controller (Hairer-Wanner / SPICE3)
            // with asymmetric growth-only deadband [1.0, 1.25] (capped at 3 consecutive keeps):
            // step shrinks always apply immediately to preserve LTE margin, while modest growth
            // avoids needless sparse step-matrix rebuilds and slow decay cannot stall.
            const rawFactor = ltePrevHPrev2 > 0
              ? 0.9 * Math.cbrt(5.0 / maxErr)
              : 0.9 * Math.sqrt(5.0 / maxErr);
            const maxGrow = itersUsed > 14 ? 0.85 : itersUsed > 10 ? 1.2 : 1.8;
            const factor = Math.max(0.7, Math.min(maxGrow, rawFactor));
            if (factor >= 1.0 && factor <= 1.25 && hTry <= stepCap && hTry >= hMin && deadbandKeepCount < 3) {
              h = hTry;
              deadbandKeepCount++;
            } else {
              h = Math.min(stepCap, Math.max(hTry * factor, hMin));
              deadbandKeepCount = 0;
            }
          } else if (itersUsed <= 6) {
            h = Math.min(stepCap, Math.max(hTry * 1.6, hMin));
            deadbandKeepCount = 0;
          } else if (itersUsed > 14) {
            h = Math.max(hMin, hTry * 0.75);
            deadbandKeepCount = 0;
          } else {
            h = Math.min(stepCap, Math.max(hTry * 1.2, hMin));
            deadbandKeepCount = 0;
          }
        }
        accepted = true;
        break;
      }
      if (!accepted) throw new Error(`transient Newton did not converge at t=${t}`);
    }

    if (gminFallbackSteps > 0) {
      warnings.push(
        `TRAN_GMIN_RECOVERY: injected up to gmin=${maxGminUsed.toExponential(1)} S across ${gminFallbackSteps} step(s)`,
      );
    }
    if (cminFallbackSteps > 0) {
      warnings.push(
        `TRAN_CMIN_RECOVERY: injected up to cmin=${maxCminUsed.toExponential(1)} F across ${cminFallbackSteps} step(s)`,
      );
    }

    // Fill any final sample clipped by floating-point rounding
    while (nextOutStep <= steps) {
      const outIdx = nextOutStep - firstIndex;
      if (outIdx >= 0 && outIdx < outLen) {
        times[outIdx] = Math.min(tstop, nextOutStep * dtEff);
        for (let i = 0; i < n; i++) nodeSamples[i]![outIdx] = stateV[i]!;
        for (let b = 0; b < nb; b++) branchSamples[b]![outIdx] = stateI[b]!;
        for (let c = 0; c < nc; c++) capSamples[c]![outIdx] = stateIc[c]!;
        if (capState !== undefined && nlCapSamples !== undefined) {
          for (let d = 0; d < ndNl; d++) nlCapSamples.diodeI[d]![outIdx] = capState.dIPrev[d]!;
          for (let q = 0; q < nqNl; q++) {
            nlCapSamples.bjtIbe[q]![outIdx] = capState.bIbePrev[q]!;
            nlCapSamples.bjtIbc[q]![outIdx] = capState.bIbcPrev[q]!;
          }
          for (let m = 0; m < nmNl; m++) {
            nlCapSamples.mosIgs[m]![outIdx] = capState.mIgsPrev[m]!;
            nlCapSamples.mosIgd[m]![outIdx] = capState.mIgdPrev[m]!;
            nlCapSamples.mosIgb[m]![outIdx] = capState.mIgbPrev[m]!;
            nlCapSamples.mosIbd[m]![outIdx] = capState.mIbdPrev[m]!;
            nlCapSamples.mosIbs[m]![outIdx] = capState.mIbsPrev[m]!;
          }
          for (let j = 0; j < njNl; j++) {
            nlCapSamples.jfetIgs[j]![outIdx] = capState.jIgsPrev[j]!;
            nlCapSamples.jfetIgd[j]![outIdx] = capState.jIgdPrev[j]!;
          }
        }
      }
      nextOutStep++;
    }

    if (applyModTrap) {
      applyModTrapToOutputs(outLen, nodeSamples, branchSamples, capSamples, nlCapSamples);
    }

    const voltages: Record<string, Float64Array> = {};
    this.nodes.forEach((name, i) => (voltages[name] = nodeSamples[i]!));
    const branchCurrents: Record<string, Float64Array> = {};
    branches.forEach((e, i) => (branchCurrents[e.name] = branchSamples[i]!));
    const capCurrents: Record<string, Float64Array> = {};
    this.caps.forEach((e, c) => (capCurrents[e.name] = capSamples[c]!));
    return { times, voltages, branchCurrents, capCurrents, ...(nlCapSamples ? { nlCapCurrents: nlCapSamples } : {}), warnings };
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

  // Collect discontinuous sources (PULSE/PWL/EXP) for SPICE-style breakpoint damping:
  // stepping across a hard switching edge with pure trapezoidal causes +/-2Δt
  // ringing on inductors/capacitors; taking 1 Backward-Euler step at transitions
  // eliminates ringing while preserving 2nd-order accuracy everywhere else.
  const pulseSources = this.elements.filter(
    (e) => (e.kind === 'V' || e.kind === 'I') && (e.source?.kind === 'pulse' || e.source?.kind === 'pwl' || e.source?.kind === 'exp'),
  );
  const prevSrcVals = new Float64Array(pulseSources.length);
  for (let p = 0; p < pulseSources.length; p++) prevSrcVals[p] = this.sourceAt(pulseSources[p]!, 0);
  let dampNextStep = false;
  let lastMatrixMethod: StepIntegrator | undefined;
  const prevV2 = new Float64Array(n);
  prevV2.set(stateV);
  const prevI = new Float64Array(nb);
  prevI.set(stateI);
  const prevI2 = new Float64Array(nb);
  prevI2.set(stateI);
  const fixedPrevVm = capState !== undefined ? new Float64Array(stateVm.length) : undefined;
  let fixedGminFallbackSteps = 0;
  let fixedCminFallbackSteps = 0;
  let fixedMaxGminUsed = 0;
  let fixedMaxCminUsed = 0;
  const sparseFastRhsZ =
    !nonlinear && !useDense && this.compiledCouplings.length === 0 && this.compiledTlines.length === 0
      ? new Float64Array(size)
      : undefined;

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
    const useBeStep = baseIntegrator === 'be' || step === 0 || isTransition || dampNextStep;
    const stepMethod: StepIntegrator = useBeStep ? 'be' : baseIntegrator;
    const stepDtPrev = stepMethod === 'be' ? 0 : dtEff;
    dampNextStep = isTransition;
    prevV2.set(prevV);
    prevV.set(stateV);
    prevI2.set(prevI);
    prevI.set(stateI);

    let x: Float64Array;
    let usedStepHalving = false;
    if (!nonlinear) {
      if (useDense) {
        this.fillDenseLinearRhs('tran', denseWorkZ!, tranBidx, n, dtEff, stepMethod, tTarget, stateV, stateI, stateIc, stateVl, undefined, undefined, stepDtPrev, prevV2, prevI2);
        if (stepMethod === 'trap') {
          denseLuSolveInPlace(denseBaseTrap!, size, denseTrapIpiv!, denseWorkZ!);
        } else if (stepMethod === 'gear') {
          denseLuSolveInPlace(denseBaseGear!, size, denseGearIpiv!, denseWorkZ!);
        } else {
          denseLuSolveInPlace(denseBaseBe!, size, denseLuIpiv!, denseWorkZ!);
        }
        x = denseWorkZ!;
      } else {
        const needMatrix = step === 0 || lastMatrixMethod !== stepMethod;
        if (needMatrix) {
          const { A, z } = this.assembleReal('tran', {
            dt: dtEff,
            dtPrev: stepDtPrev,
            method: stepMethod,
            stateV,
            stateI,
            stateVPrev2: prevV2,
            stateIPrev2: prevI2,
            stateIc,
            stateVl,
            time: tTarget,
          });
          linearCsc = A.build();
          x = this.solveRealCsc(linearCsc, z);
          luReady = true;
          lastMatrixMethod = stepMethod;
        } else if (sparseFastRhsZ !== undefined) {
          this.fillDenseLinearRhs('tran', sparseFastRhsZ, tranBidx, n, dtEff, stepMethod, tTarget, stateV, stateI, stateIc, stateVl, undefined, undefined, stepDtPrev, prevV2, prevI2);
          x = this.solveRealCsc(linearCsc!, sparseFastRhsZ, luReady && (step & 63) !== 0);
        } else {
          const z = this.assembleRhsReal({
            dt: dtEff,
            dtPrev: stepDtPrev,
            method: stepMethod,
            stateV,
            stateI,
            stateVPrev2: prevV2,
            stateIPrev2: prevI2,
            stateIc,
            stateVl,
            time: tTarget,
            nodeIdx: flatNodeIdx,
            bidx: tranBidx,
            branches,
          });
          x = this.solveRealCsc(linearCsc!, z, luReady && (step & 63) !== 0);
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
        undefined,
        0,
        capState,
        stepDtPrev,
        prevV2,
        prevI2,
        behState,
      );
      if (primary.ok) {
        x = primary.x;
        if (fixedPrevVm !== undefined) fixedPrevVm.set(stateVm);
        stateVd.set(primary.vd);
        stateVb.set(primary.vb);
        stateVm.set(primary.vm);
        if (capState !== undefined) {
          this.commitNonlinearCapState(capState, stepMethod, dtEff, stateVd, stateVb, stateVm, fixedPrevVm!, x, stepDtPrev);
        }
        if (behState !== undefined) {
          this.commitBehavioralTranState(behState, stepMethod, dtEff, stepDtPrev, tTarget, x, tranBidx);
        }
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
          if (capState !== undefined && subCapState !== undefined) copyCapState(subCapState, capState);
          if (behState !== undefined && subBehState !== undefined) copyBehState(subBehState, behState);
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
              0,
              subCapState,
              0,
              undefined,
              undefined,
              subBehState,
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
            if (subCapState !== undefined && subPrevVm !== undefined) {
              subPrevVm.set(subCurVm);
              this.commitNonlinearCapState(subCapState, 'be', subDt, res.vd, res.vb, res.vm, subPrevVm, subCurV);
            }
            if (subBehState !== undefined) {
              this.commitBehavioralTranState(subBehState, 'be', subDt, 0, subTime, subLastX, tranBidx);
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
            fixedGminFallbackSteps++;
            if (1e-12 > fixedMaxGminUsed) fixedMaxGminUsed = 1e-12;
            recovered = true;
            usedStepHalving = true;
            break;
          }
        }
        if (!recovered && useDense) {
          // Final SPICE-style cshunt/gmin recovery for zero-cap snap-through / fast switching edges
          for (const cfg of [
            { subCount: 16, gmin: 1e-8, cmin: 1e-12 },
            { subCount: 32, gmin: 1e-7, cmin: 1e-11 },
            { subCount: 64, gmin: 1e-6, cmin: 1e-10 },
          ]) {
            const subDt = dtEff / cfg.subCount;
            const subBaseA = this.buildDenseLinearBase('tran', size, subDt, 'be').baseA;
            subCurV.set(stateV);
            subCurI.set(stateI);
            subCurIc.set(stateIc);
            subCurVl.set(stateVl);
            subCurVd.set(stateVd);
            subCurVb.set(stateVb);
            subCurVm.set(stateVm);
            if (capState !== undefined && subCapState !== undefined) copyCapState(subCapState, capState);
            if (behState !== undefined && subBehState !== undefined) copyBehState(subBehState, behState);
            let allOk = true;
            for (let sub = 0; sub < cfg.subCount; sub++) {
              const subTime = step * dtEff + (sub + 1) * subDt;
              const res = solveNonlinearSubstep(
                subDt, subTime, 'be',
                subCurV, subCurI, subCurIc, subCurVl, subCurVd, subCurVb, subCurVm,
                cfg.gmin, 120, subBaseA, cfg.cmin, subCapState,
                0, undefined, undefined, subBehState,
              );
              if (!res.ok) { allOk = false; break; }
              subLastX.set(res.x);
              for (let c = 0; c < this.caps.length; c++) {
                const ci = capI[c]!; const cj = capJ[c]!;
                const dv = (ci >= 0 ? subLastX[ci]! : 0) - (cj >= 0 ? subLastX[cj]! : 0)
                  - ((ci >= 0 ? subCurV[ci]! : 0) - (cj >= 0 ? subCurV[cj]! : 0));
                subCurIc[c] = (capVal[c]! / subDt) * dv;
              }
              for (let i = 0; i < n; i++) subCurV[i] = subLastX[i]!;
              for (let b = 0; b < nb; b++) subCurI[b] = subLastX[n + b]!;
              for (let l = 0; l < this.inds.length; l++) {
                const li = indI[l]!; const lj = indJ[l]!;
                subCurVl[l] = (li >= 0 ? subCurV[li]! : 0) - (lj >= 0 ? subCurV[lj]! : 0);
              }
              if (subCapState !== undefined && subPrevVm !== undefined) {
                subPrevVm.set(subCurVm);
                this.commitNonlinearCapState(subCapState, 'be', subDt, res.vd, res.vb, res.vm, subPrevVm, subCurV);
              }
              if (subBehState !== undefined) {
                this.commitBehavioralTranState(subBehState, 'be', subDt, 0, subTime, subLastX, tranBidx);
              }
              subCurVd.set(res.vd); subCurVb.set(res.vb); subCurVm.set(res.vm);
            }
            if (allOk) {
              x = subLastX;
              stateVd.set(subCurVd); stateVb.set(subCurVb); stateVm.set(subCurVm);
              fixedGminFallbackSteps++;
              if (cfg.gmin > fixedMaxGminUsed) fixedMaxGminUsed = cfg.gmin;
              fixedCminFallbackSteps++;
              if (cfg.cmin > fixedMaxCminUsed) fixedMaxCminUsed = cfg.cmin;
              recovered = true;
              usedStepHalving = true;
              break;
            }
          }
        }
        if (!recovered) throw new Error(`transient Newton did not converge at t=${tTarget}`);
      }
    }

    for (let i = 0; i < n; i++) stateV[i] = x[i]!;
    for (let b = 0; b < nb; b++) stateI[b] = x[n + b]!;
    if (usedStepHalving && capState !== undefined && subCapState !== undefined) {
      copyCapState(capState, subCapState);
    }
    if (usedStepHalving && behState !== undefined && subBehState !== undefined) {
      copyBehState(behState, subBehState);
    }
    if (usedStepHalving) {
      stateIc.set(subCurIc);
      if (baseIntegrator !== 'be') dampNextStep = true;
    } else {
      const stepIc = stepIntegratorCoeffs(stepMethod, dtEff, stepDtPrev);
      for (let c = 0; c < nc; c++) {
        const ci = capI[c]!;
        const cj = capJ[c]!;
        const vNow = (ci >= 0 ? stateV[ci]! : 0) - (cj >= 0 ? stateV[cj]! : 0);
        const vP1 = (ci >= 0 ? prevV[ci]! : 0) - (cj >= 0 ? prevV[cj]! : 0);
        const vP2 = (ci >= 0 ? prevV2[ci]! : 0) - (cj >= 0 ? prevV2[cj]! : 0);
        stateIc[c] =
          capVal[c] === 0
            ? 0
            : capVal[c]! * (stepIc.a0 * vNow - stepIc.a1 * vP1 + stepIc.a2 * vP2) - stepIc.b1 * stateIc[c]!;
      }
    }
    if (baseIntegrator === 'trap') {
      for (let l = 0; l < this.inds.length; l++) {
        const li = indI[l]!;
        const lj = indJ[l]!;
        stateVl[l] = (li >= 0 ? stateV[li]! : 0) - (lj >= 0 ? stateV[lj]! : 0);
      }
    }

    if (this.compiledTlines.length > 0) {
      const bidxTr = this.branchIdxMap('tran');
      for (const tl of this.compiledTlines) {
        const k1 = bidxTr.get(tl.b1Name)!;
        const k2 = bidxTr.get(tl.b2Name)!;
        tl.histT.push(tTarget);
        tl.histV1.push((tl.n1p >= 0 ? stateV[tl.n1p]! : 0) - (tl.n1m >= 0 ? stateV[tl.n1m]! : 0));
        tl.histI1.push(stateI[k1 - n] ?? 0);
        tl.histV2.push((tl.n2p >= 0 ? stateV[tl.n2p]! : 0) - (tl.n2m >= 0 ? stateV[tl.n2m]! : 0));
        tl.histI2.push(stateI[k2 - n] ?? 0);
        const hLen = tl.histT.length;
        if (hLen > 4096) {
          const cutoff = tTarget - tl.td;
          if (tl.histT[2048]! <= cutoff) {
            let lo = 0;
            let hi = hLen - 1;
            while (hi - lo > 1) {
              const mid = (lo + hi) >> 1;
              if (tl.histT[mid]! <= cutoff) lo = mid;
              else hi = mid;
            }
            if (lo > 2048) {
              tl.histT.splice(0, lo);
              tl.histV1.splice(0, lo);
              tl.histI1.splice(0, lo);
              tl.histV2.splice(0, lo);
              tl.histI2.splice(0, lo);
            }
          }
        }
      }
    }

    opts.fraHook?.onAcceptedStep(step * dtEff, tTarget, prevV, stateV, prevI, stateI);

    // 只保存 tstart 之后的采样（内部积分不跳过：固定步长引擎没有稳态捷径）。
    const outIdx = step + 1 - firstIndex;
    if (outIdx >= 0) {
      times[outIdx] = tTarget;
      for (let i = 0; i < n; i++) nodeSamples[i]![outIdx] = stateV[i]!;
      for (let b = 0; b < nb; b++) branchSamples[b]![outIdx] = stateI[b]!;
      for (let c = 0; c < nc; c++) capSamples[c]![outIdx] = stateIc[c]!;
      if (capState !== undefined && nlCapSamples !== undefined) {
        for (let d = 0; d < ndNl; d++) nlCapSamples.diodeI[d]![outIdx] = capState.dIPrev[d]!;
        for (let q = 0; q < nqNl; q++) {
          nlCapSamples.bjtIbe[q]![outIdx] = capState.bIbePrev[q]!;
          nlCapSamples.bjtIbc[q]![outIdx] = capState.bIbcPrev[q]!;
        }
        for (let m = 0; m < nmNl; m++) {
          nlCapSamples.mosIgs[m]![outIdx] = capState.mIgsPrev[m]!;
          nlCapSamples.mosIgd[m]![outIdx] = capState.mIgdPrev[m]!;
          nlCapSamples.mosIgb[m]![outIdx] = capState.mIgbPrev[m]!;
          nlCapSamples.mosIbd[m]![outIdx] = capState.mIbdPrev[m]!;
          nlCapSamples.mosIbs[m]![outIdx] = capState.mIbsPrev[m]!;
        }
        for (let j = 0; j < njNl; j++) {
          nlCapSamples.jfetIgs[j]![outIdx] = capState.jIgsPrev[j]!;
          nlCapSamples.jfetIgd[j]![outIdx] = capState.jIgdPrev[j]!;
        }
      }
    }
  }

  if (fixedGminFallbackSteps > 0) {
    warnings.push(
      `TRAN_GMIN_RECOVERY: injected up to gmin=${fixedMaxGminUsed.toExponential(1)} S across ${fixedGminFallbackSteps} step(s)`,
    );
  }
  if (fixedCminFallbackSteps > 0) {
    warnings.push(
      `TRAN_CMIN_RECOVERY: injected up to cmin=${fixedMaxCminUsed.toExponential(1)} F across ${fixedCminFallbackSteps} step(s)`,
    );
  }

  if (applyModTrap) {
    applyModTrapToOutputs(outLen, nodeSamples, branchSamples, capSamples, nlCapSamples);
  }

  const voltages: Record<string, Float64Array> = {};
  this.nodes.forEach((name, i) => (voltages[name] = nodeSamples[i]!));
  const branchCurrents: Record<string, Float64Array> = {};
  branches.forEach((e, i) => (branchCurrents[e.name] = branchSamples[i]!));
  const capCurrents: Record<string, Float64Array> = {};
  this.caps.forEach((e, c) => (capCurrents[e.name] = capSamples[c]!));
  return { times, voltages, branchCurrents, capCurrents, ...(nlCapSamples ? { nlCapCurrents: nlCapSamples } : {}), warnings };
}
