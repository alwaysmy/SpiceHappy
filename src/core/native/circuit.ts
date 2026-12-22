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
import {
  collectBehavioralTimeBreakpoints,
  commitBehavioralExprState,
  compileBehavioralExpr,
  compileBehavioralTable,
  initBehavioralExprState,
  type BehEvalContext,
  type BehavioralTranState,
  type CompiledBehavioralExpr,
} from './behavioral.js';

import {
  K_OVER_Q,
  VT,
  DEFAULT_IS,
  DEFAULT_N,
  RealCscBuilder,
  RealFastPattern,
  DcResult,
  TranResult,
  AcResult,
  AcPlanEntry,
  AcSmallSignal,
  AC_COEF_CONST,
  AC_COEF_R,
  AC_COEF_VALUE,
  AC_COEF_SOURCE,
  AcEmitter,
  emitAcBranch,
  AcVarWrite,
  AcVaryingElement,
  AcFastPattern,
  CompiledDiode,
  CompiledBjt,
  CompiledMos,
  NativeTranMethod,
  StepIntegrator,
  stepIntegratorCoeffs,
  NonlinearCapState,
  EPS_OX,
  bjtChargeAndCap,
  diodeChargeAndCap,
  evalBjtGummelPoon,
  evalMosCaps,
  evalMosLevel1,
  expLin,
  CompiledSwitch,
  CompiledBehavioral,
  evalBehavioralMna,
  fillBehavioralVarValues,
  evalSmoothSwitch,
  CompiledLinear,
  CompiledJfet,
  CompiledCoupling,
  CompiledTline,
  evalJfetCaps,
  evalJfetOrMesfet,
  interpTlineHistory,
  ComplexCscBuilder,
} from './devices.js';
export type { DcResult, TranResult, AcResult } from './devices.js';
export type SourceOverride = { name: string; value: number } | ReadonlyMap<string, number>;

function getSourceOverride(override: SourceOverride | undefined, name: string): number | undefined {
  if (!override) return undefined;
  if (typeof (override as ReadonlyMap<string, number>).get === 'function') {
    return (override as ReadonlyMap<string, number>).get(name);
  }
  const single = override as { name: string; value: number };
  return single.name === name ? single.value : undefined;
}
import { acSweep as acSweepImpl, factorizeAndSolveComplex, solveAc as solveAcImpl } from './ac-solver.js';
import { solveDcSweep as solveDcSweepImpl, solveOperatingPoint as solveOperatingPointImpl } from './dc-solver.js';
import {
  buildFrequencyGrid,
  solveNoise as solveNoiseImpl,
  solveTf as solveTfImpl,
  type NoiseResult,
  type TfOutVar,
  type TfResult,
} from './tf-noise-solver.js';
import { solveTranImpl, type TranFraHook } from './tran-solver.js';

const EXP_80 = Math.exp(80);
const EXP_M80 = Math.exp(-80);
const EXP_60 = Math.exp(60);
const EXP_M60 = Math.exp(-60);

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
  /** Base directory for resolving `.include` / `.lib` files. */
  baseDir?: string;
}


export class NativeCircuit {
  readonly nodes: string[];
  /** @internal */ readonly index = new Map<string, number>();
  /** @internal */ readonly elements: NativeElement[];
  /** @internal */ readonly models: Map<string, NativeModel>;
  /** @internal */ readonly diodes: NativeElement[];
  /** @internal */ readonly bjts: NativeElement[];
  /** @internal */ readonly mosfets: NativeElement[];
  /** @internal */ readonly switches: NativeElement[];
  /** @internal */ readonly behaviorals: NativeElement[];
  /** @internal */ readonly caps: NativeElement[];
  /** @internal */ readonly inds: NativeElement[];
  /** @internal */ readonly ic: NativeInitialConditions;
  /** @internal */ readonly nodeset: Map<string, number>;
  /** @internal */ readonly capIdx = new Map<NativeElement, number>();
  /** @internal */ readonly indIdx = new Map<NativeElement, number>();
  /** @internal */ readonly realFactory: () => SparseSolver;
  /** @internal */ readonly complexFactory: () => ComplexSparseSolver;
  /** @internal */ readonly hasCustomRealFactory: boolean;
  /** @internal */ readonly maxNewton: number;
  /** @internal */ readonly ownsSolvers: boolean;
  /** @internal */ readonly denseFastThreshold: number;
  /** @internal */ readonly compiledDiodes: CompiledDiode[];
  /** @internal */ readonly compiledBjts: CompiledBjt[];
  /** @internal */ readonly compiledMos: CompiledMos[];
  /** @internal */ readonly mosSoa: {
    readonly count: number;
    readonly d: Int32Array;
    readonly g: Int32Array;
    readonly s: Int32Array;
    readonly b: Int32Array;
    readonly pol: Float64Array;
    readonly vto0: Float64Array;
    readonly beta: Float64Array;
    readonly lam: Float64Array;
    readonly gamma: Float64Array;
    readonly phi: Float64Array;
    readonly sqrtPhi: Float64Array;
    readonly isat: Float64Array;
    readonly vt: Float64Array;
    readonly vcrit: Float64Array;
    readonly hasBdDiode: Uint8Array;
    readonly hasBsDiode: Uint8Array;
    readonly hasAnyGamma: boolean;
    readonly hasAnyCap: boolean;
    readonly allSimpleLevel1: boolean;
  };
  /** @internal */ readonly compiledSwitches: CompiledSwitch[];
  /** @internal */ readonly compiledBehaviorals: CompiledBehavioral[];
  /** @internal */ readonly totalBehDdt: number;
  /** @internal */ readonly totalBehIdt: number;
  /** @internal */ readonly behCtxScratch: BehEvalContext = { time: 0, dt: 0, a0: 0, a1: 0, a2: 0, b1: 0, ddtA0: 0, ddtA1: 0, ddtA2: 0 };
  /** @internal */ readonly compiledJfets: CompiledJfet[];
  /** @internal */ readonly compiledCouplings: CompiledCoupling[];
  /** @internal */ readonly compiledTlines: CompiledTline[];
  /** @internal */ readonly compiledLinear: CompiledLinear[];
  /** @internal */ readonly temperatureC: number;
  /** @internal */ readonly branchesCache = new Map<'dc' | 'tran' | 'ac' | 'init', NativeElement[]>();
  /** @internal */ readonly bidxCache = new Map<'dc' | 'tran' | 'ac' | 'init', Map<string, number>>();
  /** @internal */ readonly rhsPlanCache = new Map<
    'dc' | 'tran' | 'init',
    Array<{ item: CompiledLinear; branchRow: number; indBranchOffset: number }>
  >();

  /** @internal */ realCache: { indptr: Int32Array; indices: Int32Array; data: Float64Array; solver: SparseSolver; factorEpoch: number } | undefined;
  /** @internal */ realSymbolicToken = 0;
  /** @internal */ sparsePlanCache: ReturnType<NativeCircuit['buildSparseTranPattern']> | undefined;
  /** @internal */ wasmNrSemiPackedCache: {
    dInt: Int32Array;
    dDbl: Float64Array;
    bInt: Int32Array;
    bDbl: Float64Array;
    mInt: Int32Array;
    mDbl: Float64Array;
  } | undefined;
  /** @internal */ needsAcInductorBranches = false;
  /** @internal */ tranDcInit = false;
  /** @internal */ residualScratch: Float64Array = new Float64Array(0);
  /** @internal */ complexCache: ComplexSparseSolver | undefined;
  /** Pattern currently analyzed by the symbolic-reuse complex ABI (undefined = none). */
  /** @internal */ complexSymbolic: { n: number; nnz: number; token?: number } | undefined;
  /** Set when the symbolic-reuse ABI failed once; the circuit then stays on the safe path. */
  /** @internal */ complexSymbolicBroken = false;
  /** AC assembly pattern (node/branch indices), resolved once and reused per frequency. */
  /** @internal */ acPlan: { branches: NativeElement[]; entries: AcPlanEntry[] } | undefined;
  /** Position-table fast path (built from the first frequency's CSC); undefined = builder path. */
  /** @internal */ acFast: AcFastPattern | undefined;
  /** Set when the fast path could not reproduce the first frequency exactly (fallback). */
  /** @internal */ acFastDisabled = false;
  /** Linearized D/Q/M stamps at the DC operating point (undefined = all-linear circuit). */
  /** @internal */ acSmallSignal: AcSmallSignal | undefined;

  /** Branch order of the most recent solve (for current reporting). */
  /** @internal */ lastBranches: NativeElement[] = [];
  /** SPICE3 default rise/fall edge time (= tstep) used when PULSE specifies tr=0 or tf=0. */
  /** @internal */ tranDefaultEdge = 0;
  /** Exact mapping from J/Z instance name to its synthetic parasitic RD/RS resistor names. */
  readonly jfetParasiticResistors: ReadonlyMap<string, { rd?: string; rs?: string }>;
  /** Exact mapping from ordinary Level-1 M instance name to its synthetic parasitic RD/RS resistor names. */
  readonly mosParasiticResistors: ReadonlyMap<string, { rd?: string; rs?: string }>;

  constructor(netlist: NativeNetlist, opts: NativeEngineOptions = {}) {
    this.elements = netlist.elements;
    this.models = netlist.models;
    this.jfetParasiticResistors = netlist.jfetParasiticResistors ?? new Map();
    this.mosParasiticResistors = netlist.mosParasiticResistors ?? new Map();
    // Node numbers follow first-appearance order (part of the result contract:
    // raw plot variable order, DC result `nodeOrder`). A Set keeps dedupe O(1) —
    // `Array.includes` here made construction O(nodes²) and dominated 5k-node runs.
    const nodes: string[] = [];
    const seen = new Set<string>();
    for (const e of this.elements) {
      if (e.kind === 'K') continue;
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
    this.switches = this.elements.filter((e) => e.kind === 'S' || e.kind === 'W');
    this.behaviorals = this.elements.filter((e) => e.behavioral !== undefined);
    this.temperatureC = netlist.temperatureC ?? 27;
    this.caps = this.elements.filter((e) => e.kind === 'C');
    this.inds = this.elements.filter((e) => e.kind === 'L');
    this.ic = netlist.ic;
    this.nodeset = netlist.nodeset;
    this.caps.forEach((e, i) => this.capIdx.set(e, i));
    this.inds.forEach((e, i) => this.indIdx.set(e, i));
    this.realFactory = opts.createRealSolver ?? (() => new DenseSolver());
    this.complexFactory = opts.createComplexSolver ?? (() => new DenseComplexSolver());
    this.hasCustomRealFactory = opts.createRealSolver !== undefined;
    this.maxNewton = opts.maxNewtonIterations ?? 200;
    this.ownsSolvers = opts.ownsSolvers !== false;
    const hasCustomFactory = opts.createRealSolver !== undefined || opts.createComplexSolver !== undefined;
    this.denseFastThreshold = opts.denseFastThreshold ?? (hasCustomFactory ? 0 : 128);

    const resolveIdx = (name: string | undefined): number => {
      if (!name) return -1;
      const idx = this.index.get(name);
      return idx === undefined ? -1 : idx;
    };

    // SPICE3f5 / LTspice thermal scaling (T_nom = 27 °C = 300.15 K)
    const tempK = this.temperatureC + 273.15;
    const isNominalTemp = Math.abs(this.temperatureC - 27) < 1e-9;
    const vtTemp = isNominalTemp ? VT : K_OVER_Q * tempK;
    const scaleIsat = (isNom: number, tnomC: number, eg: number, xti: number, nFactor: number): number => {
      if (isNominalTemp && Math.abs(tnomC - 27) < 1e-9) return isNom;
      const tNomK = tnomC + 273.15;
      const ratio = tempK / tNomK;
      return isNom * Math.pow(ratio, xti / nFactor) * Math.exp((eg / (nFactor * vtTemp)) * (ratio - 1));
    };

    this.compiledDiodes = this.diodes.map((e) => {
      const params = this.paramsOf(e);
      const nFactor = params['n'] ?? DEFAULT_N;
      const tnomC = params['tnom'] ?? 27;
      const eg = params['eg'] ?? 1.11;
      const xti = params['xti'] ?? 3.0;
      const isat = scaleIsat(params['is'] ?? DEFAULT_IS, tnomC, eg, xti, nFactor);
      const nvt = nFactor * vtTemp;
      const bv = params['bv'] ?? 0;
      const rawIbv = params['ibv'];
      const ibv = rawIbv !== undefined && rawIbv > 0 ? rawIbv : 1e-3;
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
        kf: Math.max(0, params['kf'] ?? 0),
        af: params['af'] ?? 1,
        hasCap: cjo > 0 || tt > 0,
      };
    });

    this.compiledBjts = this.bjts.map((e) => {
      const params = this.paramsOf(e);
      const model = e.model !== undefined ? this.models.get(e.model) : undefined;
      const isPnp = model?.type === 'pnp' || e.model === 'pnp';
      const tnomC = params['tnom'] ?? 27;
      const eg = params['eg'] ?? 1.11;
      const xti = params['xti'] ?? 3.0;
      const xtb = params['xtb'] ?? 0;
      const ratio = tempK / (tnomC + 273.15);
      const isat = scaleIsat(params['is'] ?? DEFAULT_IS, tnomC, eg, xti, 1.0);
      const nf = params['nf'] ?? 1;
      const nr = params['nr'] ?? 1;
      const ne = Math.max(0.1, params['ne'] ?? 1.5);
      const nc = Math.max(0.1, params['nc'] ?? 2.0);
      const vtf = nf * vtTemp;
      const vtr = nr * vtTemp;
      const vte = ne * vtTemp;
      const vtc = nc * vtTemp;
      const betaScale = Math.abs(ratio - 1) > 1e-12 && xtb !== 0 ? Math.pow(ratio, xtb) : 1;
      const iseNom = Math.max(0, params['ise'] ?? 0);
      const iscNom = Math.max(0, params['isc'] ?? 0);
      const ise = iseNom > 0 ? scaleIsat(iseNom, tnomC, eg, xti, ne) / betaScale : 0;
      const isc = iscNom > 0 ? scaleIsat(iscNom, tnomC, eg, xti, nc) / betaScale : 0;
      const cje = Math.max(0, params['cje'] ?? 0);
      const vje = Math.max(0.1, params['vje'] ?? 0.75);
      const mje = Math.min(0.95, Math.max(0, params['mje'] ?? 0.33));
      const cjc = Math.max(0, params['cjc'] ?? 0);
      const vjc = Math.max(0.1, params['vjc'] ?? 0.75);
      const mjc = Math.min(0.95, Math.max(0, params['mjc'] ?? 0.33));
      const fc = Math.min(0.95, Math.max(0.05, params['fc'] ?? 0.5));
      const tf = Math.max(0, params['tf'] ?? 0);
      const tr = Math.max(0, params['tr'] ?? 0);
      const itf = Math.max(0, params['itf'] ?? 0);
      const vtfCap = Math.max(0, params['vtf'] ?? 0);
      const xtf = Math.max(0, params['xtf'] ?? 0);
      return {
        c: resolveIdx(e.nodes[0]),
        b: resolveIdx(e.nodes[1]),
        e: resolveIdx(e.nodes[2]),
        pol: isPnp ? -1 : 1,
        isat,
        bf: (params['bf'] ?? 100) * betaScale,
        br: (params['br'] ?? 1) * betaScale,
        vaf: Math.max(0, params['vaf'] ?? 0),
        varEarly: Math.max(0, params['var'] ?? 0),
        ikf: Math.max(0, params['ikf'] ?? 0),
        ikr: Math.max(0, params['ikr'] ?? 0),
        ise,
        vte,
        isc,
        vtc,
        vtf,
        vtr,
        vcrit: diodeVcrit(vtf, isat),
        cje,
        vje,
        mje,
        cjc,
        vjc,
        mjc,
        fc,
        tf,
        tr,
        itf,
        vtfCap,
        xtf,
        kf: Math.max(0, params['kf'] ?? 0),
        af: params['af'] ?? 1,
        hasCap: cje > 0 || cjc > 0 || tf > 0 || tr > 0,
      };
    });

    this.compiledMos = this.mosfets.map((e) => {
      const params = this.paramsOf(e);
      const model = e.model !== undefined ? this.models.get(e.model) : undefined;
      const isVdmos = model?.type === 'vdmos';
      const isPmos = isVdmos
        ? (model?.params['pchan'] ?? 0) > 0
        : (model?.type === 'pmos' || e.model === 'pmos');
      const pol = isPmos ? -1 : 1;
      const rawVto = params['vto'] ?? (isVdmos ? (isPmos ? -2 : 2) : (isPmos ? -1 : 1));
      const tnomC = params['tnom'] ?? 27;
      const ratio = tempK / (tnomC + 273.15);
      const kpNom = params['kp'] ?? (isVdmos ? 1 : 1e-3);
      const kp = Math.abs(ratio - 1) > 1e-12 ? kpNom * Math.pow(ratio, -1.5) : kpNom;
      const w = params['w'] ?? 100e-6;
      const l = params['l'] ?? 100e-6;
      const ld = Math.max(0, params['ld'] ?? 0);
      const lEff = Math.max(1e-12, l - 2 * ld);
      const tox = isVdmos ? 0 : (params['tox'] ?? 0);
      const oxideCap = tox > 0 ? (EPS_OX / tox) * w * lEff : 0;
      const cgsOvl = isVdmos ? 0 : Math.max(0, params['cgso'] ?? 0) * w;
      const cgdOvl = isVdmos ? 0 : Math.max(0, params['cgdo'] ?? 0) * w;
      const cgbOvl = isVdmos ? 0 : Math.max(0, params['cgbo'] ?? 0) * lEff;
      const cgdmax = isVdmos ? Math.max(0, params['cgdmax'] ?? 0) : 0;
      const cgdmin = isVdmos ? Math.max(0, params['cgdmin'] ?? 0) : 0;
      const vdmosA = isVdmos ? Math.max(1e-6, params['a'] ?? 1) : 1;
      const cgsVdmos = isVdmos ? Math.max(0, params['cgs'] ?? 0) : 0;
      const czbd = isVdmos ? 0 : Math.max(0, params['cbd'] ?? 0);
      const czbs = isVdmos ? 0 : Math.max(0, params['cbs'] ?? 0);
      const pb = Math.max(0.1, params['pb'] ?? params['vj'] ?? 0.8);
      const mj = Math.min(0.95, Math.max(0, params['mj'] ?? 0.5));
      const fc = Math.min(0.95, Math.max(0.05, params['fc'] ?? 0.5));
      const fcpb = fc * pb;
      const f1 = Math.abs(1 - mj) > 1e-6
        ? (pb * (1 - Math.pow(1 - fc, 1 - mj))) / (1 - mj)
        : -pb * Math.log(1 - fc);
      const f2 = Math.pow(1 - fc, 1 + mj);
      const f3 = 1 - fc * (1 + mj);
      const hasCap = isVdmos
        ? (cgdmax > 0 || cgdmin > 0 || cgsVdmos > 0)
        : (oxideCap > 0 || cgsOvl > 0 || cgdOvl > 0 || cgbOvl > 0 || czbd > 0 || czbs > 0);
      const isatNom = isVdmos ? 0 : Math.max(0, params['is'] ?? DEFAULT_IS);
      const isat = isatNom > 0 ? scaleIsat(isatNom, tnomC, 1.11, 0, 1.0) : 0;
      return {
        d: resolveIdx(e.nodes[0]),
        g: resolveIdx(e.nodes[1]),
        s: resolveIdx(e.nodes[2]),
        b: resolveIdx(e.nodes[3]),
        pol,
        isVdmos,
        mtriode: isVdmos ? Math.max(1e-6, params['mtriode'] ?? 1) : 1,
        vto0: pol * rawVto,
        beta: isVdmos ? kp : kp * (w / lEff),
        lam: params['lambda'] ?? 0,
        gamma: isVdmos ? 0 : Math.max(0, params['gamma'] ?? 0),
        phi: Math.max(0.1, params['phi'] ?? 0.6),
        isat,
        vt: vtTemp,
        vcrit: isat > 0 ? diodeVcrit(vtTemp, isat) : 0.7,
        lEff,
        cox: tox > 0 ? EPS_OX / tox : EPS_OX / 1e-7,
        noiseOxideCap: (tox > 0 ? EPS_OX / tox : EPS_OX / 1e-7) * w * lEff,
        oxideCap,
        cgsOvl,
        cgdOvl,
        cgbOvl,
        cgdmax,
        cgdmin,
        vdmosA,
        cgsVdmos,
        czbd,
        czbs,
        pb,
        mj,
        fc,
        fcpb,
        f1,
        f2,
        f3,
        kf: Math.max(0, params['kf'] ?? 0),
        af: params['af'] ?? 1,
        hasCap,
      };
    });

    {
      const nm = this.compiledMos.length;
      const d = new Int32Array(nm);
      const g = new Int32Array(nm);
      const s = new Int32Array(nm);
      const b = new Int32Array(nm);
      const pol = new Float64Array(nm);
      const vto0 = new Float64Array(nm);
      const beta = new Float64Array(nm);
      const lam = new Float64Array(nm);
      const gamma = new Float64Array(nm);
      const phi = new Float64Array(nm);
      const sqrtPhi = new Float64Array(nm);
      const isat = new Float64Array(nm);
      const vt = new Float64Array(nm);
      const vcrit = new Float64Array(nm);
      const hasBdDiode = new Uint8Array(nm);
      const hasBsDiode = new Uint8Array(nm);
      let hasAnyGamma = false;
      let hasAnyCap = false;
      let allSimpleLevel1 = true;
      for (let m = 0; m < nm; m++) {
        const dev = this.compiledMos[m]!;
        d[m] = dev.d;
        g[m] = dev.g;
        s[m] = dev.s;
        b[m] = dev.b;
        pol[m] = dev.pol;
        vto0[m] = dev.vto0;
        beta[m] = dev.beta;
        lam[m] = dev.lam;
        gamma[m] = dev.gamma;
        phi[m] = dev.phi;
        sqrtPhi[m] = Math.sqrt(dev.phi);
        isat[m] = dev.isat;
        vt[m] = dev.vt;
        vcrit[m] = dev.vcrit;
        hasBdDiode[m] = dev.isat > 0 && dev.b !== dev.d ? 1 : 0;
        hasBsDiode[m] = dev.isat > 0 && dev.b !== dev.s ? 1 : 0;
        if (dev.gamma > 0) hasAnyGamma = true;
        if (dev.hasCap) hasAnyCap = true;
        if (dev.isVdmos || dev.mtriode !== 1) allSimpleLevel1 = false;
      }
      this.mosSoa = {
        count: nm,
        d, g, s, b, pol, vto0, beta, lam, gamma, phi, sqrtPhi, isat, vt, vcrit,
        hasBdDiode, hasBsDiode, hasAnyGamma, hasAnyCap, allSimpleLevel1,
      };
    }

    this.compiledSwitches = this.switches.map((e) => {
      const params = this.paramsOf(e);
      const ron = Math.max(1e-9, params['ron'] ?? 1);
      const roff = Math.max(1e-9, params['roff'] ?? 1e12);
      const isW = e.kind === 'W';
      let voff: number;
      let von: number;
      if (isW) {
        if (params['ion'] !== undefined || params['ioff'] !== undefined) {
          von = params['ion'] ?? 1e-3;
          voff = params['ioff'] ?? 0;
        } else {
          const it = params['it'] ?? 0;
          const ih = Math.max(1e-6, Math.abs(params['ih'] ?? 1e-4));
          voff = it - ih;
          von = it + ih;
        }
      } else {
        if (params['von'] !== undefined || params['voff'] !== undefined) {
          von = params['von'] ?? 1;
          voff = params['voff'] ?? 0;
        } else {
          const vt = params['vt'] ?? 0;
          const vh = Math.max(1e-6, Math.abs(params['vh'] ?? 1e-3));
          voff = vt - vh;
          von = vt + vh;
        }
      }
      return {
        kind: e.kind as 'S' | 'W',
        a: resolveIdx(e.nodes[0]),
        b: resolveIdx(e.nodes[1]),
        ca: e.ctrlNodes ? resolveIdx(e.ctrlNodes[0]) : -1,
        cb: e.ctrlNodes ? resolveIdx(e.ctrlNodes[1]) : -1,
        ...(e.ctrlSrc !== undefined ? { ctrlSrc: e.ctrlSrc } : {}),
        lnGoff: Math.log(1 / roff),
        lnGon: Math.log(1 / ron),
        goff: 1 / roff,
        gon: 1 / ron,
        voff,
        von,
      };
    });

    let ddtOff = 0;
    let idtOff = 0;
    this.compiledBehaviorals = this.behaviorals.map((e) => {
      const b = e.behavioral!;
      const expr =
        b.mode === 'table' && b.tablePairs
          ? compileBehavioralTable(b.expr, b.tablePairs.map(([x, y]) => `(${x},${y})`).join(' '), `${e.name} TABLE`, this.temperatureC)
          : compileBehavioralExpr(b.expr, this.temperatureC);
      const ddtOffset = ddtOff;
      const idtOffset = idtOff;
      ddtOff += expr.ddtCount;
      idtOff += expr.idtCount;
      return {
        e,
        kind: b.kind,
        a: resolveIdx(e.nodes[0]),
        b: resolveIdx(e.nodes[1]),
        expr,
        ddtOffset,
        idtOffset,
        varValues: new Float64Array(expr.vars.length),
        grad: new Float64Array(expr.vars.length),
      };
    });
    this.totalBehDdt = ddtOff;
    this.totalBehIdt = idtOff;

    this.compiledJfets = this.elements
      .filter((e) => e.kind === 'J' || e.kind === 'Z')
      .map((e) => {
        const params = this.paramsOf(e);
        const model = e.model !== undefined ? this.models.get(e.model) : undefined;
        const rawModelLower = e.model?.toLowerCase();
        const mtype = model?.type ?? (
          rawModelLower === 'pjf' || rawModelLower === 'njf' || rawModelLower === 'pmf' || rawModelLower === 'nmf'
            ? rawModelLower
            : (e.kind === 'Z' ? 'nmf' : 'njf')
        );
        const isP = mtype === 'pjf' || mtype === 'pmf';
        const isMesfet = e.kind === 'Z' || mtype === 'nmf' || mtype === 'pmf';
        const areaBase = e.params['area'] ?? e.value;
        const mult = e.params['m'] ?? 1;
        const area = areaBase * mult;
        if (!Number.isFinite(areaBase) || areaBase <= 0 || !Number.isFinite(mult) || mult <= 0 || !Number.isFinite(area) || area <= 0) {
          throw new Error(`${e.kind} element ${e.name}: area/M must be > 0 (got area=${areaBase}, m=${mult})`);
        }
        const tnomC = params['tnom'] ?? 27;
        if (!Number.isFinite(tnomC) || tnomC <= -273.15) {
          throw new Error(`${e.kind} element ${e.name}: invalid TNOM ${tnomC} °C (must be > -273.15 °C)`);
        }
        const dT = this.temperatureC - tnomC;
        const vtoNom = params['vto'] ?? -2.0;
        const vtotc = params['vtotc'] ?? 0;
        const betaNom = (params['beta'] ?? (isMesfet ? 2.5e-3 : 1e-4)) * area;
        const betatce = params['betatce'] ?? 0;
        const betaScaled = betatce !== 0 && dT !== 0 ? betaNom * Math.pow(1.01, betatce * dT) : betaNom;
        const cgsNom = Math.max(0, params['cgs'] ?? 0) * area;
        const cgdNom = Math.max(0, params['cgd'] ?? 0) * area;
        const pbNom = Math.max(0.1, params['pb'] ?? 1.0);
        const fc = Math.min(0.95, Math.max(0.05, params['fc'] ?? 0.5));
        let pb = pbNom;
        let cgs = cgsNom;
        let cgd = cgdNom;
        if (Math.abs(dT) > 1e-9) {
          const REFTEMP = 300.15;
          const tNomK = tnomC + 273.15;
          const vtNom = K_OVER_Q * tNomK;
          const fact1 = tNomK / REFTEMP;
          const fact2 = tempK / REFTEMP;
          const eg1 = 1.16 - (7.02e-4 * tNomK * tNomK) / (tNomK + 1108.0);
          const eg2 = 1.16 - (7.02e-4 * tempK * tempK) / (tempK + 1108.0);
          const refEgTerm = 1.1150877 / (2 * K_OVER_Q * REFTEMP);
          const pbfact1 = -2 * vtNom * (1.5 * Math.log(fact1) - eg1 / (2 * vtNom) + refEgTerm);
          const pbfact2 = -2 * vtTemp * (1.5 * Math.log(fact2) - eg2 / (2 * vtTemp) + refEgTerm);
          const pbo = (pbNom - pbfact1) / fact1;
          const tpb = fact2 * pbo + pbfact2;
          pb = Math.max(0.1, tpb);
          if (Math.abs(pbo) > 1e-12 && (cgsNom > 0 || cgdNom > 0)) {
            const gmaOld = (pbNom - pbo) / pbo;
            const gmaNew = (pb - pbo) / pbo;
            const denom = 1 + 0.5 * (4e-4 * (tNomK - REFTEMP) - gmaOld);
            const numer = 1 + 0.5 * (4e-4 * (tempK - REFTEMP) - gmaNew);
            if (denom > 1e-6 && numer > 1e-6) {
              const capScale = numer / denom;
              cgs = cgsNom * capScale;
              cgd = cgdNom * capScale;
            }
          }
        }
        const isatJfet = scaleIsat((params['is'] ?? 1e-14) * area, tnomC, 1.11, 3.0, 1.0);
        const vcritJfet = diodeVcrit(vtTemp, isatJfet);
        return {
          d: resolveIdx(e.nodes[0]),
          g: resolveIdx(e.nodes[1]),
          s: resolveIdx(e.nodes[2]),
          pol: isP ? -1 : 1,
          isMesfet,
          vto: vtoNom + vtotc * dT,
          beta: betaScaled,
          lambda: params['lambda'] ?? 0,
          alpha: params['alpha'] ?? 2.0,
          b: params['b'] ?? 0.3,
          isat: isatJfet,
          nvt: vtTemp,
          vcrit: vcritJfet,
          cgs,
          cgd,
          pb,
          fc,
          kf: Math.max(0, params['kf'] ?? 0),
          af: params['af'] ?? 1,
          hasCap: cgs > 0 || cgd > 0,
        };
      });

    const indValByName = new Map<string, number>();
    for (const l of this.inds) indValByName.set(l.name, l.value);
    const couplings: CompiledCoupling[] = [];
    for (const e of this.elements) {
      if (e.kind !== 'K') continue;
      const kVal = e.value;
      for (let a = 0; a < e.nodes.length; a++) {
        for (let b = a + 1; b < e.nodes.length; b++) {
          const l1Name = e.nodes[a]!;
          const l2Name = e.nodes[b]!;
          const l1 = indValByName.get(l1Name);
          const l2 = indValByName.get(l2Name);
          if (l1 === undefined || l2 === undefined) {
            throw new Error(`K element ${e.name} references unknown inductor (${l1Name} / ${l2Name})`);
          }
          couplings.push({ l1Name, l2Name, m: kVal * Math.sqrt(Math.abs(l1 * l2)) });
        }
      }
    }
    this.compiledCouplings = couplings;

    this.compiledTlines = this.elements
      .filter((e) => e.kind === 'T')
      .map((e) => ({
        name: e.name,
        n1p: resolveIdx(e.nodes[0]),
        n1m: resolveIdx(e.nodes[1]),
        n2p: resolveIdx(e.nodes[2]),
        n2m: resolveIdx(e.nodes[3]),
        z0: e.params['z0'] ?? 50,
        td: e.params['td'] ?? 1e-9,
        b1Name: `${e.name}#1`,
        b2Name: `${e.name}#2`,
        histT: [],
        histV1: [],
        histI1: [],
        histV2: [],
        histI2: [],
      }));

    let needsAcL = this.compiledCouplings.length > 0;
    if (!needsAcL && indValByName.size > 0) {
      for (const e of this.elements) {
        if ((e.kind === 'F' || e.kind === 'H' || e.kind === 'W') && e.ctrlSrc && indValByName.has(e.ctrlSrc)) {
          needsAcL = true;
          break;
        }
      }
      if (!needsAcL) {
        for (const cb of this.compiledBehaviorals) {
          for (const ref of cb.expr.vars) {
            if (ref.kind === 'i' && indValByName.has(ref.source.toUpperCase())) {
              needsAcL = true;
              break;
            }
          }
          if (needsAcL) break;
        }
      }
    }
    this.needsAcInductorBranches = needsAcL;

    if (this.compiledBehaviorals.length > 0) {
      const dcBidx = this.branchIdxMap('dc');
      const isValidNode = (rawNode: string): boolean => {
        const low = rawNode.toLowerCase();
        return low === '0' || low === 'gnd' || low === 'ground' || this.index.has(low);
      };
      for (const cb of this.compiledBehaviorals) {
        for (const ref of cb.expr.vars) {
          if (ref.kind === 'v') {
            if (!isValidNode(ref.pos)) {
              throw new Error(`behavioral source ${cb.e.name} references unknown node '${ref.pos}'`);
            }
            if (ref.neg !== null && !isValidNode(ref.neg)) {
              throw new Error(`behavioral source ${cb.e.name} references unknown node '${ref.neg}'`);
            }
          } else {
            const src = ref.source.toUpperCase();
            if (!dcBidx.has(src)) {
              throw new Error(`behavioral source ${cb.e.name} references '${ref.source}', which has no MNA branch current`);
            }
          }
        }
      }
    }

    if (this.compiledCouplings.length > 0 || this.compiledTlines.length > 0) {
      (this as unknown as { denseFastThreshold: number }).denseFastThreshold = 0;
      this.acFastDisabled = true;
    }
    if (this.needsAcInductorBranches) {
      this.acFastDisabled = true;
    }

    this.compiledLinear = [];
    for (const e of this.elements) {
      if (e.kind === 'D' || e.kind === 'Q' || e.kind === 'M' || e.kind === 'S' || e.kind === 'W' || e.kind === 'B' || e.kind === 'J' || e.kind === 'Z' || e.kind === 'K' || e.kind === 'T' || (e.kind === 'L' && this.compiledCouplings.length > 0) || e.behavioral !== undefined) continue;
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
    this.sparsePlanCache = undefined;
    this.wasmNrSemiPackedCache = undefined;
    if (!this.ownsSolvers) return;
    this.realCache?.solver.dispose();
    this.realCache = undefined;
    this.realSymbolicToken = 0;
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
  /** @internal */ branchList(mode: 'dc' | 'tran' | 'ac' | 'init'): NativeElement[] {
    let cached = this.branchesCache.get(mode);
    if (!cached) {
      cached = this.elements.filter((e) => {
        if (e.kind === 'V' || e.kind === 'E' || e.kind === 'H' || (e.kind === 'B' && e.behavioral?.kind === 'v')) return true;
        if (mode === 'init') return e.kind === 'C';
        if (e.kind === 'L') return mode !== 'ac' || this.needsAcInductorBranches;
        return false;
      });
      for (const tl of this.compiledTlines) {
        cached.push({ kind: 'T', name: tl.b1Name, nodes: [], value: tl.z0, params: {}, acMag: 0, acPhase: 0 });
        cached.push({ kind: 'T', name: tl.b2Name, nodes: [], value: tl.z0, params: {}, acMag: 0, acPhase: 0 });
      }
      this.branchesCache.set(mode, cached);
    }
    return cached;
  }

  /** @internal */ branchIdxMap(mode: 'dc' | 'tran' | 'ac' | 'init'): Map<string, number> {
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

  /** @internal */ nodeIndex(name: string): number | null {
    if (name === '') return null;
    const i = this.index.get(name);
    return i === undefined ? null : i;
  }

  /** @internal */ nodeVoltage(v: Float64Array, name: string): number {
    if (name === '') return 0;
    const i = this.index.get(name);
    return i === undefined ? 0 : v[i]!;
  }

  /** `.ic v(node)=x` 指定的节点电压（未指定/地为 0）。 */
  /** @internal */ icVoltage(name: string): number {
    if (name === '') return 0;
    return this.ic.nodeVoltages.get(name) ?? 0;
  }

  /** @internal */ paramsOf(e: NativeElement): Record<string, number> {
    const model = e.model ? this.models.get(e.model) : undefined;
    return { ...(model?.params ?? {}), ...e.params };
  }

  /** Time-domain value of a V/I source (DC value when no waveform is attached). */
  /** @internal */ sourceAt(e: NativeElement, t: number): number {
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
    if (s.kind === 'exp') {
      if (t <= s.td1) return s.v1;
      const rise = (s.v2 - s.v1) * (1 - Math.exp(-(t - s.td1) / s.tau1));
      if (t <= s.td2) return s.v1 + rise;
      return s.v1 + rise + (s.v1 - s.v2) * (1 - Math.exp(-(t - s.td2) / s.tau2));
    }
    if (s.kind === 'sffm') {
      return s.vo + s.va * Math.sin(2 * Math.PI * s.fc * t + s.mdi * Math.sin(2 * Math.PI * s.fs * t));
    }
    if (s.kind === 'fra_sweep') {
      const segs = s.segments;
      if (segs.length === 0 || t < segs[0]!.tStart || t >= segs[segs.length - 1]!.tEnd) return e.value;
      let lo = 0;
      let hi = segs.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const seg = segs[mid]!;
        if (t < seg.tStart) hi = mid - 1;
        else if (t >= seg.tEnd) lo = mid + 1;
        else return e.value + seg.amp * Math.sin(2 * Math.PI * seg.freq * (t - seg.tStart));
      }
      return e.value;
    }
    if (s.kind === 'startup_ramp') {
      if (s.rampTime <= 0 || t >= s.rampTime) return s.dcValue;
      if (t <= 0) return 0;
      return s.dcValue * (t / s.rampTime);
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

  /** @internal */ static limit(next: number, prev: number, step = 0.2): number {
    return prev + Math.max(-step, Math.min(step, next - prev));
  }

  // ---- dense zero-allocation assembly helpers (N <= denseFastThreshold) ----

  /** @internal */ buildDenseLinearBase(
    mode: 'dc' | 'tran' | 'init',
    size: number,
    dt: number,
    method: StepIntegrator,
    indRser = 0,
    dtPrev = 0,
  ): { baseA: Float64Array; bidx: Map<string, number> } {
    const baseA = new Float64Array(size * size);
    const bidx = this.branchIdxMap(mode);
    const tranA0 = mode === 'tran' ? stepIntegratorCoeffs(method, dt, dtPrev).a0 : 0;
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
            addG(i, j, tranA0 * value);
          }
          break;
        case 'L':
          if (mode === 'init') break;
          {
            const k = bidx.get(e.name);
            if (k === undefined) throw new Error(`inductor ${e.name} has no branch row`);
            addBranch(i, j, k);
            if (mode === 'tran') {
              baseA[k * size + k]! -= tranA0 * value;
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
  /** @internal */ buildDenseStaticTranBase(size: number): {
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

  /** @internal */ getOrBuildSparsePlan(size: number): ReturnType<NativeCircuit['buildSparseTranPattern']> {
    if (this.sparsePlanCache && this.sparsePlanCache.pattern.csc.indptr.length === size + 1) {
      this.sparsePlanCache.dCacheValid.fill(0);
      this.sparsePlanCache.bCacheValid.fill(0);
      this.sparsePlanCache.mCacheValid.fill(0);
      return this.sparsePlanCache;
    }
    const plan = this.buildSparseTranPattern(size);
    this.sparsePlanCache = plan;
    this.wasmNrSemiPackedCache = undefined;
    return plan;
  }

  /** @internal */ packWasmNrSemiParams(sp: ReturnType<NativeCircuit['buildSparseTranPattern']>): {
    dInt: Int32Array;
    dDbl: Float64Array;
    bInt: Int32Array;
    bDbl: Float64Array;
    mInt: Int32Array;
    mDbl: Float64Array;
  } {
    if (this.wasmNrSemiPackedCache !== undefined && this.sparsePlanCache === sp) {
      return this.wasmNrSemiPackedCache;
    }
    const nd = this.compiledDiodes.length;
    const nb = this.compiledBjts.length;
    const nm = this.mosSoa.count;
    const dInt = new Int32Array(nd * 6);
    const dDbl = new Float64Array(nd * 12);
    for (let i = 0; i < nd; i++) {
      const dev = this.compiledDiodes[i]!;
      const io = 6 * i;
      const doff = 12 * i;
      const so = 4 * i;
      dInt[io] = dev.a;
      dInt[io + 1] = dev.c;
      dInt[io + 2] = sp.diodeSlots[so]!;
      dInt[io + 3] = sp.diodeSlots[so + 1]!;
      dInt[io + 4] = sp.diodeSlots[so + 2]!;
      dInt[io + 5] = sp.diodeSlots[so + 3]!;
      dDbl[doff] = dev.isat;
      dDbl[doff + 1] = dev.nvt;
      dDbl[doff + 2] = dev.vcrit;
      dDbl[doff + 3] = Number.isFinite(dev.bv) ? dev.bv : 0;
      dDbl[doff + 4] = dev.ibv;
      dDbl[doff + 5] = dev.vcritBv;
      dDbl[doff + 6] = dev.hasCap ? 1 : 0;
      dDbl[doff + 7] = dev.cjo;
      dDbl[doff + 8] = dev.vj;
      dDbl[doff + 9] = dev.mj;
      dDbl[doff + 10] = dev.fc;
      dDbl[doff + 11] = dev.tt;
    }
    const bInt = new Int32Array(nb * 12);
    const bDbl = new Float64Array(nb * 28);
    for (let i = 0; i < nb; i++) {
      const dev = this.compiledBjts[i]!;
      const io = 12 * i;
      const doff = 28 * i;
      const so = 9 * i;
      bInt[io] = dev.c;
      bInt[io + 1] = dev.b;
      bInt[io + 2] = dev.e;
      for (let k = 0; k < 9; k++) bInt[io + 3 + k] = sp.bjtSlots[so + k]!;
      bDbl[doff] = dev.pol;
      bDbl[doff + 1] = dev.isat;
      bDbl[doff + 2] = dev.bf;
      bDbl[doff + 3] = dev.br;
      bDbl[doff + 4] = dev.vtf;
      bDbl[doff + 5] = dev.vtr;
      bDbl[doff + 6] = dev.vcrit;
      bDbl[doff + 7] = Number.isFinite(dev.vaf) ? dev.vaf : 0;
      bDbl[doff + 8] = Number.isFinite(dev.varEarly) ? dev.varEarly : 0;
      bDbl[doff + 9] = Number.isFinite(dev.ikf) ? dev.ikf : 0;
      bDbl[doff + 10] = Number.isFinite(dev.ikr) ? dev.ikr : 0;
      bDbl[doff + 11] = dev.ise;
      bDbl[doff + 12] = dev.vte;
      bDbl[doff + 13] = dev.isc;
      bDbl[doff + 14] = dev.vtc;
      bDbl[doff + 15] = dev.hasCap ? 1 : 0;
      bDbl[doff + 16] = dev.cje;
      bDbl[doff + 17] = dev.vje;
      bDbl[doff + 18] = dev.mje;
      bDbl[doff + 19] = dev.cjc;
      bDbl[doff + 20] = dev.vjc;
      bDbl[doff + 21] = dev.mjc;
      bDbl[doff + 22] = dev.fc;
      bDbl[doff + 23] = dev.tf;
      bDbl[doff + 24] = dev.tr;
      bDbl[doff + 25] = dev.itf;
      bDbl[doff + 26] = Number.isFinite(dev.vtfCap) ? dev.vtfCap : 0;
      bDbl[doff + 27] = dev.xtf;
    }
    const mInt = new Int32Array(nm * 20);
    const mDbl = new Float64Array(nm * 20);
    const ms = this.mosSoa;
    for (let i = 0; i < nm; i++) {
      const dev = this.compiledMos[i]!;
      const io = 20 * i;
      const doff = 20 * i;
      const so = 16 * i;
      mInt[io] = ms.d[i]!;
      mInt[io + 1] = ms.g[i]!;
      mInt[io + 2] = ms.s[i]!;
      mInt[io + 3] = ms.b[i]!;
      for (let k = 0; k < 16; k++) mInt[io + 4 + k] = sp.mosSlots[so + k]!;
      mDbl[doff] = ms.pol[i]!;
      mDbl[doff + 1] = ms.vto0[i]!;
      mDbl[doff + 2] = ms.beta[i]!;
      mDbl[doff + 3] = ms.lam[i]!;
      mDbl[doff + 4] = ms.gamma[i]!;
      mDbl[doff + 5] = ms.phi[i]!;
      mDbl[doff + 6] = ms.isat[i]!;
      mDbl[doff + 7] = ms.vt[i]!;
      mDbl[doff + 8] = ms.vcrit[i]!;
      mDbl[doff + 9] = dev.hasCap ? 1 : 0;
      mDbl[doff + 10] = dev.oxideCap;
      mDbl[doff + 11] = dev.cgsOvl;
      mDbl[doff + 12] = dev.cgdOvl;
      mDbl[doff + 13] = dev.cgbOvl;
      mDbl[doff + 14] = dev.czbd;
      mDbl[doff + 15] = dev.czbs;
      mDbl[doff + 16] = dev.pb;
      mDbl[doff + 17] = dev.mj;
      mDbl[doff + 18] = dev.fc;
      mDbl[doff + 19] = 0;
    }
    const packed = { dInt, dDbl, bInt, bDbl, mInt, mDbl };
    if (this.sparsePlanCache === sp) this.wasmNrSemiPackedCache = packed;
    return packed;
  }

  /** @internal */ ensureRealSymbolicForPattern(sp: ReturnType<NativeCircuit['buildSparseTranPattern']>): boolean {
    const { indptr, indices, data } = sp.pattern.csc;
    const size = indptr.length - 1;
    const prev = this.realCache;
    if (
      prev !== undefined &&
      this.realSymbolicToken > 0 &&
      prev.solver.realPatternToken === this.realSymbolicToken &&
      prev.indptr === indptr &&
      prev.indices === indices
    ) {
      return true;
    }
    const canReuseSolver = Boolean(prev && prev.solver.supportsRealSymbolicReuse);
    const solver = canReuseSolver ? prev!.solver : this.realFactory();
    if (!solver.supportsRealSymbolicReuse || !solver.analyzePattern) {
      if (!canReuseSolver && this.ownsSolvers) solver.dispose();
      return false;
    }
    if (!canReuseSolver && this.ownsSolvers && prev) {
      prev.solver.dispose();
      this.realCache = undefined;
    }
    // Seed symbolic analysis with a lightly regularized copy so floating cap nodes
    // or parallel ideal inductor loops never fail the initial symbolic+numeric analyze.
    const seedData = sp.pattern.baseData.slice();
    for (let i = 0; i < sp.diagSlots.length; i++) {
      const sl = sp.diagSlots[i]!;
      if (sl >= 0) seedData[sl]! += 1e-6;
    }
    for (let l = 0; l < sp.indSlots.length; l++) {
      const sl = sp.indSlots[l]!;
      if (sl >= 0) seedData[sl]! -= 1e-6;
    }
    try {
      solver.analyzePattern(size, indptr, indices, seedData);
      this.realSymbolicToken = solver.realPatternToken ?? 0;
      this.realCache = { indptr, indices, data, solver, factorEpoch: -1 };
      return this.realSymbolicToken > 0;
    } catch {
      if (this.ownsSolvers) solver.dispose();
      this.realCache = undefined;
      this.realSymbolicToken = 0;
      return false;
    }
  }

  /**
   * Build a pre-compiled CSC sparsity pattern (`RealFastPattern`) for sparse
   * transient simulation (N > 128). Reserves all static linear entries, dynamic
   * C/L slots, node diagonals (for gmin/cmin), and semiconductor conductance
   * slots so Newton iterations stamp directly into flat `Float64Array` buffers
   * with zero Maps, zero sorting, and O(1) KLU symbolic reuse.
   */
  /** @internal */ buildSparseTranPattern(size: number): {
    pattern: RealFastPattern;
    bidx: Map<string, number>;
    diagSlots: Int32Array;
    capSlots: Int32Array;
    capVals: Float64Array;
    indSlots: Int32Array;
    indVals: Float64Array;
    couplingSlots: Int32Array; // stride 2: [slot(k1,k2), slot(k2,k1)]
    couplingM: Float64Array;
    diodeSlots: Int32Array;
    bjtSlots: Int32Array;
    mosSlots: Int32Array;
    jfetSlots: Int32Array;
    switchSlots: Int32Array; // stride 8: [aa, bb, ab, ba, aca, acb, bca, bcb]
    behSlots: Array<{
      kind: 'i' | 'v';
      k: number;
      slotA: Map<number, number>;
      slotB: Map<number, number>;
      slotK: Map<number, number>;
    }>;
    // Device bypass caches (flat typed arrays, zero per-iter allocations)
    dCacheValid: Uint8Array;
    dCacheV: Float64Array;
    dCachePrevV: Float64Array;
    dCacheDt: Float64Array;
    dCacheG: Float64Array;
    dCacheIeq: Float64Array;
    bCacheValid: Uint8Array;
    bCacheV: Float64Array;
    bCachePrevV: Float64Array;
    bCacheDt: Float64Array;
    bCacheStamp: Float64Array; // stride 7: [gbe, gbc, gm, gmr, ieqBe, ieqBc, ieqCe]
    mCacheValid: Uint8Array;
    mCacheV: Float64Array; // stride 5
    mCachePrevV: Float64Array; // stride 5
    mCacheDt: Float64Array;
    mCacheStamp: Float64Array; // stride 14: [gm, gds, gmb, ieq, gbd, ieqBd, gbs, ieqBs, gGs, ieqGs, gGd, ieqGd, gGb, ieqGb]
    hasAnyMosCap: boolean;
  } {
    const n = this.nodes.length;
    const bidx = this.branchIdxMap('tran');

    const builder = new RealCscBuilder(size);
    for (let i = 0; i < n; i++) builder.reserve(i, i);

    const addG = (i: number, j: number, g: number) => {
      if (i >= 0) builder.add(i, i, g);
      if (j >= 0) builder.add(j, j, g);
      if (i >= 0 && j >= 0) {
        builder.add(i, j, -g);
        builder.add(j, i, -g);
      }
    };
    const addBranch = (i: number, j: number, k: number) => {
      if (i >= 0) {
        builder.add(i, k, 1);
        builder.add(k, i, 1);
      }
      if (j >= 0) {
        builder.add(j, k, -1);
        builder.add(k, j, -1);
      }
    };

    const capNodes: Array<{ i: number; j: number; val: number }> = [];
    const indNodes: Array<{ k: number; val: number }> = [];
    for (let idx = 0; idx < this.compiledLinear.length; idx++) {
      const item = this.compiledLinear[idx]!;
      const { kind, i, j, value, e } = item;
      switch (kind) {
        case 'R':
          addG(i, j, 1 / (value === 0 ? 1e-6 : value));
          break;
        case 'C':
          if (i >= 0) builder.reserve(i, i);
          if (j >= 0) builder.reserve(j, j);
          if (i >= 0 && j >= 0) {
            builder.reserve(i, j);
            builder.reserve(j, i);
          }
          capNodes.push({ i, j, val: value });
          break;
        case 'L': {
          const k = bidx.get(e.name);
          if (k === undefined) throw new Error(`inductor ${e.name} has no branch row`);
          addBranch(i, j, k);
          builder.reserve(k, k);
          indNodes.push({ k, val: value });
          break;
        }
        case 'V':
          addBranch(i, j, bidx.get(e.name)!);
          break;
        case 'E': {
          const k = bidx.get(e.name)!;
          addBranch(i, j, k);
          if (item.ci >= 0) builder.add(k, item.ci, -value);
          if (item.cmi >= 0) builder.add(k, item.cmi, value);
          break;
        }
        case 'G': {
          const { ci, cmi } = item;
          if (i >= 0) {
            if (ci >= 0) builder.add(i, ci, value);
            if (cmi >= 0) builder.add(i, cmi, -value);
          }
          if (j >= 0) {
            if (ci >= 0) builder.add(j, ci, -value);
            if (cmi >= 0) builder.add(j, cmi, value);
          }
          break;
        }
        case 'F': {
          const kv = bidx.get(e.ctrlSrc!);
          if (kv === undefined) throw new Error(`F source ${e.name} references ${e.ctrlSrc}, which has no branch row`);
          if (i >= 0) builder.add(i, kv, value);
          if (j >= 0) builder.add(j, kv, -value);
          break;
        }
        case 'H': {
          const k = bidx.get(e.name)!;
          const kv = bidx.get(e.ctrlSrc!);
          if (kv === undefined) throw new Error(`H source ${e.name} references ${e.ctrlSrc}, which has no branch row`);
          addBranch(i, j, k);
          builder.add(k, kv, -value);
          break;
        }
      }
    }

    // Coupled inductors: `compiledLinear` skips L when couplings exist, so stamp L + K here
    const couplingPairs: Array<{ k1: number; k2: number; m: number }> = [];
    if (this.compiledCouplings.length > 0) {
      for (const e of this.inds) {
        const k = bidx.get(e.name);
        if (k === undefined) throw new Error(`inductor ${e.name} has no branch row`);
        const i = this.index.get(e.nodes[0]!) ?? -1;
        const j = this.index.get(e.nodes[1]!) ?? -1;
        addBranch(i, j, k);
        builder.reserve(k, k);
        indNodes.push({ k, val: e.value });
      }
      for (const cp of this.compiledCouplings) {
        const k1 = bidx.get(cp.l1Name);
        const k2 = bidx.get(cp.l2Name);
        if (k1 === undefined || k2 === undefined) continue;
        builder.reserve(k1, k2);
        builder.reserve(k2, k1);
        couplingPairs.push({ k1, k2, m: cp.m });
      }
    }

    // Lossless transmission lines (static transient MNA stamps; history RHS filled per step)
    for (const tl of this.compiledTlines) {
      const k1 = bidx.get(tl.b1Name);
      const k2 = bidx.get(tl.b2Name);
      if (k1 === undefined || k2 === undefined) continue;
      if (tl.n1p >= 0) { builder.add(tl.n1p, k1, 1); builder.add(k1, tl.n1p, 1); }
      if (tl.n1m >= 0) { builder.add(tl.n1m, k1, -1); builder.add(k1, tl.n1m, -1); }
      builder.add(k1, k1, -tl.z0);
      if (tl.n2p >= 0) { builder.add(tl.n2p, k2, 1); builder.add(k2, tl.n2p, 1); }
      if (tl.n2m >= 0) { builder.add(tl.n2m, k2, -1); builder.add(k2, tl.n2m, -1); }
      builder.add(k2, k2, -tl.z0);
    }

    // Reserve nonlinear device structural slots
    for (let d = 0; d < this.compiledDiodes.length; d++) {
      const dev = this.compiledDiodes[d]!;
      builder.reserve(dev.a, dev.a);
      builder.reserve(dev.c, dev.c);
      builder.reserve(dev.a, dev.c);
      builder.reserve(dev.c, dev.a);
    }
    for (let q = 0; q < this.compiledBjts.length; q++) {
      const dev = this.compiledBjts[q]!;
      const { b, c, e } = dev;
      builder.reserve(b, b); builder.reserve(e, e); builder.reserve(c, c);
      builder.reserve(b, e); builder.reserve(e, b);
      builder.reserve(b, c); builder.reserve(c, b);
      builder.reserve(c, e); builder.reserve(e, c);
    }
    for (let m = 0; m < this.compiledMos.length; m++) {
      const dev = this.compiledMos[m]!;
      const { d, g, s, b } = dev;
      builder.reserve(d, d); builder.reserve(d, g); builder.reserve(d, b); builder.reserve(d, s);
      builder.reserve(s, s); builder.reserve(s, g); builder.reserve(s, b); builder.reserve(s, d);
      builder.reserve(b, b); builder.reserve(b, d); builder.reserve(b, s);
      if (dev.hasCap) {
        builder.reserve(g, g); builder.reserve(g, d); builder.reserve(g, s); builder.reserve(g, b);
        builder.reserve(b, g);
      }
    }
    for (const dev of this.compiledJfets) {
      const { d, g, s } = dev;
      builder.reserve(d, d); builder.reserve(d, g); builder.reserve(d, s);
      builder.reserve(s, s); builder.reserve(s, g); builder.reserve(s, d);
      builder.reserve(g, g); builder.reserve(g, s); builder.reserve(g, d);
    }
    for (const sw of this.compiledSwitches) {
      builder.reserve(sw.a, sw.a);
      builder.reserve(sw.b, sw.b);
      builder.reserve(sw.a, sw.b);
      builder.reserve(sw.b, sw.a);
      if (sw.kind === 'S') {
        builder.reserve(sw.a, sw.ca);
        builder.reserve(sw.a, sw.cb);
        builder.reserve(sw.b, sw.ca);
        builder.reserve(sw.b, sw.cb);
      } else if (sw.ctrlSrc) {
        const cb = bidx.get(sw.ctrlSrc) ?? -1;
        builder.reserve(sw.a, cb);
        builder.reserve(sw.b, cb);
      }
    }
    const behColSets: Array<{ kind: 'i' | 'v'; k: number; cols: Set<number> }> = [];
    for (const beh of this.compiledBehaviorals) {
      const cols = new Set<number>();
      for (const vr of beh.expr.vars) {
        if (vr.kind === 'v') {
          const ia = this.index.get(vr.pos) ?? -1;
          const ib = vr.neg ? (this.index.get(vr.neg) ?? -1) : -1;
          if (ia >= 0) cols.add(ia);
          if (ib >= 0) cols.add(ib);
        } else {
          const kb = bidx.get(vr.source) ?? -1;
          if (kb >= 0) cols.add(kb);
        }
      }
      if (beh.kind === 'i') {
        for (const col of cols) {
          builder.reserve(beh.a, col);
          builder.reserve(beh.b, col);
        }
        behColSets.push({ kind: 'i', k: -1, cols });
      } else {
        const k = bidx.get(beh.e.name)!;
        addBranch(beh.a, beh.b, k);
        for (const col of cols) builder.reserve(k, col);
        behColSets.push({ kind: 'v', k, cols });
      }
    }

    const pattern = new RealFastPattern(builder);
    const diagSlots = new Int32Array(n);
    for (let i = 0; i < n; i++) diagSlots[i] = pattern.slot(i, i);

    const capSlots = new Int32Array(capNodes.length * 4);
    const capVals = new Float64Array(capNodes.length);
    for (let c = 0; c < capNodes.length; c++) {
      const cn = capNodes[c]!;
      capSlots[4 * c] = pattern.slot(cn.i, cn.i);
      capSlots[4 * c + 1] = pattern.slot(cn.j, cn.j);
      capSlots[4 * c + 2] = pattern.slot(cn.i, cn.j);
      capSlots[4 * c + 3] = pattern.slot(cn.j, cn.i);
      capVals[c] = cn.val;
    }

    const indSlots = new Int32Array(indNodes.length);
    const indVals = new Float64Array(indNodes.length);
    for (let l = 0; l < indNodes.length; l++) {
      indSlots[l] = pattern.slot(indNodes[l]!.k, indNodes[l]!.k);
      indVals[l] = indNodes[l]!.val;
    }

    const couplingSlots = new Int32Array(couplingPairs.length * 2);
    const couplingM = new Float64Array(couplingPairs.length);
    for (let c = 0; c < couplingPairs.length; c++) {
      const cp = couplingPairs[c]!;
      couplingSlots[2 * c] = pattern.slot(cp.k1, cp.k2);
      couplingSlots[2 * c + 1] = pattern.slot(cp.k2, cp.k1);
      couplingM[c] = cp.m;
    }

    const diodeSlots = new Int32Array(this.compiledDiodes.length * 4);
    for (let d = 0; d < this.compiledDiodes.length; d++) {
      const dev = this.compiledDiodes[d]!;
      diodeSlots[4 * d] = pattern.slot(dev.a, dev.a);
      diodeSlots[4 * d + 1] = pattern.slot(dev.c, dev.c);
      diodeSlots[4 * d + 2] = pattern.slot(dev.a, dev.c);
      diodeSlots[4 * d + 3] = pattern.slot(dev.c, dev.a);
    }

    const bjtSlots = new Int32Array(this.compiledBjts.length * 9);
    for (let q = 0; q < this.compiledBjts.length; q++) {
      const { b, c, e } = this.compiledBjts[q]!;
      const o = 9 * q;
      bjtSlots[o] = pattern.slot(b, b);
      bjtSlots[o + 1] = pattern.slot(e, e);
      bjtSlots[o + 2] = pattern.slot(c, c);
      bjtSlots[o + 3] = pattern.slot(b, e);
      bjtSlots[o + 4] = pattern.slot(e, b);
      bjtSlots[o + 5] = pattern.slot(b, c);
      bjtSlots[o + 6] = pattern.slot(c, b);
      bjtSlots[o + 7] = pattern.slot(c, e);
      bjtSlots[o + 8] = pattern.slot(e, c);
    }

    const mosSlots = new Int32Array(this.compiledMos.length * 16);
    mosSlots.fill(-1);
    for (let m = 0; m < this.compiledMos.length; m++) {
      const dev = this.compiledMos[m]!;
      const { d, g, s, b } = dev;
      const o = 16 * m;
      mosSlots[o] = pattern.slot(d, d);
      mosSlots[o + 1] = pattern.slot(d, g);
      mosSlots[o + 2] = pattern.slot(d, b);
      mosSlots[o + 3] = pattern.slot(d, s);
      mosSlots[o + 4] = pattern.slot(s, s);
      mosSlots[o + 5] = pattern.slot(s, g);
      mosSlots[o + 6] = pattern.slot(s, b);
      mosSlots[o + 7] = pattern.slot(s, d);
      mosSlots[o + 8] = pattern.slot(b, b);
      mosSlots[o + 9] = pattern.slot(b, d);
      mosSlots[o + 10] = pattern.slot(b, s);
      if (dev.hasCap) {
        mosSlots[o + 11] = pattern.slot(g, g);
        mosSlots[o + 12] = pattern.slot(g, d);
        mosSlots[o + 13] = pattern.slot(g, s);
        mosSlots[o + 14] = pattern.slot(g, b);
        mosSlots[o + 15] = pattern.slot(b, g);
      }
    }

    const jfetSlots = new Int32Array(this.compiledJfets.length * 9);
    for (let ji = 0; ji < this.compiledJfets.length; ji++) {
      const { d, g, s } = this.compiledJfets[ji]!;
      const o = 9 * ji;
      jfetSlots[o] = pattern.slot(d, d);
      jfetSlots[o + 1] = pattern.slot(d, g);
      jfetSlots[o + 2] = pattern.slot(d, s);
      jfetSlots[o + 3] = pattern.slot(s, s);
      jfetSlots[o + 4] = pattern.slot(s, g);
      jfetSlots[o + 5] = pattern.slot(s, d);
      jfetSlots[o + 6] = pattern.slot(g, g);
      jfetSlots[o + 7] = pattern.slot(g, s);
      jfetSlots[o + 8] = pattern.slot(g, d);
    }

    const switchSlots = new Int32Array(this.compiledSwitches.length * 8);
    switchSlots.fill(-1);
    for (let si = 0; si < this.compiledSwitches.length; si++) {
      const sw = this.compiledSwitches[si]!;
      const o = 8 * si;
      switchSlots[o] = pattern.slot(sw.a, sw.a);
      switchSlots[o + 1] = pattern.slot(sw.b, sw.b);
      switchSlots[o + 2] = pattern.slot(sw.a, sw.b);
      switchSlots[o + 3] = pattern.slot(sw.b, sw.a);
      if (sw.kind === 'S') {
        switchSlots[o + 4] = pattern.slot(sw.a, sw.ca);
        switchSlots[o + 5] = pattern.slot(sw.a, sw.cb);
        switchSlots[o + 6] = pattern.slot(sw.b, sw.ca);
        switchSlots[o + 7] = pattern.slot(sw.b, sw.cb);
      } else if (sw.ctrlSrc) {
        const cb = bidx.get(sw.ctrlSrc) ?? -1;
        switchSlots[o + 4] = pattern.slot(sw.a, cb);
        switchSlots[o + 6] = pattern.slot(sw.b, cb);
      }
    }

    const behSlots = behColSets.map((entry, bi) => {
      const beh = this.compiledBehaviorals[bi]!;
      const slotA = new Map<number, number>();
      const slotB = new Map<number, number>();
      const slotK = new Map<number, number>();
      if (entry.kind === 'i') {
        for (const col of entry.cols) {
          if (beh.a >= 0) slotA.set(col, pattern.slot(beh.a, col));
          if (beh.b >= 0) slotB.set(col, pattern.slot(beh.b, col));
        }
      } else {
        for (const col of entry.cols) {
          slotK.set(col, pattern.slot(entry.k, col));
        }
      }
      return { kind: entry.kind, k: entry.k, slotA, slotB, slotK };
    });

    return {
      pattern,
      bidx,
      diagSlots,
      capSlots,
      capVals,
      indSlots,
      indVals,
      couplingSlots,
      couplingM,
      diodeSlots,
      bjtSlots,
      mosSlots,
      jfetSlots,
      switchSlots,
      behSlots,
      dCacheValid: new Uint8Array(this.compiledDiodes.length),
      dCacheV: new Float64Array(this.compiledDiodes.length),
      dCachePrevV: new Float64Array(this.compiledDiodes.length),
      dCacheDt: new Float64Array(this.compiledDiodes.length),
      dCacheG: new Float64Array(this.compiledDiodes.length),
      dCacheIeq: new Float64Array(this.compiledDiodes.length),
      bCacheValid: new Uint8Array(this.compiledBjts.length),
      bCacheV: new Float64Array(this.compiledBjts.length * 2),
      bCachePrevV: new Float64Array(this.compiledBjts.length * 2),
      bCacheDt: new Float64Array(this.compiledBjts.length),
      bCacheStamp: new Float64Array(this.compiledBjts.length * 7),
      mCacheValid: new Uint8Array(this.compiledMos.length),
      mCacheV: new Float64Array(this.compiledMos.length * 5),
      mCachePrevV: new Float64Array(this.compiledMos.length * 5),
      mCacheDt: new Float64Array(this.compiledMos.length),
      mCacheStamp: new Float64Array(this.compiledMos.length * 14),
      hasAnyMosCap: this.compiledMos.some((m) => m.hasCap),
    };
  }

  /** @internal */ hasAnyNonlinearCap(): boolean {
    return (
      this.compiledDiodes.some((d) => d.hasCap) ||
      this.compiledBjts.some((b) => b.hasCap) ||
      this.compiledMos.some((m) => m.hasCap) ||
      this.compiledJfets.some((j) => j.hasCap)
    );
  }

  /** @internal */ initNonlinearCapState(
    vd: Float64Array,
    vb: Float64Array,
    vm: Float64Array,
    curX: Float64Array,
  ): NonlinearCapState | undefined {
    if (!this.hasAnyNonlinearCap()) return undefined;
    const nd = this.compiledDiodes.length;
    const nb = this.compiledBjts.length;
    const nm = this.compiledMos.length;
    const nj = this.compiledJfets.length;
    const st: NonlinearCapState = {
      dQPrev: new Float64Array(nd),
      dQPrev2: new Float64Array(nd),
      dIPrev: new Float64Array(nd),
      bQbePrev: new Float64Array(nb),
      bQbePrev2: new Float64Array(nb),
      bIbePrev: new Float64Array(nb),
      bQbcPrev: new Float64Array(nb),
      bQbcPrev2: new Float64Array(nb),
      bIbcPrev: new Float64Array(nb),
      mQbdPrev: new Float64Array(nm),
      mQbdPrev2: new Float64Array(nm),
      mIbdPrev: new Float64Array(nm),
      mQbsPrev: new Float64Array(nm),
      mQbsPrev2: new Float64Array(nm),
      mIbsPrev: new Float64Array(nm),
      mQgdPrev: new Float64Array(nm),
      mQgdPrev2: new Float64Array(nm),
      mCgsPrev: new Float64Array(nm),
      mIgsPrev: new Float64Array(nm),
      mVgsPrev: new Float64Array(nm),
      mDqGsPrev: new Float64Array(nm),
      mCgdPrev: new Float64Array(nm),
      mIgdPrev: new Float64Array(nm),
      mVgdPrev: new Float64Array(nm),
      mDqGdPrev: new Float64Array(nm),
      mCgbPrev: new Float64Array(nm),
      mIgbPrev: new Float64Array(nm),
      mVgbPrev: new Float64Array(nm),
      mDqGbPrev: new Float64Array(nm),
      jQgsPrev: new Float64Array(nj),
      jQgsPrev2: new Float64Array(nj),
      jIgsPrev: new Float64Array(nj),
      jQgdPrev: new Float64Array(nj),
      jQgdPrev2: new Float64Array(nj),
      jIgdPrev: new Float64Array(nj),
    };
    for (let d = 0; d < nd; d++) {
      const dev = this.compiledDiodes[d]!;
      if (!dev.hasCap) continue;
      const vdi = vd[d]!;
      const q0 = diodeChargeAndCap(dev, vdi, dev.isat * (expLin(vdi / dev.nvt, 80) - 1), 0).q;
      st.dQPrev[d] = q0;
      st.dQPrev2[d] = q0;
    }
    for (let q = 0; q < nb; q++) {
      const dev = this.compiledBjts[q]!;
      if (!dev.hasCap) continue;
      const vbe = vb[2 * q]!;
      const vbc = vb[2 * q + 1]!;
      const qc = bjtChargeAndCap(
        dev, vbe, vbc, dev.isat * (expLin(vbe / dev.vtf, 50) - 1), dev.isat * (expLin(vbc / dev.vtr, 50) - 1), 0, 0,
      );
      st.bQbePrev[q] = qc.qbe;
      st.bQbePrev2[q] = qc.qbe;
      st.bQbcPrev[q] = qc.qbc;
      st.bQbcPrev2[q] = qc.qbc;
    }
    for (let m = 0; m < nm; m++) {
      const dev = this.compiledMos[m]!;
      if (!dev.hasCap) continue;
      const b = 5 * m;
      const vgs = vm[b]!;
      const vds = vm[b + 1]!;
      const vsb = vm[b + 2]!;
      const vbd = vm[b + 3]!;
      const vbs = vm[b + 4]!;
      const c = evalMosCaps(dev, vgs, vds, vsb, vbd, vbs);
      st.mQbdPrev[m] = c.qbd;
      st.mQbdPrev2[m] = c.qbd;
      st.mQbsPrev[m] = c.qbs;
      st.mQbsPrev2[m] = c.qbs;
      st.mQgdPrev[m] = c.qgd;
      st.mQgdPrev2[m] = c.qgd;
      st.mCgsPrev[m] = c.cgs;
      st.mCgdPrev[m] = c.cgd;
      st.mCgbPrev[m] = c.cgb;
      const vgsExt = dev.pol * vgs;
      const vgdExt = dev.pol * (vgs - vds);
      const vgbExt = dev.pol * (vgs - vbs);
      st.mVgsPrev[m] = vgsExt;
      st.mDqGsPrev[m] = 0;
      st.mVgdPrev[m] = vgdExt;
      st.mDqGdPrev[m] = 0;
      st.mVgbPrev[m] = vgbExt;
      st.mDqGbPrev[m] = 0;
    }
    if (curX) {
      for (let ji = 0; ji < nj; ji++) {
        const dev = this.compiledJfets[ji]!;
        if (!dev.hasCap) continue;
        const vdVal = dev.d >= 0 ? curX[dev.d]! : 0;
        const vgVal = dev.g >= 0 ? curX[dev.g]! : 0;
        const vsVal = dev.s >= 0 ? curX[dev.s]! : 0;
        const jc = evalJfetCaps(dev, vgVal - vsVal, vdVal - vsVal);
        st.jQgsPrev[ji] = jc.qgs;
        st.jQgsPrev2[ji] = jc.qgs;
        st.jQgdPrev[ji] = jc.qgd;
        st.jQgdPrev2[ji] = jc.qgd;
      }
    }
    return st;
  }

  /** @internal */ commitNonlinearCapState(
    st: NonlinearCapState,
    method: StepIntegrator,
    dt: number,
    vd: Float64Array,
    vb: Float64Array,
    vm: Float64Array,
    prevVm: Float64Array,
    curX: Float64Array,
    dtPrev = 0,
  ): void {
    const ic = stepIntegratorCoeffs(method, dt, dtPrev);
    const { a0, a1, a2, b1 } = ic;
    for (let d = 0; d < this.compiledDiodes.length; d++) {
      const dev = this.compiledDiodes[d]!;
      if (!dev.hasCap) continue;
      const vdi = vd[d]!;
      const qNow = diodeChargeAndCap(dev, vdi, dev.isat * (expLin(vdi / dev.nvt, 80) - 1), 0).q;
      const qPrev = st.dQPrev[d]!;
      const qPrev2 = st.dQPrev2[d]!;
      st.dIPrev[d] = a0 * qNow - (a1 * qPrev - a2 * qPrev2 + b1 * st.dIPrev[d]!);
      st.dQPrev2[d] = qPrev;
      st.dQPrev[d] = qNow;
    }
    for (let q = 0; q < this.compiledBjts.length; q++) {
      const dev = this.compiledBjts[q]!;
      if (!dev.hasCap) continue;
      const vbe = vb[2 * q]!;
      const vbc = vb[2 * q + 1]!;
      const qc = bjtChargeAndCap(
        dev, vbe, vbc, dev.isat * (expLin(vbe / dev.vtf, 50) - 1), dev.isat * (expLin(vbc / dev.vtr, 50) - 1), 0, 0,
      );
      const qbePrev = st.bQbePrev[q]!;
      const qbcPrev = st.bQbcPrev[q]!;
      st.bIbePrev[q] = a0 * qc.qbe - (a1 * qbePrev - a2 * st.bQbePrev2[q]! + b1 * st.bIbePrev[q]!);
      st.bIbcPrev[q] = a0 * qc.qbc - (a1 * qbcPrev - a2 * st.bQbcPrev2[q]! + b1 * st.bIbcPrev[q]!);
      st.bQbePrev2[q] = qbePrev;
      st.bQbcPrev2[q] = qbcPrev;
      st.bQbePrev[q] = qc.qbe;
      st.bQbcPrev[q] = qc.qbc;
    }
    for (let m = 0; m < this.compiledMos.length; m++) {
      const dev = this.compiledMos[m]!;
      if (!dev.hasCap) continue;
      const b = 5 * m;
      const vgs = vm[b]!;
      const vds = vm[b + 1]!;
      const vsb = vm[b + 2]!;
      const vbd = vm[b + 3]!;
      const vbs = vm[b + 4]!;
      const c = evalMosCaps(dev, vgs, vds, vsb, vbd, vbs);
      const vgsExt = dev.pol * vgs;
      const vgdExt = dev.pol * (vgs - vds);
      const vgbExt = dev.pol * (vgs - vbs);
      const pVgsExt = st.mVgsPrev[m]!;
      const pVgdExt = st.mVgdPrev[m]!;
      const pVgbExt = st.mVgbPrev[m]!;
      const cgsEff = 0.5 * (c.cgs + st.mCgsPrev[m]!);
      const cgdEff = 0.5 * (c.cgd + st.mCgdPrev[m]!);
      const cgbEff = 0.5 * (c.cgb + st.mCgbPrev[m]!);
      const dqGs = cgsEff * (vgsExt - pVgsExt);
      const dqGd = cgdEff * (vgdExt - pVgdExt);
      const dqGb = cgbEff * (vgbExt - pVgbExt);
      st.mIgsPrev[m] = a0 * dqGs - a2 * st.mDqGsPrev[m]! - b1 * st.mIgsPrev[m]!;
      const qGdPrev = st.mQgdPrev[m]!;
      st.mIgdPrev[m] = dev.isVdmos
        ? dev.pol * (a0 * c.qgd - a1 * qGdPrev + a2 * st.mQgdPrev2[m]!) - b1 * st.mIgdPrev[m]!
        : a0 * dqGd - a2 * st.mDqGdPrev[m]! - b1 * st.mIgdPrev[m]!;
      st.mIgbPrev[m] = a0 * dqGb - a2 * st.mDqGbPrev[m]! - b1 * st.mIgbPrev[m]!;
      st.mCgsPrev[m] = c.cgs;
      st.mCgdPrev[m] = c.cgd;
      st.mCgbPrev[m] = c.cgb;
      st.mDqGsPrev[m] = dqGs;
      st.mVgsPrev[m] = vgsExt;
      st.mDqGdPrev[m] = dqGd;
      st.mVgdPrev[m] = vgdExt;
      st.mDqGbPrev[m] = dqGb;
      st.mVgbPrev[m] = vgbExt;
      st.mQgdPrev2[m] = qGdPrev;
      st.mQgdPrev[m] = c.qgd;
      const qBdPrev = st.mQbdPrev[m]!;
      const qBsPrev = st.mQbsPrev[m]!;
      st.mIbdPrev[m] = a0 * c.qbd - (a1 * qBdPrev - a2 * st.mQbdPrev2[m]! + b1 * st.mIbdPrev[m]!);
      st.mIbsPrev[m] = a0 * c.qbs - (a1 * qBsPrev - a2 * st.mQbsPrev2[m]! + b1 * st.mIbsPrev[m]!);
      st.mQbdPrev2[m] = qBdPrev;
      st.mQbsPrev2[m] = qBsPrev;
      st.mQbdPrev[m] = c.qbd;
      st.mQbsPrev[m] = c.qbs;
    }
    if (curX) {
      for (let ji = 0; ji < this.compiledJfets.length; ji++) {
        const dev = this.compiledJfets[ji]!;
        if (!dev.hasCap) continue;
        const vdVal = dev.d >= 0 ? curX[dev.d]! : 0;
        const vgVal = dev.g >= 0 ? curX[dev.g]! : 0;
        const vsVal = dev.s >= 0 ? curX[dev.s]! : 0;
        const jc = evalJfetCaps(dev, vgVal - vsVal, vdVal - vsVal);
        const qGsPrev = st.jQgsPrev[ji]!;
        const qGdPrev = st.jQgdPrev[ji]!;
        st.jIgsPrev[ji] = a0 * jc.qgs - (a1 * qGsPrev - a2 * st.jQgsPrev2[ji]! + b1 * st.jIgsPrev[ji]!);
        st.jIgdPrev[ji] = a0 * jc.qgd - (a1 * qGdPrev - a2 * st.jQgdPrev2[ji]! + b1 * st.jIgdPrev[ji]!);
        st.jQgsPrev2[ji] = qGsPrev;
        st.jQgdPrev2[ji] = qGdPrev;
        st.jQgsPrev[ji] = jc.qgs;
        st.jQgdPrev[ji] = jc.qgd;
      }
    }
    void prevVm;
  }

  /**
   * Stamp all nonlinear semiconductor devices directly into a pre-compiled
   * `RealFastPattern` CSC buffer with SPICE3 device bypass caching.
   */
  /** @internal */ stampNonlinearSparse(
    plan: ReturnType<NativeCircuit['buildSparseTranPattern']>,
    z: Float64Array,
    n: number,
    vd: Float64Array,
    vb: Float64Array,
    vm: Float64Array,
    gmin: number,
    dt = 0,
    prevVd?: Float64Array,
    prevVb?: Float64Array,
    prevVm?: Float64Array,
    method: StepIntegrator = 'be',
    capState?: NonlinearCapState,
    curX?: Float64Array,
    vj?: Float64Array,
    dtPrev = 0,
    time = 0,
    behState?: BehavioralTranState,
  ): void {
    const data = plan.pattern.data;
    const ic = stepIntegratorCoeffs(method, dt, dtPrev);
    const { a0: alpha, a1, a2, b1 } = ic;
    const isMultiStep = method === 'trap' || method === 'gear';
    const capKey = dt > 0 ? (method === 'trap' ? -dt : method === 'gear' ? -2 * dt : dt) : 0;

    // 1. Diodes (with bypass)
    const diodes = this.compiledDiodes;
    const dSlots = plan.diodeSlots;
    for (let d = 0; d < diodes.length; d++) {
      const dev = diodes[d]!;
      const vdi = vd[d]!;
      const pv = prevVd !== undefined ? prevVd[d]! : 0;
      let gd: number;
      let ieq: number;
      const dv = vdi - plan.dCacheV[d]!;
      const cIdd = plan.dCacheG[d]! * plan.dCacheV[d]! + plan.dCacheIeq[d]!;
      if (
        plan.dCacheValid[d] === 1 &&
        !(dev.hasCap && isMultiStep && capState !== undefined) &&
        Math.abs(dv) <= Math.min(1e-5 * Math.max(Math.abs(vdi), Math.abs(plan.dCacheV[d]!)) + 1e-7, 1e-4 * dev.nvt) &&
        Math.abs(plan.dCacheG[d]! * dv) <= 1e-5 * Math.abs(cIdd) + 1e-12 &&
        (!dev.hasCap || (capKey === plan.dCacheDt[d]! && pv === plan.dCachePrevV[d]!))
      ) {
        gd = plan.dCacheG[d]!;
        ieq = plan.dCacheIeq[d]!;
      } else {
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
        gd = gdFwd + 1e-12;
        if (dev.bv > 0) {
          const bvArg = -(vdi + dev.bv) / nvt;
          let ebv: number;
          let debv: number;
          if (bvArg > 60) {
            const e60 = Math.exp(60);
            ebv = e60 * (1 + bvArg - 60);
            debv = e60;
          } else if (bvArg < -60) {
            ebv = Math.exp(-60);
            debv = 0;
          } else {
            ebv = Math.exp(bvArg);
            debv = ebv;
          }
          idd -= dev.ibv * ebv;
          gd += (dev.ibv / nvt) * debv;
        }
        if (dt > 0 && dev.hasCap && (capState !== undefined || prevVd !== undefined)) {
          const nowQC = diodeChargeAndCap(dev, vdi, idFwd, gdFwd);
          let qPrev: number;
          let qPrev2 = 0;
          let iPrev: number;
          if (capState !== undefined) {
            qPrev = capState.dQPrev[d]!;
            qPrev2 = capState.dQPrev2[d]!;
            iPrev = b1 * capState.dIPrev[d]!;
          } else {
            const pArg = pv / nvt;
            const pEx = pArg > 80 ? Math.exp(80) * (1 + pArg - 80) : pArg < -80 ? Math.exp(-80) : Math.exp(pArg);
            qPrev = diodeChargeAndCap(dev, pv, dev.isat * (pEx - 1), 0).q;
            iPrev = 0;
          }
          idd += alpha * nowQC.q - (a1 * qPrev - a2 * qPrev2 + iPrev);
          gd += alpha * nowQC.cap;
        }
        ieq = idd - gd * vdi;
        plan.dCacheValid[d] = 1;
        plan.dCacheV[d] = vdi;
        plan.dCachePrevV[d] = pv;
        plan.dCacheDt[d] = capKey;
        plan.dCacheG[d] = gd;
        plan.dCacheIeq[d] = ieq;
      }
      const o = 4 * d;
      if (dSlots[o]! >= 0) data[dSlots[o]!]! += gd;
      if (dSlots[o + 1]! >= 0) data[dSlots[o + 1]!]! += gd;
      if (dSlots[o + 2]! >= 0) data[dSlots[o + 2]!]! -= gd;
      if (dSlots[o + 3]! >= 0) data[dSlots[o + 3]!]! -= gd;
      if (dev.a >= 0) z[dev.a]! -= ieq;
      if (dev.c >= 0) z[dev.c]! += ieq;
    }

    // 2. BJTs (with bypass + Gummel-Poon dynamic caps)
    const bjts = this.compiledBjts;
    const bSlots = plan.bjtSlots;
    for (let q = 0; q < bjts.length; q++) {
      const dev = bjts[q]!;
      const vbe = vb[2 * q]!;
      const vbc = vb[2 * q + 1]!;
      const pVbe = prevVb !== undefined ? prevVb[2 * q]! : 0;
      const pVbc = prevVb !== undefined ? prevVb[2 * q + 1]! : 0;
      const bo = 7 * q;
      let gbe: number;
      let gbc: number;
      let gm: number;
      let gmr: number;
      let ieqBe: number;
      let ieqBc: number;
      let ieqCe: number;
      let gCapBeBc = 0;
      const hasXtfVtfCrossCap = dt > 0 && dev.hasCap && dev.tf > 0 && dev.xtf > 0 && dev.vtfCap > 0;
      const dvbe = vbe - plan.bCacheV[2 * q]!;
      const dvbc = vbc - plan.bCacheV[2 * q + 1]!;
      const cGbe = plan.bCacheStamp[bo]!;
      const cGbc = plan.bCacheStamp[bo + 1]!;
      const cGm = plan.bCacheStamp[bo + 2]!;
      const cGmr = plan.bCacheStamp[bo + 3]!;
      const cIbe = cGbe * plan.bCacheV[2 * q]! + dev.pol * plan.bCacheStamp[bo + 4]!;
      const cIbc = cGbc * plan.bCacheV[2 * q + 1]! + dev.pol * plan.bCacheStamp[bo + 5]!;
      const cIce = cGm * plan.bCacheV[2 * q]! - cGmr * plan.bCacheV[2 * q + 1]! + dev.pol * plan.bCacheStamp[bo + 6]!;
      if (
        plan.bCacheValid[q] === 1 &&
        !hasXtfVtfCrossCap &&
        !(dev.hasCap && isMultiStep && capState !== undefined) &&
        Math.abs(dvbe) <= Math.min(1e-5 * Math.max(Math.abs(vbe), Math.abs(plan.bCacheV[2 * q]!)) + 1e-7, 1e-4 * dev.vtf) &&
        Math.abs(dvbc) <= Math.min(1e-5 * Math.max(Math.abs(vbc), Math.abs(plan.bCacheV[2 * q + 1]!)) + 1e-7, 1e-4 * dev.vtr) &&
        Math.abs(cGbe * dvbe) <= 1e-5 * Math.abs(cIbe) + 1e-12 &&
        Math.abs(cGbc * dvbc) <= 1e-5 * Math.abs(cIbc) + 1e-12 &&
        Math.abs(cGm * dvbe - cGmr * dvbc) <= 1e-5 * Math.abs(cIce) + 1e-12 &&
        (!dev.hasCap || (capKey === plan.bCacheDt[q]! && pVbe === plan.bCachePrevV[2 * q]! && pVbc === plan.bCachePrevV[2 * q + 1]!))
      ) {
        gbe = plan.bCacheStamp[bo]!;
        gbc = plan.bCacheStamp[bo + 1]!;
        gm = plan.bCacheStamp[bo + 2]!;
        gmr = plan.bCacheStamp[bo + 3]!;
        ieqBe = plan.bCacheStamp[bo + 4]!;
        ieqBc = plan.bCacheStamp[bo + 5]!;
        ieqCe = plan.bCacheStamp[bo + 6]!;
      } else {
        const gp = evalBjtGummelPoon(dev, vbe, vbc);
        gbe = gp.gbe;
        gbc = gp.gbc;
        gm = gp.gm;
        gmr = gp.gmr;
        const pol = dev.pol;
        ieqBe = pol * (gp.ibe - gbe * vbe);
        ieqBc = pol * (gp.ibc - gbc * vbc);
        ieqCe = pol * (gp.iCe - gm * vbe + gmr * vbc);
        if (dt > 0 && dev.hasCap && (capState !== undefined || prevVb !== undefined)) {
          const nowQC = bjtChargeAndCap(
            dev, vbe, vbc, gp.ifwd, gp.irev, gp.gmfRaw, gp.gmrRaw,
          );
          let qbePrev: number;
          let qbcPrev: number;
          let qbePrev2 = 0;
          let qbcPrev2 = 0;
          let ibePrev: number;
          let ibcPrev: number;
          if (capState !== undefined) {
            qbePrev = capState.bQbePrev[q]!;
            qbcPrev = capState.bQbcPrev[q]!;
            qbePrev2 = capState.bQbePrev2[q]!;
            qbcPrev2 = capState.bQbcPrev2[q]!;
            ibePrev = b1 * capState.bIbePrev[q]!;
            ibcPrev = b1 * capState.bIbcPrev[q]!;
          } else {
            const prevQC = bjtChargeAndCap(
              dev, pVbe, pVbc, dev.isat * (expLin(pVbe / dev.vtf, 50) - 1), dev.isat * (expLin(pVbc / dev.vtr, 50) - 1), 0, 0,
            );
            qbePrev = prevQC.qbe;
            qbcPrev = prevQC.qbc;
            ibePrev = 0;
            ibcPrev = 0;
          }
          const gCapBe = alpha * nowQC.cbe;
          gCapBeBc = alpha * nowQC.cbeBc;
          const iCapBe = alpha * nowQC.qbe - (a1 * qbePrev - a2 * qbePrev2 + ibePrev);
          const gCapBc = alpha * nowQC.cbc;
          const iCapBc = alpha * nowQC.qbc - (a1 * qbcPrev - a2 * qbcPrev2 + ibcPrev);
          gbe += gCapBe;
          gbc += gCapBc;
          ieqBe += pol * (iCapBe - gCapBe * vbe - gCapBeBc * vbc);
          ieqBc += pol * (iCapBc - gCapBc * vbc);
        }
        plan.bCacheValid[q] = hasXtfVtfCrossCap ? 0 : 1;
        plan.bCacheV[2 * q] = vbe;
        plan.bCacheV[2 * q + 1] = vbc;
        plan.bCachePrevV[2 * q] = pVbe;
        plan.bCachePrevV[2 * q + 1] = pVbc;
        plan.bCacheDt[q] = capKey;
        plan.bCacheStamp[bo] = gbe;
        plan.bCacheStamp[bo + 1] = gbc;
        plan.bCacheStamp[bo + 2] = gm;
        plan.bCacheStamp[bo + 3] = gmr;
        plan.bCacheStamp[bo + 4] = ieqBe;
        plan.bCacheStamp[bo + 5] = ieqBc;
        plan.bCacheStamp[bo + 6] = ieqCe;
      }
      const o = 9 * q;
      const gmNet = gm - gmr;
      if (bSlots[o]! >= 0) data[bSlots[o]!]! += gbe + gbc + gCapBeBc;
      if (bSlots[o + 1]! >= 0) data[bSlots[o + 1]!]! += gbe + gm;
      if (bSlots[o + 2]! >= 0) data[bSlots[o + 2]!]! += gbc + gmr;
      if (bSlots[o + 3]! >= 0) data[bSlots[o + 3]!]! -= gbe;
      if (bSlots[o + 4]! >= 0) data[bSlots[o + 4]!]! -= gbe + gmNet + gCapBeBc;
      if (bSlots[o + 5]! >= 0) data[bSlots[o + 5]!]! -= gbc + gCapBeBc;
      if (bSlots[o + 6]! >= 0) data[bSlots[o + 6]!]! += gmNet - gbc;
      if (bSlots[o + 7]! >= 0) data[bSlots[o + 7]!]! -= gm;
      if (bSlots[o + 8]! >= 0) data[bSlots[o + 8]!]! += gCapBeBc - gmr;
      if (dev.b >= 0) z[dev.b]! -= ieqBe + ieqBc;
      if (dev.e >= 0) z[dev.e]! += ieqBe + ieqCe;
      if (dev.c >= 0) z[dev.c]! += ieqBc - ieqCe;
    }

    // 3. MOSFETs (with bypass + intrinsic body diodes + Meyer/junction dynamic caps)
    const mos = this.compiledMos;
    const mSlots = plan.mosSlots;
    if (!plan.hasAnyMosCap && this.mosSoa.allSimpleLevel1) {
      const ms = this.mosSoa;
      const nm = ms.count;
      const mD = ms.d;
      const mS = ms.s;
      const mB = ms.b;
      const mPol = ms.pol;
      const mVto0 = ms.vto0;
      const mBeta = ms.beta;
      const mLam = ms.lam;
      const mGamma = ms.gamma;
      const mPhi = ms.phi;
      const mSqrtPhi = ms.sqrtPhi;
      const mIsat = ms.isat;
      const mVt = ms.vt;
      const mHasBd = ms.hasBdDiode;
      const mHasBs = ms.hasBsDiode;
      const hasAnyGamma = ms.hasAnyGamma;
      const mCacheValid = plan.mCacheValid;
      const mCacheV = plan.mCacheV;
      const mCacheStamp = plan.mCacheStamp;
      const EXP_P80 = Math.exp(80);
      const EXP_M80 = Math.exp(-80);
      for (let m = 0, baseM = 0, mo = 0, o = 0; m < nm; m++, baseM += 5, mo += 14, o += 16) {
        const vgsIn = vm[baseM]!;
        const vdsIn = vm[baseM + 1]!;
        const vsbIn = hasAnyGamma ? vm[baseM + 2]! : 0;
        const hasBd = mHasBd[m] === 1;
        const hasBs = mHasBs[m] === 1;
        const vbd = hasBd ? vm[baseM + 3]! : 0;
        const vbs = hasBs ? vm[baseM + 4]! : 0;
        let gm: number;
        let gds: number;
        let gmb: number;
        let ieq: number;
        let gbd: number;
        let ieqBd: number;
        let gbs: number;
        let ieqBs: number;
        let canBypass = false;
        if (mCacheValid[m] === 1) {
          const dvgs = vgsIn - mCacheV[baseM]!;
          const dvds = vdsIn - mCacheV[baseM + 1]!;
          const dvsb = hasAnyGamma ? vsbIn - mCacheV[baseM + 2]! : 0;
          const dvbd = hasBd ? vbd - mCacheV[baseM + 3]! : 0;
          const dvbs = hasBs ? vbs - mCacheV[baseM + 4]! : 0;
          if (
            Math.abs(dvgs) <= 1e-5 * Math.max(Math.abs(vgsIn), Math.abs(mCacheV[baseM]!)) + 1e-7 &&
            Math.abs(dvds) <= 1e-5 * Math.max(Math.abs(vdsIn), Math.abs(mCacheV[baseM + 1]!)) + 1e-7 &&
            (!hasAnyGamma || Math.abs(dvsb) <= 1e-5 * Math.max(Math.abs(vsbIn), Math.abs(mCacheV[baseM + 2]!)) + 1e-7) &&
            (!hasBd || Math.abs(dvbd) <= 1e-5 * Math.max(Math.abs(vbd), Math.abs(mCacheV[baseM + 3]!)) + 1e-7) &&
            (!hasBs || Math.abs(dvbs) <= 1e-5 * Math.max(Math.abs(vbs), Math.abs(mCacheV[baseM + 4]!)) + 1e-7) &&
            (vdsIn < 0) === (mCacheV[baseM + 1]! < 0)
          ) {
            const cVov = mCacheStamp[mo + 8]!;
            const gam = hasAnyGamma ? mGamma[m]! : 0;
            let safeBody = true;
            let dvthBound = 0;
            if (gam > 0) {
              const cRev = mCacheV[baseM + 1]! < 0;
              const cVsbEff = cRev ? mCacheV[baseM + 2]! + mCacheV[baseM + 1]! : mCacheV[baseM + 2]!;
              const nVsbEff = cRev ? vsbIn + vdsIn : vsbIn;
              const cArg = mPhi[m]! + cVsbEff;
              const nArg = mPhi[m]! + nVsbEff;
              const minArg = Math.min(cArg, nArg);
              const maxArg = Math.max(cArg, nArg);
              if (maxArg <= 0.01) {
                safeBody = true;
              } else if (minArg > 0.01) {
                safeBody = true;
                dvthBound = (gam / (2 * Math.sqrt(minArg))) * Math.abs(nVsbEff - cVsbEff);
              } else {
                safeBody = false;
              }
            }
            const vStep = Math.abs(dvgs) + Math.abs(dvds) + dvthBound;
            const safeVov = safeBody && Math.abs(cVov) > 1e-3 && vStep < 0.25 * Math.abs(cVov);
            const cVdsAbs = Math.abs(mCacheV[baseM + 1]!);
            const safeSat = cVov <= 0 || (Math.abs(cVdsAbs - cVov) > 1e-3 && vStep < 0.25 * Math.abs(cVdsAbs - cVov));
            if (safeVov && safeSat) {
              const dIdEst = Math.abs(mCacheStamp[mo]! * dvgs + mCacheStamp[mo + 1]! * dvds - mCacheStamp[mo + 2]! * dvsb);
              const idTol = 1e-5 * Math.abs(mCacheStamp[mo + 9]!) + 1e-12;
              const safeBd = !hasBd || Math.abs(mCacheStamp[mo + 4]! * dvbd) <= 1e-12;
              const safeBs = !hasBs || Math.abs(mCacheStamp[mo + 6]! * dvbs) <= 1e-12;
              if (dIdEst <= idTol && safeBd && safeBs) {
                canBypass = true;
              }
            }
          }
        }
        if (canBypass) {
          gm = mCacheStamp[mo]!;
          gds = mCacheStamp[mo + 1]!;
          gmb = mCacheStamp[mo + 2]!;
          ieq = mCacheStamp[mo + 3]!;
          gbd = mCacheStamp[mo + 4]!;
          ieqBd = mCacheStamp[mo + 5]!;
          gbs = mCacheStamp[mo + 6]!;
          ieqBs = mCacheStamp[mo + 7]!;
        } else {
          const rev = vdsIn < 0;
          const vds = rev ? -vdsIn : vdsIn;
          const vgs = rev ? vgsIn - vdsIn : vgsIn;
          const vsb = rev ? vsbIn + vdsIn : vsbIn;
          let vth = mVto0[m]!;
          let dvthDvsb = 0;
          if (hasAnyGamma) {
            const gam = mGamma[m]!;
            if (gam > 0) {
              const rawArg = mPhi[m]! + vsb;
              const clamped = rawArg <= 0.01;
              const sArg = Math.sqrt(clamped ? 0.01 : rawArg);
              if (vsb !== 0) vth += gam * (sArg - mSqrtPhi[m]!);
              dvthDvsb = clamped ? 0 : gam / (2 * sArg);
            }
          }
          const vov = vgs - vth;
          let idd = 0;
          gm = 0;
          gds = 0;
          if (vov > 0) {
            const beta = mBeta[m]!;
            const lam = mLam[m]!;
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
          gmb = gm * dvthDvsb;
          if (rev) {
            const gmOrig = gm;
            idd = -idd;
            gm = -gmOrig;
            gds = gds + gmOrig + gmb;
            gmb = -gmb;
          }
          const pol = mPol[m]!;
          ieq = pol * (idd - gm * vgsIn - gds * vdsIn + gmb * vsbIn);
          gbd = 0;
          ieqBd = 0;
          gbs = 0;
          ieqBs = 0;
          if (hasBd) {
            const isat = mIsat[m]!;
            const vtM = mVt[m]!;
            const argBd = vbd / vtM;
            let exBd: number;
            if (argBd > 80) {
              exBd = EXP_P80 * (1 + argBd - 80);
              gbd = (isat / vtM) * EXP_P80 + 1e-12;
            } else if (argBd < -80) {
              exBd = EXP_M80;
              gbd = 1e-12;
            } else {
              exBd = Math.exp(argBd);
              gbd = (isat / vtM) * exBd + 1e-12;
            }
            const ibd = isat * (exBd - 1) + 1e-12 * vbd;
            ieqBd = pol * (ibd - gbd * vbd);
          }
          if (hasBs) {
            const isat = mIsat[m]!;
            const vtM = mVt[m]!;
            const argBs = vbs / vtM;
            let exBs: number;
            if (argBs > 80) {
              exBs = EXP_P80 * (1 + argBs - 80);
              gbs = (isat / vtM) * EXP_P80 + 1e-12;
            } else if (argBs < -80) {
              exBs = EXP_M80;
              gbs = 1e-12;
            } else {
              exBs = Math.exp(argBs);
              gbs = (isat / vtM) * exBs + 1e-12;
            }
            const ibs = isat * (exBs - 1) + 1e-12 * vbs;
            ieqBs = pol * (ibs - gbs * vbs);
          }
          mCacheValid[m] = 1;
          mCacheV[baseM] = vgsIn;
          mCacheV[baseM + 1] = vdsIn;
          mCacheV[baseM + 2] = vsbIn;
          mCacheV[baseM + 3] = vbd;
          mCacheV[baseM + 4] = vbs;
          mCacheStamp[mo] = gm;
          mCacheStamp[mo + 1] = gds;
          mCacheStamp[mo + 2] = gmb;
          mCacheStamp[mo + 3] = ieq;
          mCacheStamp[mo + 4] = gbd;
          mCacheStamp[mo + 5] = ieqBd;
          mCacheStamp[mo + 6] = gbs;
          mCacheStamp[mo + 7] = ieqBs;
          mCacheStamp[mo + 8] = vov;
          mCacheStamp[mo + 9] = idd;
        }
        const gSum = gm + gds + gmb;
        if (mSlots[o]! >= 0) data[mSlots[o]!]! += gds + gbd;
        if (mSlots[o + 1]! >= 0) data[mSlots[o + 1]!]! += gm;
        if (mSlots[o + 3]! >= 0) data[mSlots[o + 3]!]! -= gSum;
        if (mSlots[o + 4]! >= 0) data[mSlots[o + 4]!]! += gSum + gbs;
        if (mSlots[o + 5]! >= 0) data[mSlots[o + 5]!]! -= gm;
        if (mSlots[o + 7]! >= 0) data[mSlots[o + 7]!]! -= gds;
        if (gmb !== 0 || gbd !== 0 || gbs !== 0) {
          if (mSlots[o + 2]! >= 0) data[mSlots[o + 2]!]! += gmb - gbd;
          if (mSlots[o + 6]! >= 0) data[mSlots[o + 6]!]! -= gmb + gbs;
          if (mSlots[o + 8]! >= 0) data[mSlots[o + 8]!]! += gbd + gbs;
          if (mSlots[o + 9]! >= 0) data[mSlots[o + 9]!]! -= gbd;
          if (mSlots[o + 10]! >= 0) data[mSlots[o + 10]!]! -= gbs;
        }
        const dIdx = mD[m]!;
        const sIdx = mS[m]!;
        const bIdx = mB[m]!;
        if (dIdx >= 0) z[dIdx]! += ieqBd - ieq;
        if (sIdx >= 0) z[sIdx]! += ieq + ieqBs;
        if (bIdx >= 0 && (ieqBd !== 0 || ieqBs !== 0)) z[bIdx]! -= ieqBd + ieqBs;
      }
    } else if (!plan.hasAnyMosCap) {
      for (let m = 0; m < mos.length; m++) {
        const dev = mos[m]!;
        const baseM = 5 * m;
        const vgs = vm[baseM]!;
        const vds = vm[baseM + 1]!;
        const vsb = vm[baseM + 2]!;
        const vbd = vm[baseM + 3]!;
        const vbs = vm[baseM + 4]!;
        const mo = 14 * m;
        let gm: number;
        let gds: number;
        let gmb: number;
        let ieq: number;
        let gbd: number;
        let ieqBd: number;
        let gbs: number;
        let ieqBs: number;
        const dvgs = vgs - plan.mCacheV[baseM]!;
        const dvds = vds - plan.mCacheV[baseM + 1]!;
        const dvsb = vsb - plan.mCacheV[baseM + 2]!;
        const dvbd = vbd - plan.mCacheV[baseM + 3]!;
        const dvbs = vbs - plan.mCacheV[baseM + 4]!;
        let safeBody = true;
        if (dev.gamma > 0 && plan.mCacheValid[m] === 1 && (vds < 0) === (plan.mCacheV[baseM + 1]! < 0)) {
          const cRev = plan.mCacheV[baseM + 1]! < 0;
          const cArg = dev.phi + (cRev ? plan.mCacheV[baseM + 2]! + plan.mCacheV[baseM + 1]! : plan.mCacheV[baseM + 2]!);
          const nArg = dev.phi + (cRev ? vsb + vds : vsb);
          safeBody = (cArg <= 0.01 && nArg <= 0.01) || (cArg > 0.01 && nArg > 0.01);
        }
        if (
          plan.mCacheValid[m] === 1 &&
          safeBody &&
          (vds < 0) === (plan.mCacheV[baseM + 1]! < 0) &&
          Math.abs(dvgs) <= 1e-7 &&
          Math.abs(dvds) <= 1e-7 &&
          Math.abs(dvsb) <= 1e-7 &&
          Math.abs(dvbd) <= 1e-7 &&
          Math.abs(dvbs) <= 1e-7 &&
          Math.abs(plan.mCacheStamp[mo]! * dvgs + plan.mCacheStamp[mo + 1]! * dvds - plan.mCacheStamp[mo + 2]! * dvsb) <= 1e-12 &&
          Math.abs(plan.mCacheStamp[mo + 4]! * dvbd) <= 1e-12 &&
          Math.abs(plan.mCacheStamp[mo + 6]! * dvbs) <= 1e-12
        ) {
          gm = plan.mCacheStamp[mo]!;
          gds = plan.mCacheStamp[mo + 1]!;
          gmb = plan.mCacheStamp[mo + 2]!;
          ieq = plan.mCacheStamp[mo + 3]!;
          gbd = plan.mCacheStamp[mo + 4]!;
          ieqBd = plan.mCacheStamp[mo + 5]!;
          gbs = plan.mCacheStamp[mo + 6]!;
          ieqBs = plan.mCacheStamp[mo + 7]!;
        } else {
          const res = evalMosLevel1(dev, vgs, vds, vsb);
          gm = res.gm;
          gds = res.gds;
          gmb = res.gmb;
          ieq = dev.pol * (res.idd - gm * vgs - gds * vds + gmb * vsb);
          gbd = 0;
          ieqBd = 0;
          gbs = 0;
          ieqBs = 0;
          if (dev.isat > 0) {
            const vtM = dev.vt;
            if (dev.b !== dev.d) {
              const argBd = vbd / vtM;
              let exBd: number;
              if (argBd > 80) {
                const e80 = Math.exp(80);
                exBd = e80 * (1 + argBd - 80);
                gbd = (dev.isat / vtM) * e80 + 1e-12;
              } else if (argBd < -80) {
                exBd = Math.exp(-80);
                gbd = 1e-12;
              } else {
                exBd = Math.exp(argBd);
                gbd = (dev.isat / vtM) * exBd + 1e-12;
              }
              const ibd = dev.isat * (exBd - 1) + 1e-12 * vbd;
              ieqBd = dev.pol * (ibd - gbd * vbd);
            }
            if (dev.b !== dev.s) {
              const argBs = vbs / vtM;
              let exBs: number;
              if (argBs > 80) {
                const e80 = Math.exp(80);
                exBs = e80 * (1 + argBs - 80);
                gbs = (dev.isat / vtM) * e80 + 1e-12;
              } else if (argBs < -80) {
                exBs = Math.exp(-80);
                gbs = 1e-12;
              } else {
                exBs = Math.exp(argBs);
                gbs = (dev.isat / vtM) * exBs + 1e-12;
              }
              const ibs = dev.isat * (exBs - 1) + 1e-12 * vbs;
              ieqBs = dev.pol * (ibs - gbs * vbs);
            }
          }
          plan.mCacheValid[m] = 1;
          plan.mCacheV[baseM] = vgs;
          plan.mCacheV[baseM + 1] = vds;
          plan.mCacheV[baseM + 2] = vsb;
          plan.mCacheV[baseM + 3] = vbd;
          plan.mCacheV[baseM + 4] = vbs;
          plan.mCacheStamp[mo] = gm;
          plan.mCacheStamp[mo + 1] = gds;
          plan.mCacheStamp[mo + 2] = gmb;
          plan.mCacheStamp[mo + 3] = ieq;
          plan.mCacheStamp[mo + 4] = gbd;
          plan.mCacheStamp[mo + 5] = ieqBd;
          plan.mCacheStamp[mo + 6] = gbs;
          plan.mCacheStamp[mo + 7] = ieqBs;
        }
        const o = 16 * m;
        const gSum = gm + gds + gmb;
        if (mSlots[o]! >= 0) data[mSlots[o]!]! += gds + gbd;
        if (mSlots[o + 1]! >= 0) data[mSlots[o + 1]!]! += gm;
        if (mSlots[o + 2]! >= 0) data[mSlots[o + 2]!]! += gmb - gbd;
        if (mSlots[o + 3]! >= 0) data[mSlots[o + 3]!]! -= gSum;
        if (mSlots[o + 4]! >= 0) data[mSlots[o + 4]!]! += gSum + gbs;
        if (mSlots[o + 5]! >= 0) data[mSlots[o + 5]!]! -= gm;
        if (mSlots[o + 6]! >= 0) data[mSlots[o + 6]!]! -= gmb + gbs;
        if (mSlots[o + 7]! >= 0) data[mSlots[o + 7]!]! -= gds;
        if (mSlots[o + 8]! >= 0) data[mSlots[o + 8]!]! += gbd + gbs;
        if (mSlots[o + 9]! >= 0) data[mSlots[o + 9]!]! -= gbd;
        if (mSlots[o + 10]! >= 0) data[mSlots[o + 10]!]! -= gbs;
        if (dev.d >= 0) z[dev.d]! += ieqBd - ieq;
        if (dev.s >= 0) z[dev.s]! += ieq + ieqBs;
        if (dev.b >= 0) z[dev.b]! -= ieqBd + ieqBs;
      }
    } else {
      for (let m = 0; m < mos.length; m++) {
        const dev = mos[m]!;
        const baseM = 5 * m;
        const vgs = vm[baseM]!;
        const vds = vm[baseM + 1]!;
        const vsb = vm[baseM + 2]!;
        const vbd = vm[baseM + 3]!;
        const vbs = vm[baseM + 4]!;
        const hasCap = dev.hasCap;
        const pVgs = hasCap && prevVm !== undefined ? prevVm[baseM]! : 0;
        const pVds = hasCap && prevVm !== undefined ? prevVm[baseM + 1]! : 0;
        const pVsb = hasCap && prevVm !== undefined ? prevVm[baseM + 2]! : 0;
        const pVbd = hasCap && prevVm !== undefined ? prevVm[baseM + 3]! : 0;
        const pVbs = hasCap && prevVm !== undefined ? prevVm[baseM + 4]! : 0;
        const mo = 14 * m;
        let gm: number;
        let gds: number;
        let gmb: number;
        let ieq: number;
        let gbd: number;
        let ieqBd: number;
        let gbs: number;
        let ieqBs: number;
        let gGs = 0;
        let ieqGs = 0;
        let gGd = 0;
        let ieqGd = 0;
        let gGb = 0;
        let ieqGb = 0;
        const dvgs = vgs - plan.mCacheV[baseM]!;
        const dvds = vds - plan.mCacheV[baseM + 1]!;
        const dvsb = vsb - plan.mCacheV[baseM + 2]!;
        const dvbd = vbd - plan.mCacheV[baseM + 3]!;
        const dvbs = vbs - plan.mCacheV[baseM + 4]!;
        let safeBody = true;
        if (dev.gamma > 0 && plan.mCacheValid[m] === 1 && (vds < 0) === (plan.mCacheV[baseM + 1]! < 0)) {
          const cRev = plan.mCacheV[baseM + 1]! < 0;
          const cArg = dev.phi + (cRev ? plan.mCacheV[baseM + 2]! + plan.mCacheV[baseM + 1]! : plan.mCacheV[baseM + 2]!);
          const nArg = dev.phi + (cRev ? vsb + vds : vsb);
          safeBody = (cArg <= 0.01 && nArg <= 0.01) || (cArg > 0.01 && nArg > 0.01);
        }
        if (
          plan.mCacheValid[m] === 1 &&
          !(hasCap && isMultiStep && capState !== undefined) &&
          safeBody &&
          (vds < 0) === (plan.mCacheV[baseM + 1]! < 0) &&
          Math.abs(dvgs) <= 1e-7 &&
          Math.abs(dvds) <= 1e-7 &&
          Math.abs(dvsb) <= 1e-7 &&
          Math.abs(dvbd) <= 1e-7 &&
          Math.abs(dvbs) <= 1e-7 &&
          Math.abs(plan.mCacheStamp[mo]! * dvgs + plan.mCacheStamp[mo + 1]! * dvds - plan.mCacheStamp[mo + 2]! * dvsb) <= 1e-12 &&
          Math.abs(plan.mCacheStamp[mo + 4]! * dvbd) <= 1e-12 &&
          Math.abs(plan.mCacheStamp[mo + 6]! * dvbs) <= 1e-12 &&
          (!hasCap || (
            capKey === plan.mCacheDt[m]! &&
            pVgs === plan.mCachePrevV[baseM]! &&
            pVds === plan.mCachePrevV[baseM + 1]! &&
            pVsb === plan.mCachePrevV[baseM + 2]! &&
            pVbd === plan.mCachePrevV[baseM + 3]! &&
            pVbs === plan.mCachePrevV[baseM + 4]!
          ))
        ) {
          gm = plan.mCacheStamp[mo]!;
          gds = plan.mCacheStamp[mo + 1]!;
          gmb = plan.mCacheStamp[mo + 2]!;
          ieq = plan.mCacheStamp[mo + 3]!;
          gbd = plan.mCacheStamp[mo + 4]!;
          ieqBd = plan.mCacheStamp[mo + 5]!;
          gbs = plan.mCacheStamp[mo + 6]!;
          ieqBs = plan.mCacheStamp[mo + 7]!;
          if (hasCap) {
            gGs = plan.mCacheStamp[mo + 8]!;
            ieqGs = plan.mCacheStamp[mo + 9]!;
            gGd = plan.mCacheStamp[mo + 10]!;
            ieqGd = plan.mCacheStamp[mo + 11]!;
            gGb = plan.mCacheStamp[mo + 12]!;
            ieqGb = plan.mCacheStamp[mo + 13]!;
          }
        } else {
          const res = evalMosLevel1(dev, vgs, vds, vsb);
          gm = res.gm;
          gds = res.gds;
          gmb = res.gmb;
          ieq = dev.pol * (res.idd - gm * vgs - gds * vds + gmb * vsb);
          gbd = 0;
          ieqBd = 0;
          gbs = 0;
          ieqBs = 0;
          gGs = 0;
          ieqGs = 0;
          gGd = 0;
          ieqGd = 0;
          gGb = 0;
          ieqGb = 0;
          if (dev.isat > 0) {
            const vtM = dev.vt;
            if (dev.b !== dev.d) {
              const argBd = vbd / vtM;
              let exBd: number;
              if (argBd > 80) {
                const e80 = Math.exp(80);
                exBd = e80 * (1 + argBd - 80);
                gbd = (dev.isat / vtM) * e80 + 1e-12;
              } else if (argBd < -80) {
                exBd = Math.exp(-80);
                gbd = 1e-12;
              } else {
                exBd = Math.exp(argBd);
                gbd = (dev.isat / vtM) * exBd + 1e-12;
              }
              const ibd = dev.isat * (exBd - 1) + 1e-12 * vbd;
              ieqBd = dev.pol * (ibd - gbd * vbd);
            }
            if (dev.b !== dev.s) {
              const argBs = vbs / vtM;
              let exBs: number;
              if (argBs > 80) {
                const e80 = Math.exp(80);
                exBs = e80 * (1 + argBs - 80);
                gbs = (dev.isat / vtM) * e80 + 1e-12;
              } else if (argBs < -80) {
                exBs = Math.exp(-80);
                gbs = 1e-12;
              } else {
                exBs = Math.exp(argBs);
                gbs = (dev.isat / vtM) * exBs + 1e-12;
              }
              const ibs = dev.isat * (exBs - 1) + 1e-12 * vbs;
              ieqBs = dev.pol * (ibs - gbs * vbs);
            }
          }
          if (dt > 0 && prevVm !== undefined && dev.hasCap) {
            const nowC = evalMosCaps(dev, vgs, vds, vsb, vbd, vbs);
            const prevC = capState === undefined ? evalMosCaps(dev, pVgs, pVds, pVsb, pVbd, pVbs) : undefined;
            const cgsPrev = capState !== undefined ? capState.mCgsPrev[m]! : prevC!.cgs;
            const cgdPrev = capState !== undefined ? capState.mCgdPrev[m]! : prevC!.cgd;
            const cgbPrev = capState !== undefined ? capState.mCgbPrev[m]! : prevC!.cgb;
            const cgsEff = 0.5 * (nowC.cgs + cgsPrev);
            const cgdEff = 0.5 * (nowC.cgd + cgdPrev);
            const cgbEff = 0.5 * (nowC.cgb + cgbPrev);
            if (cgsEff > 0) {
              gGs = cgsEff * alpha;
              const vGsPrev = capState !== undefined ? capState.mVgsPrev[m]! : dev.pol * pVgs;
              const dqGsPrev = capState !== undefined ? capState.mDqGsPrev[m]! : 0;
              ieqGs = -gGs * vGsPrev - a2 * dqGsPrev - (capState !== undefined ? b1 * capState.mIgsPrev[m]! : 0);
            }
            if (dev.isVdmos) {
              if (nowC.cgd > 0 || dev.cgdmax > 0 || dev.cgdmin > 0) {
                gGd = nowC.cgd * alpha;
                const qGdPrev = capState !== undefined ? capState.mQgdPrev[m]! : prevC!.qgd;
                const qGdPrev2 = capState !== undefined ? capState.mQgdPrev2[m]! : qGdPrev;
                const iGdCap = alpha * nowC.qgd - (a1 * qGdPrev - a2 * qGdPrev2 + (capState !== undefined ? b1 * dev.pol * capState.mIgdPrev[m]! : 0));
                ieqGd = dev.pol * (iGdCap - gGd * (vgs - vds));
              }
            } else if (cgdEff > 0) {
              gGd = cgdEff * alpha;
              const vGdPrev = capState !== undefined ? capState.mVgdPrev[m]! : dev.pol * (pVgs - pVds);
              const dqGdPrev = capState !== undefined ? capState.mDqGdPrev[m]! : 0;
              ieqGd = -gGd * vGdPrev - a2 * dqGdPrev - (capState !== undefined ? b1 * capState.mIgdPrev[m]! : 0);
            }
            if (cgbEff > 0) {
              gGb = cgbEff * alpha;
              const vGbPrev = capState !== undefined ? capState.mVgbPrev[m]! : dev.pol * (pVgs - pVbs);
              const dqGbPrev = capState !== undefined ? capState.mDqGbPrev[m]! : 0;
              ieqGb = -gGb * vGbPrev - a2 * dqGbPrev - (capState !== undefined ? b1 * capState.mIgbPrev[m]! : 0);
            }
            if (nowC.cbd > 0 || dev.czbd > 0) {
              const gBdCap = nowC.cbd * alpha;
              const qBdPrev = capState !== undefined ? capState.mQbdPrev[m]! : prevC!.qbd;
              const qBdPrev2 = capState !== undefined ? capState.mQbdPrev2[m]! : qBdPrev;
              const iBdCap = alpha * nowC.qbd - (a1 * qBdPrev - a2 * qBdPrev2 + (capState !== undefined ? b1 * capState.mIbdPrev[m]! : 0));
              gbd += gBdCap;
              ieqBd += dev.pol * (iBdCap - gBdCap * vbd);
            }
            if (nowC.cbs > 0 || dev.czbs > 0) {
              const gBsCap = nowC.cbs * alpha;
              const qBsPrev = capState !== undefined ? capState.mQbsPrev[m]! : prevC!.qbs;
              const qBsPrev2 = capState !== undefined ? capState.mQbsPrev2[m]! : qBsPrev;
              const iBsCap = alpha * nowC.qbs - (a1 * qBsPrev - a2 * qBsPrev2 + (capState !== undefined ? b1 * capState.mIbsPrev[m]! : 0));
              gbs += gBsCap;
              ieqBs += dev.pol * (iBsCap - gBsCap * vbs);
            }
          }
          plan.mCacheValid[m] = 1;
          plan.mCacheV[baseM] = vgs;
          plan.mCacheV[baseM + 1] = vds;
          plan.mCacheV[baseM + 2] = vsb;
          plan.mCacheV[baseM + 3] = vbd;
          plan.mCacheV[baseM + 4] = vbs;
          plan.mCachePrevV[baseM] = pVgs;
          plan.mCachePrevV[baseM + 1] = pVds;
          plan.mCachePrevV[baseM + 2] = pVsb;
          plan.mCachePrevV[baseM + 3] = pVbd;
          plan.mCachePrevV[baseM + 4] = pVbs;
          plan.mCacheDt[m] = capKey;
          plan.mCacheStamp[mo] = gm;
          plan.mCacheStamp[mo + 1] = gds;
          plan.mCacheStamp[mo + 2] = gmb;
          plan.mCacheStamp[mo + 3] = ieq;
          plan.mCacheStamp[mo + 4] = gbd;
          plan.mCacheStamp[mo + 5] = ieqBd;
          plan.mCacheStamp[mo + 6] = gbs;
          plan.mCacheStamp[mo + 7] = ieqBs;
          plan.mCacheStamp[mo + 8] = gGs;
          plan.mCacheStamp[mo + 9] = ieqGs;
          plan.mCacheStamp[mo + 10] = gGd;
          plan.mCacheStamp[mo + 11] = ieqGd;
          plan.mCacheStamp[mo + 12] = gGb;
          plan.mCacheStamp[mo + 13] = ieqGb;
        }
        const o = 16 * m;
        const gSum = gm + gds + gmb;
        if (mSlots[o]! >= 0) data[mSlots[o]!]! += gds + gbd + gGd;
        if (mSlots[o + 1]! >= 0) data[mSlots[o + 1]!]! += gm - gGd;
        if (mSlots[o + 2]! >= 0) data[mSlots[o + 2]!]! += gmb - gbd;
        if (mSlots[o + 3]! >= 0) data[mSlots[o + 3]!]! -= gSum;
        if (mSlots[o + 4]! >= 0) data[mSlots[o + 4]!]! += gSum + gbs + gGs;
        if (mSlots[o + 5]! >= 0) data[mSlots[o + 5]!]! -= gm + gGs;
        if (mSlots[o + 6]! >= 0) data[mSlots[o + 6]!]! -= gmb + gbs;
        if (mSlots[o + 7]! >= 0) data[mSlots[o + 7]!]! -= gds;
        if (mSlots[o + 8]! >= 0) data[mSlots[o + 8]!]! += gbd + gbs + gGb;
        if (mSlots[o + 9]! >= 0) data[mSlots[o + 9]!]! -= gbd;
        if (mSlots[o + 10]! >= 0) data[mSlots[o + 10]!]! -= gbs;
        if (dev.hasCap) {
          if (mSlots[o + 11]! >= 0) data[mSlots[o + 11]!]! += gGs + gGd + gGb;
          if (mSlots[o + 12]! >= 0) data[mSlots[o + 12]!]! -= gGd;
          if (mSlots[o + 13]! >= 0) data[mSlots[o + 13]!]! -= gGs;
          if (mSlots[o + 14]! >= 0) data[mSlots[o + 14]!]! -= gGb;
          if (mSlots[o + 15]! >= 0) data[mSlots[o + 15]!]! -= gGb;
          if (dev.g >= 0) z[dev.g]! -= ieqGs + ieqGd + ieqGb;
        }
        if (dev.d >= 0) z[dev.d]! += ieqBd - ieq + ieqGd;
        if (dev.s >= 0) z[dev.s]! += ieq + ieqBs + ieqGs;
        if (dev.b >= 0) z[dev.b]! += ieqGb - ieqBd - ieqBs;
      }
    }

    // 4. JFETs / MESFETs (including CGS/CGD depletion capacitances)
    if (this.compiledJfets.length > 0 && (vj !== undefined || curX !== undefined)) {
      const jSlots = plan.jfetSlots;
      for (let ji = 0; ji < this.compiledJfets.length; ji++) {
        const dev = this.compiledJfets[ji]!;
        const { d, g: gn, s: sn } = dev;
        let vgs: number;
        let vgd: number;
        let vds: number;
        if (vj !== undefined) {
          vgs = dev.pol * vj[2 * ji]!;
          vgd = dev.pol * vj[2 * ji + 1]!;
          vds = vgs - vgd;
        } else {
          const vdVal = d >= 0 ? curX![d]! : 0;
          const vgVal = gn >= 0 ? curX![gn]! : 0;
          const vsVal = sn >= 0 ? curX![sn]! : 0;
          vgs = vgVal - vsVal;
          vds = vdVal - vsVal;
          vgd = vgVal - vdVal;
        }
        const { id, gm, gds, igs, ggs, igd, ggd } = evalJfetOrMesfet(dev, vgs, vds);
        const ieqCh = dev.pol * id - gm * vgs - gds * vds;
        let gGsTot = ggs;
        let ieqGsTot = dev.pol * igs - ggs * vgs;
        let gGdTot = ggd;
        let ieqGdTot = dev.pol * igd - ggd * vgd;
        if (dt > 0 && dev.hasCap && capState !== undefined) {
          const nowC = evalJfetCaps(dev, vgs, vds);
          if (nowC.cgs > 0) {
            const gGsCap = nowC.cgs * alpha;
            const iGsCap = alpha * nowC.qgs - (a1 * capState.jQgsPrev[ji]! - a2 * capState.jQgsPrev2[ji]! + b1 * capState.jIgsPrev[ji]!);
            gGsTot += gGsCap;
            ieqGsTot += dev.pol * iGsCap - gGsCap * vgs;
          }
          if (nowC.cgd > 0) {
            const gGdCap = nowC.cgd * alpha;
            const iGdCap = alpha * nowC.qgd - (a1 * capState.jQgdPrev[ji]! - a2 * capState.jQgdPrev2[ji]! + b1 * capState.jIgdPrev[ji]!);
            gGdTot += gGdCap;
            ieqGdTot += dev.pol * iGdCap - gGdCap * vgd;
          }
        }
        const o = 9 * ji;
        const sdd = jSlots[o]!; if (sdd >= 0) data[sdd]! += gds + gGdTot;
        const sdg = jSlots[o + 1]!; if (sdg >= 0) data[sdg]! += gm - gGdTot;
        const sds = jSlots[o + 2]!; if (sds >= 0) data[sds]! -= gm + gds;
        const sss = jSlots[o + 3]!; if (sss >= 0) data[sss]! += gm + gds + gGsTot;
        const ssg = jSlots[o + 4]!; if (ssg >= 0) data[ssg]! -= gm + gGsTot;
        const ssd = jSlots[o + 5]!; if (ssd >= 0) data[ssd]! -= gds;
        const sgg = jSlots[o + 6]!; if (sgg >= 0) data[sgg]! += gGsTot + gGdTot;
        const sgs = jSlots[o + 7]!; if (sgs >= 0) data[sgs]! -= gGsTot;
        const sgd = jSlots[o + 8]!; if (sgd >= 0) data[sgd]! -= gGdTot;
        if (d >= 0) z[d]! += ieqGdTot - ieqCh;
        if (sn >= 0) z[sn]! += ieqCh + ieqGsTot;
        if (gn >= 0) z[gn]! -= ieqGsTot + ieqGdTot;
      }
    }

    // 5. Voltage / current controlled switches (S, W)
    if (this.compiledSwitches.length > 0 && curX !== undefined) {
      const sSlots = plan.switchSlots;
      for (let si = 0; si < this.compiledSwitches.length; si++) {
        const sw = this.compiledSwitches[si]!;
        let ctrl = 0;
        let ctrlBranch = -1;
        if (sw.kind === 'S') {
          ctrl = (sw.ca >= 0 ? curX[sw.ca]! : 0) - (sw.cb >= 0 ? curX[sw.cb]! : 0);
        } else if (sw.ctrlSrc) {
          ctrlBranch = plan.bidx.get(sw.ctrlSrc) ?? -1;
          ctrl = ctrlBranch >= 0 ? curX[ctrlBranch]! : 0;
        }
        const { g, dg } = evalSmoothSwitch(sw, ctrl);
        const va = sw.a >= 0 ? curX[sw.a]! : 0;
        const vbv = sw.b >= 0 ? curX[sw.b]! : 0;
        const gm = dg * (va - vbv);
        const o = 8 * si;
        if (sSlots[o]! >= 0) data[sSlots[o]!]! += g;
        if (sSlots[o + 1]! >= 0) data[sSlots[o + 1]!]! += g;
        if (sSlots[o + 2]! >= 0) data[sSlots[o + 2]!]! -= g;
        if (sSlots[o + 3]! >= 0) data[sSlots[o + 3]!]! -= g;
        if (gm !== 0) {
          const ieq = -gm * ctrl;
          if (sw.kind === 'S') {
            if (sSlots[o + 4]! >= 0) data[sSlots[o + 4]!]! += gm;
            if (sSlots[o + 5]! >= 0) data[sSlots[o + 5]!]! -= gm;
            if (sSlots[o + 6]! >= 0) data[sSlots[o + 6]!]! -= gm;
            if (sSlots[o + 7]! >= 0) data[sSlots[o + 7]!]! += gm;
            if (sw.a >= 0) z[sw.a]! -= ieq;
            if (sw.b >= 0) z[sw.b]! += ieq;
          } else if (ctrlBranch >= 0) {
            if (sSlots[o + 4]! >= 0) data[sSlots[o + 4]!]! += gm;
            if (sSlots[o + 6]! >= 0) data[sSlots[o + 6]!]! -= gm;
            if (sw.a >= 0) z[sw.a]! -= ieq;
            if (sw.b >= 0) z[sw.b]! += ieq;
          }
        }
      }
    }

    // 6. Behavioral V/I sources (B)
    if (this.compiledBehaviorals.length > 0 && curX !== undefined) {
      const behCtx = dt > 0 || time !== 0 ? this.behCtxScratch : undefined;
      if (behCtx !== undefined) {
        const ddtIc = dt > 0 ? stepIntegratorCoeffs(method === 'be' || dtPrev <= 0 ? 'be' : 'gear', dt, dtPrev) : undefined;
        behCtx.time = time;
        behCtx.dt = dt;
        behCtx.a0 = alpha;
        behCtx.a1 = a1;
        behCtx.a2 = a2;
        behCtx.b1 = b1;
        behCtx.ddtA0 = ddtIc !== undefined ? ddtIc.a0 : 0;
        behCtx.ddtA1 = ddtIc !== undefined ? ddtIc.a1 : 0;
        behCtx.ddtA2 = ddtIc !== undefined ? ddtIc.a2 : 0;
        behCtx.state = behState;
      }
      for (let bi = 0; bi < this.compiledBehaviorals.length; bi++) {
        const beh = this.compiledBehaviorals[bi]!;
        const bs = plan.behSlots[bi]!;
        const { val, partials } = evalBehavioralMna(beh, curX, this.index, plan.bidx, behCtx);
        let linSum = 0;
        for (const [col, deriv] of partials) linSum += deriv * (curX[col] ?? 0);
        const rhsEq = val - linSum;
        if (beh.kind === 'i') {
          if (beh.a >= 0) {
            for (const [col, deriv] of partials) {
              const slot = bs.slotA.get(col);
              if (slot !== undefined && slot >= 0) data[slot]! += deriv;
            }
            z[beh.a]! -= rhsEq;
          }
          if (beh.b >= 0) {
            for (const [col, deriv] of partials) {
              const slot = bs.slotB.get(col);
              if (slot !== undefined && slot >= 0) data[slot]! -= deriv;
            }
            z[beh.b]! += rhsEq;
          }
        } else {
          for (const [col, deriv] of partials) {
            const slot = bs.slotK.get(col);
            if (slot !== undefined && slot >= 0) data[slot]! -= deriv;
          }
          z[bs.k]! += rhsEq;
        }
      }
    }

    if (gmin > 0) {
      const diag = plan.diagSlots;
      for (let i = 0; i < n; i++) {
        data[diag[i]!]! += gmin;
      }
    }
  }

  /**
   * VACASK / SPICE3 DEVconvTest-style nonlinear current-residual convergence check.
   * Called only after node voltage & junction increments pass tolerance, to prevent
   * false convergence on high-impedance / near-threshold / exponential-kink nodes
   * where a sub-microvolt voltage step still produces a large KCL current mismatch.
   */
  /** @internal */ checkNonlinearCurrentResidual(
    prevVd: Float64Array,
    nextVd: Float64Array,
    prevVb: Float64Array,
    nextVb: Float64Array,
    prevVm: Float64Array,
    nextVm: Float64Array,
    prevVj: Float64Array,
    nextVj: Float64Array,
    prevX: Float64Array,
    nextX: Float64Array,
    bidx: Map<string, number>,
    dt = 0,
    dtPrev = 0,
    method: StepIntegrator = 'be',
    time = 0,
    behState?: BehavioralTranState,
  ): boolean {
    const reltol = 1e-3;
    const abstol = 1e-12;

    // 1. Diodes (including reverse breakdown bv/ibv)
    const diodes = this.compiledDiodes;
    for (let d = 0; d < diodes.length; d++) {
      const vOld = prevVd[d]!;
      const vNew = nextVd[d]!;
      const dv = vNew - vOld;
      if (dv === 0) continue;
      const dev = diodes[d]!;
      const nvt = dev.nvt;
      const argOld = vOld / nvt;
      let exOld: number;
      let dexOld: number;
      if (argOld > 80) {
        const e80 = Math.exp(80);
        exOld = e80 * (1 + argOld - 80);
        dexOld = e80;
      } else if (argOld < -80) {
        exOld = Math.exp(-80);
        dexOld = exOld;
      } else {
        exOld = Math.exp(argOld);
        dexOld = exOld;
      }
      let idOld = dev.isat * (exOld - 1) + 1e-12 * vOld;
      let gdOld = (dev.isat / nvt) * dexOld + 1e-12;

      const argNew = vNew / nvt;
      const exNew =
        argNew > 80
          ? Math.exp(80) * (1 + argNew - 80)
          : argNew < -80
            ? Math.exp(-80)
            : Math.exp(argNew);
      let idNew = dev.isat * (exNew - 1) + 1e-12 * vNew;

      if (dev.bv > 0) {
        const bvArgOld = -(vOld + dev.bv) / nvt;
        let ebvOld: number;
        let debvOld: number;
        if (bvArgOld > 60) {
          const e60 = Math.exp(60);
          ebvOld = e60 * (1 + bvArgOld - 60);
          debvOld = e60;
        } else if (bvArgOld < -60) {
          ebvOld = Math.exp(-60);
          debvOld = 0;
        } else {
          ebvOld = Math.exp(bvArgOld);
          debvOld = ebvOld;
        }
        idOld -= dev.ibv * ebvOld;
        gdOld += (dev.ibv / nvt) * debvOld;

        const bvArgNew = -(vNew + dev.bv) / nvt;
        const ebvNew =
          bvArgNew > 60
            ? Math.exp(60) * (1 + bvArgNew - 60)
            : bvArgNew < -60
              ? Math.exp(-60)
              : Math.exp(bvArgNew);
        idNew -= dev.ibv * ebvNew;
      }

      const idPred = idOld + gdOld * dv;
      const err = Math.abs(idNew - idPred);
      const tol = reltol * Math.max(Math.abs(idNew), Math.abs(idPred)) + abstol;
      if (!Number.isFinite(err) || err > tol) return false;
    }

    // 2. BJTs (Gummel-Poon DC currents: ibe, ibc, iCe; copy old scalars before 2nd scratch call)
    const bjts = this.compiledBjts;
    for (let q = 0; q < bjts.length; q++) {
      const vbeOld = prevVb[2 * q]!;
      const vbcOld = prevVb[2 * q + 1]!;
      const vbeNew = nextVb[2 * q]!;
      const vbcNew = nextVb[2 * q + 1]!;
      const dvbe = vbeNew - vbeOld;
      const dvbc = vbcNew - vbcOld;
      if (dvbe === 0 && dvbc === 0) continue;
      const dev = bjts[q]!;
      const gpOld = evalBjtGummelPoon(dev, vbeOld, vbcOld);
      const oldIbe = gpOld.ibe;
      const oldIbc = gpOld.ibc;
      const oldICe = gpOld.iCe;
      const oldGbe = gpOld.gbe;
      const oldGbc = gpOld.gbc;
      const oldGm = gpOld.gm;
      const oldGmr = gpOld.gmr;
      const gpNew = evalBjtGummelPoon(dev, vbeNew, vbcNew);

      const ibePred = oldIbe + oldGbe * dvbe;
      const errBe = Math.abs(gpNew.ibe - ibePred);
      if (!Number.isFinite(errBe) || errBe > reltol * Math.max(Math.abs(gpNew.ibe), Math.abs(ibePred)) + abstol) {
        return false;
      }
      const ibcPred = oldIbc + oldGbc * dvbc;
      const errBc = Math.abs(gpNew.ibc - ibcPred);
      if (!Number.isFinite(errBc) || errBc > reltol * Math.max(Math.abs(gpNew.ibc), Math.abs(ibcPred)) + abstol) {
        return false;
      }
      const iCePred = oldICe + oldGm * dvbe - oldGmr * dvbc;
      const errCe = Math.abs(gpNew.iCe - iCePred);
      if (!Number.isFinite(errCe) || errCe > reltol * Math.max(Math.abs(gpNew.iCe), Math.abs(iCePred)) + abstol) {
        return false;
      }
    }

    // 3. MOSFETs (channel + body diodes; copy old scalars before 2nd MOS_L1_SCRATCH call)
    const mos = this.compiledMos;
    for (let m = 0, baseM = 0; m < mos.length; m++, baseM += 5) {
      const dev = mos[m]!;
      const vgsOld = prevVm[baseM]!;
      const vdsOld = prevVm[baseM + 1]!;
      const vsbOld = prevVm[baseM + 2]!;
      const vgsNew = nextVm[baseM]!;
      const vdsNew = nextVm[baseM + 1]!;
      const vsbNew = nextVm[baseM + 2]!;
      const dvgs = vgsNew - vgsOld;
      const dvds = vdsNew - vdsOld;
      const dvsb = vsbNew - vsbOld;
      if (dvgs !== 0 || dvds !== 0 || dvsb !== 0) {
        const resOld = evalMosLevel1(dev, vgsOld, vdsOld, vsbOld);
        const oldIdd = resOld.idd;
        const oldGm = resOld.gm;
        const oldGds = resOld.gds;
        const oldGmb = resOld.gmb;
        const resNew = evalMosLevel1(dev, vgsNew, vdsNew, vsbNew);
        const idPred = oldIdd + oldGm * dvgs + oldGds * dvds - oldGmb * dvsb;
        const err = Math.abs(resNew.idd - idPred);
        const tol = reltol * Math.max(Math.abs(resNew.idd), Math.abs(idPred)) + abstol;
        if (!Number.isFinite(err) || err > tol) return false;
      }
      if (dev.isat > 0) {
        const vtM = dev.vt;
        if (dev.b !== dev.d) {
          const vOld = prevVm[baseM + 3]!;
          const vNew = nextVm[baseM + 3]!;
          const dv = vNew - vOld;
          if (dv !== 0) {
            const argOld = vOld / vtM;
            const exOld = argOld > 80 ? Math.exp(80) * (1 + argOld - 80) : argOld < -80 ? Math.exp(-80) : Math.exp(argOld);
            const dexOld = argOld > 80 ? Math.exp(80) : exOld;
            const iOld = dev.isat * (exOld - 1);
            const gOld = (dev.isat / vtM) * dexOld;
            const argNew = vNew / vtM;
            const exNew = argNew > 80 ? Math.exp(80) * (1 + argNew - 80) : argNew < -80 ? Math.exp(-80) : Math.exp(argNew);
            const iNew = dev.isat * (exNew - 1);
            const iPred = iOld + gOld * dv;
            const err = Math.abs(iNew - iPred);
            if (!Number.isFinite(err) || err > reltol * Math.max(Math.abs(iNew), Math.abs(iPred)) + abstol) return false;
          }
        }
        if (dev.b !== dev.s) {
          const vOld = prevVm[baseM + 4]!;
          const vNew = nextVm[baseM + 4]!;
          const dv = vNew - vOld;
          if (dv !== 0) {
            const argOld = vOld / vtM;
            const exOld = argOld > 80 ? Math.exp(80) * (1 + argOld - 80) : argOld < -80 ? Math.exp(-80) : Math.exp(argOld);
            const dexOld = argOld > 80 ? Math.exp(80) : exOld;
            const iOld = dev.isat * (exOld - 1);
            const gOld = (dev.isat / vtM) * dexOld;
            const argNew = vNew / vtM;
            const exNew = argNew > 80 ? Math.exp(80) * (1 + argNew - 80) : argNew < -80 ? Math.exp(-80) : Math.exp(argNew);
            const iNew = dev.isat * (exNew - 1);
            const iPred = iOld + gOld * dv;
            const err = Math.abs(iNew - iPred);
            if (!Number.isFinite(err) || err > reltol * Math.max(Math.abs(iNew), Math.abs(iPred)) + abstol) return false;
          }
        }
      }
    }

    // 4. JFETs / MESFETs (channel + gate junctions)
    const jfets = this.compiledJfets;
    for (let ji = 0; ji < jfets.length; ji++) {
      const vgsOld = prevVj[2 * ji]!;
      const vgdOld = prevVj[2 * ji + 1]!;
      const vgsNew = nextVj[2 * ji]!;
      const vgdNew = nextVj[2 * ji + 1]!;
      const dvgs = vgsNew - vgsOld;
      const dvgd = vgdNew - vgdOld;
      if (dvgs === 0 && dvgd === 0) continue;
      const dev = jfets[ji]!;
      const vdsOld = vgsOld - vgdOld;
      const vdsNew = vgsNew - vgdNew;
      const dvds = vdsNew - vdsOld;
      const jOld = evalJfetOrMesfet(dev, dev.pol * vgsOld, dev.pol * vdsOld);
      const oldId = jOld.id;
      const oldGm = jOld.gm;
      const oldGds = jOld.gds;
      const oldIgs = jOld.igs;
      const oldGgs = jOld.ggs;
      const oldIgd = jOld.igd;
      const oldGgd = jOld.ggd;
      const jNew = evalJfetOrMesfet(dev, dev.pol * vgsNew, dev.pol * vdsNew);

      const idPred = oldId + oldGm * dvgs + oldGds * dvds;
      const errId = Math.abs(jNew.id - idPred);
      if (!Number.isFinite(errId) || errId > reltol * Math.max(Math.abs(jNew.id), Math.abs(idPred)) + abstol) return false;

      const igsPred = oldIgs + oldGgs * dvgs;
      const errGs = Math.abs(jNew.igs - igsPred);
      if (!Number.isFinite(errGs) || errGs > reltol * Math.max(Math.abs(jNew.igs), Math.abs(igsPred)) + abstol) return false;

      const igdPred = oldIgd + oldGgd * dvgd;
      const errGd = Math.abs(jNew.igd - igdPred);
      if (!Number.isFinite(errGd) || errGd > reltol * Math.max(Math.abs(jNew.igd), Math.abs(igdPred)) + abstol) return false;
    }

    // 5. Switches (S, W; copy old scalars before 2nd SW_EVAL_SCRATCH call)
    const switches = this.compiledSwitches;
    for (let si = 0; si < switches.length; si++) {
      const sw = switches[si]!;
      let ctrlOld = 0;
      let ctrlNew = 0;
      if (sw.kind === 'S') {
        ctrlOld = (sw.ca >= 0 ? prevX[sw.ca]! : 0) - (sw.cb >= 0 ? prevX[sw.cb]! : 0);
        ctrlNew = (sw.ca >= 0 ? nextX[sw.ca]! : 0) - (sw.cb >= 0 ? nextX[sw.cb]! : 0);
      } else if (sw.ctrlSrc) {
        const kb = bidx.get(sw.ctrlSrc) ?? -1;
        if (kb >= 0) {
          ctrlOld = prevX[kb]!;
          ctrlNew = nextX[kb]!;
        }
      }
      const vabOld = (sw.a >= 0 ? prevX[sw.a]! : 0) - (sw.b >= 0 ? prevX[sw.b]! : 0);
      const vabNew = (sw.a >= 0 ? nextX[sw.a]! : 0) - (sw.b >= 0 ? nextX[sw.b]! : 0);
      if (ctrlOld === ctrlNew && vabOld === vabNew) continue;
      const sOld = evalSmoothSwitch(sw, ctrlOld);
      const oldG = sOld.g;
      const oldDg = sOld.dg;
      const sNew = evalSmoothSwitch(sw, ctrlNew);
      const iPred = oldG * vabNew + oldDg * vabOld * (ctrlNew - ctrlOld);
      const iNew = sNew.g * vabNew;
      const err = Math.abs(iNew - iPred);
      const tol = reltol * Math.max(Math.abs(iNew), Math.abs(iPred)) + abstol;
      if (!Number.isFinite(err) || err > tol) return false;
    }

    // 6. Behavioral V/I sources (B): verify expression value vs linearized stamp
    const behaviorals = this.compiledBehaviorals;
    if (behaviorals.length > 0) {
      const behCtx = dt > 0 || time !== 0 ? this.behCtxScratch : undefined;
      if (behCtx !== undefined) {
        const ic = dt > 0 ? stepIntegratorCoeffs(method, dt, dtPrev) : undefined;
        const ddtIc = dt > 0 ? stepIntegratorCoeffs(method === 'be' || dtPrev <= 0 ? 'be' : 'gear', dt, dtPrev) : undefined;
        behCtx.time = time;
        behCtx.dt = dt;
        behCtx.a0 = ic !== undefined ? ic.a0 : 0;
        behCtx.a1 = ic !== undefined ? ic.a1 : 0;
        behCtx.a2 = ic !== undefined ? ic.a2 : 0;
        behCtx.b1 = ic !== undefined ? ic.b1 : 0;
        behCtx.ddtA0 = ddtIc !== undefined ? ddtIc.a0 : 0;
        behCtx.ddtA1 = ddtIc !== undefined ? ddtIc.a1 : 0;
        behCtx.ddtA2 = ddtIc !== undefined ? ddtIc.a2 : 0;
        behCtx.state = behState;
      }
      const vAbstol = 1e-6;
      for (let bi = 0; bi < behaviorals.length; bi++) {
        const beh = behaviorals[bi]!;
        const oldRes = evalBehavioralMna(beh, prevX, this.index, bidx, behCtx);
        const oldVal = oldRes.val;
        let linDelta = 0;
        for (const [col, deriv] of oldRes.partials) {
          linDelta += deriv * ((nextX[col] ?? 0) - (prevX[col] ?? 0));
        }
        const newVal = evalBehavioralMna(beh, nextX, this.index, bidx, behCtx).val;
        const predVal = oldVal + linDelta;
        const err = Math.abs(newVal - predVal);
        const bAbstol = beh.kind === 'v' ? vAbstol : abstol;
        const tol = reltol * Math.max(Math.abs(newVal), Math.abs(predVal)) + bAbstol;
        if (!Number.isFinite(err) || err > tol) return false;
      }
    }

    return true;
  }

  /** Collect sorted unique breakpoint timestamps from PULSE/PWL/FRA sources in (0, tstop). */
  /** @internal */ collectBreakpoints(
    tstop: number,
    extraBreakpoints?: readonly number[],
  ): {
    points: Float64Array;
    minPulsePeriod: number;
    maxSinFreq: number;
    tlineSrcBps: Float64Array[];
  } {
    const raw: number[] = [];
    const nTlines = this.compiledTlines.length;
    const tlineRawBps: number[][] = Array.from({ length: nTlines }, () => []);
    const tlineComp = new Int32Array(nTlines);
    let ufParent: Int32Array | undefined;
    const nodeIdxOf = (rawNode?: string): number => {
      if (!rawNode) return -1;
      const low = rawNode.toLowerCase();
      if (low === '0' || low === 'gnd' || low === 'ground') return -1;
      return this.index.get(low) ?? -1;
    };
    const ufFind = (x: number): number => {
      if (x < 0 || !ufParent) return -1;
      let r = x;
      while (ufParent[r]! !== r) r = ufParent[r]!;
      let cur = x;
      while (ufParent[cur]! !== r) {
        const nxt = ufParent[cur]!;
        ufParent[cur] = r;
        cur = nxt;
      }
      return r;
    };
    const ufUnion = (a: number, b: number): void => {
      if (a < 0 || b < 0 || !ufParent) return;
      const ra = ufFind(a);
      const rb = ufFind(b);
      if (ra !== rb) ufParent[rb] = ra;
    };
    const ufUnionNodes = (nodes: readonly string[], anchor: number): number => {
      let rep = anchor;
      for (let i = 0; i < nodes.length; i++) {
        const idx = nodeIdxOf(nodes[i]);
        if (idx >= 0) {
          if (rep < 0) rep = idx;
          else ufUnion(rep, idx);
        }
      }
      return rep;
    };
    if (nTlines > 0) {
      ufParent = new Int32Array(this.nodes.length);
      for (let i = 0; i < ufParent.length; i++) ufParent[i] = i;
      const elemByName = new Map<string, NativeElement>();
      for (const e of this.elements) elemByName.set(e.name.toUpperCase(), e);
      for (const tl of this.compiledTlines) {
        const tlElem = elemByName.get(tl.name.toUpperCase());
        if (tlElem) {
          elemByName.set(tl.b1Name.toUpperCase(), tlElem);
          elemByName.set(tl.b2Name.toUpperCase(), tlElem);
        }
      }
      for (const e of this.elements) {
        if (e.kind === 'K') continue;
        let rep = ufUnionNodes(e.nodes, -1);
        if (e.ctrlNodes) rep = ufUnionNodes(e.ctrlNodes, rep);
        if ((e.kind === 'F' || e.kind === 'H' || e.kind === 'W') && e.ctrlSrc) {
          const ctrl = elemByName.get(e.ctrlSrc.toUpperCase());
          if (ctrl) rep = ufUnionNodes(ctrl.nodes, rep);
        }
      }
      for (const k of this.compiledCouplings) {
        const l1 = elemByName.get(k.l1Name.toUpperCase());
        const l2 = elemByName.get(k.l2Name.toUpperCase());
        let rep = l1 ? ufUnionNodes(l1.nodes, -1) : -1;
        if (l2) ufUnionNodes(l2.nodes, rep);
      }
      for (const cb of this.compiledBehaviorals) {
        let rep = cb.a >= 0 ? cb.a : cb.b;
        if (cb.a >= 0 && cb.b >= 0) ufUnion(cb.a, cb.b);
        for (const ref of cb.expr.vars) {
          if (ref.kind === 'v') {
            const p = nodeIdxOf(ref.pos);
            const m = ref.neg !== null ? nodeIdxOf(ref.neg) : -1;
            if (p >= 0) {
              if (rep < 0) rep = p;
              else ufUnion(rep, p);
            }
            if (m >= 0) {
              if (rep < 0) rep = m;
              else ufUnion(rep, m);
            }
          } else {
            const srcElem = elemByName.get(ref.source.toUpperCase());
            if (srcElem) rep = ufUnionNodes(srcElem.nodes, rep);
          }
        }
      }
      for (let ti = 0; ti < nTlines; ti++) {
        const tl = this.compiledTlines[ti]!;
        const anchor = tl.n1p >= 0 ? tl.n1p : tl.n1m >= 0 ? tl.n1m : tl.n2p >= 0 ? tl.n2p : tl.n2m;
        tlineComp[ti] = ufFind(anchor);
      }
    }
    const pushBp = (tp: number, comp: number): void => {
      if (!(tp > 0 && tp < tstop)) return;
      raw.push(tp);
      if (nTlines > 0 && comp >= 0) {
        for (let ti = 0; ti < nTlines; ti++) {
          if (tlineComp[ti] === comp) tlineRawBps[ti]!.push(tp);
        }
      }
    };

    if (extraBreakpoints) {
      for (let i = 0; i < extraBreakpoints.length; i++) {
        const bp = extraBreakpoints[i]!;
        if (bp > 0 && bp < tstop) {
          raw.push(bp);
          for (let ti = 0; ti < nTlines; ti++) tlineRawBps[ti]!.push(bp);
        }
      }
    }
    let minPulsePeriod = Infinity;
    let maxSinFreq = 0;
    for (const e of this.elements) {
      if (e.kind !== 'V' && e.kind !== 'I') continue;
      const src = e.source;
      if (!src) continue;
      const srcAnchor = nTlines > 0 ? (nodeIdxOf(e.nodes[0]) >= 0 ? nodeIdxOf(e.nodes[0]) : nodeIdxOf(e.nodes[1])) : -1;
      const srcComp = nTlines > 0 ? ufFind(srcAnchor) : -1;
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
          pushBp(t0, srcComp);
          pushBp(t1, srcComp);
          pushBp(t2, srcComp);
          pushBp(t3, srcComp);
        }
      } else if (src.kind === 'pwl') {
        for (const [tp] of src.points) {
          pushBp(tp, srcComp);
        }
      } else if (src.kind === 'exp') {
        pushBp(src.td1, srcComp);
        pushBp(src.td2, srcComp);
      } else if (src.kind === 'sin') {
        if (src.td > 0) pushBp(src.td, srcComp);
        if (src.freq > maxSinFreq) maxSinFreq = src.freq;
      } else if (src.kind === 'sffm') {
        const fBound = Math.max(Math.abs(src.fc), Math.abs(src.fs));
        if (fBound > maxSinFreq) maxSinFreq = fBound;
      } else if (src.kind === 'fra_sweep') {
        for (let k = 0; k < src.segments.length; k++) {
          const seg = src.segments[k]!;
          pushBp(seg.tStart, srcComp);
          pushBp(seg.tEnd, srcComp);
        }
      } else if (src.kind === 'startup_ramp') {
        pushBp(src.rampTime, srcComp);
      }
    }
    const behFreq = { maxSinFreq };
    for (let bi = 0; bi < this.compiledBehaviorals.length; bi++) {
      const beh = this.compiledBehaviorals[bi]!;
      if (beh.expr.usesTime) {
        if (nTlines > 0) {
          const bRaw: number[] = [];
          collectBehavioralTimeBreakpoints(beh.expr.root, tstop, bRaw, behFreq);
          const behComp = ufFind(beh.a >= 0 ? beh.a : beh.b);
          for (let i = 0; i < bRaw.length; i++) pushBp(bRaw[i]!, behComp);
        } else {
          collectBehavioralTimeBreakpoints(beh.expr.root, tstop, raw, behFreq);
        }
      }
    }
    if (behFreq.maxSinFreq > maxSinFreq) maxSinFreq = behFreq.maxSinFreq;
    const eps = Math.max(tstop * 1e-13, 1e-16);
    const dedupSorted = (arr: number[]): Float64Array => {
      arr.sort((a, b) => a - b);
      const out: number[] = [];
      for (let i = 0; i < arr.length; i++) {
        const t = arr[i]!;
        if (out.length === 0 || t - out[out.length - 1]! > eps) out.push(t);
      }
      return Float64Array.from(out);
    };
    const tlineSrcBps = nTlines > 0 ? tlineRawBps.map((arr) => dedupSorted(arr)) : [];
    return { points: dedupSorted(raw), minPulsePeriod, maxSinFreq, tlineSrcBps };
  }

  /** @internal */ getRhsPlan(mode: 'dc' | 'tran' | 'init', bidx: Map<string, number>, n: number) {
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

  /** @internal */ fillDenseLinearRhs(
    mode: 'dc' | 'tran' | 'init',
    z: Float64Array,
    bidx: Map<string, number>,
    n: number,
    dt: number,
    method: StepIntegrator,
    time: number,
    stateV?: Float64Array,
    stateI?: Float64Array,
    stateIc?: Float64Array,
    stateVl?: Float64Array,
    sourceOverride?: SourceOverride,
    sourceScale?: number,
    dtPrev = 0,
    stateVPrev2?: Float64Array,
    stateIPrev2?: Float64Array,
  ): void {
    z.fill(0);
    const plan = this.getRhsPlan(mode, bidx, n);
    const ic = mode === 'tran' ? stepIntegratorCoeffs(method, dt, dtPrev) : undefined;
    const a1 = ic?.a1 ?? 0;
    const a2 = ic?.a2 ?? 0;
    const b1 = ic?.b1 ?? 0;
    for (let idx = 0; idx < plan.length; idx++) {
      const entry = plan[idx]!;
      const item = entry.item;
      const { kind, i, j, value, e } = item;
      if (kind === 'V') {
        const ov = getSourceOverride(sourceOverride, e.name);
        const raw = ov !== undefined
          ? ov
          : mode === 'dc' && !this.tranDcInit
            ? value
            : this.sourceAt(e, time);
        z[entry.branchRow]! += sourceScale !== undefined ? raw * sourceScale : raw;
      } else if (kind === 'C') {
        if (mode === 'init') {
          z[entry.branchRow]! += item.icVcap;
        } else if (stateV) {
          const vprev = (i >= 0 ? stateV[i]! : 0) - (j >= 0 ? stateV[j]! : 0);
          const vprev2 = a2 !== 0 && stateVPrev2
            ? (i >= 0 ? stateVPrev2[i]! : 0) - (j >= 0 ? stateVPrev2[j]! : 0)
            : 0;
          const iprev = b1 !== 0 && stateIc ? stateIc[item.capIdx]! : 0;
          const cur = -(value * (a1 * vprev - a2 * vprev2) + b1 * iprev);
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
          const iprev2 = a2 !== 0 && stateIPrev2 ? stateIPrev2[entry.indBranchOffset]! : 0;
          const vprev = b1 !== 0 && stateVl ? stateVl[item.indIdx]! : 0;
          z[entry.branchRow]! += -(value * (a1 * iprev - a2 * iprev2) + b1 * vprev);
        }
      } else {
        // kind === 'I'
        const ov = getSourceOverride(sourceOverride, e.name);
        const raw = ov !== undefined
          ? ov
          : mode === 'dc' && !this.tranDcInit
            ? value
            : this.sourceAt(e, time);
        const v = sourceScale !== undefined ? raw * sourceScale : raw;
        if (i >= 0) z[i]! -= v;
        if (j >= 0) z[j]! += v;
      }
    }
    if (mode === 'tran' && this.compiledCouplings.length > 0 && stateI) {
      for (let l = 0; l < this.inds.length; l++) {
        const e = this.inds[l]!;
        const k = bidx.get(e.name);
        if (k === undefined) continue;
        const iprev = stateI[k - n] ?? 0;
        const iprev2 = a2 !== 0 && stateIPrev2 ? (stateIPrev2[k - n] ?? 0) : 0;
        const vprev = b1 !== 0 && stateVl ? (stateVl[l] ?? 0) : 0;
        z[k]! += -(e.value * (a1 * iprev - a2 * iprev2) + b1 * vprev);
      }
      for (let c = 0; c < this.compiledCouplings.length; c++) {
        const cp = this.compiledCouplings[c]!;
        const k1 = bidx.get(cp.l1Name);
        const k2 = bidx.get(cp.l2Name);
        if (k1 === undefined || k2 === undefined) continue;
        const i1Prev = stateI[k1 - n] ?? 0;
        const i2Prev = stateI[k2 - n] ?? 0;
        const i1Prev2 = a2 !== 0 && stateIPrev2 ? (stateIPrev2[k1 - n] ?? 0) : 0;
        const i2Prev2 = a2 !== 0 && stateIPrev2 ? (stateIPrev2[k2 - n] ?? 0) : 0;
        z[k1]! += -cp.m * (a1 * i2Prev - a2 * i2Prev2);
        z[k2]! += -cp.m * (a1 * i1Prev - a2 * i1Prev2);
      }
    }
    if (mode === 'tran' && this.compiledTlines.length > 0) {
      for (let tli = 0; tli < this.compiledTlines.length; tli++) {
        const tl = this.compiledTlines[tli]!;
        const k1 = bidx.get(tl.b1Name);
        const k2 = bidx.get(tl.b2Name);
        if (k1 === undefined || k2 === undefined) continue;
        const delayed = interpTlineHistory(tl, time - tl.td);
        z[k1]! += delayed.v2 + tl.z0 * delayed.i2;
        z[k2]! += delayed.v1 + tl.z0 * delayed.i1;
      }
    }
  }

  /** @internal */ get hasBehavioralOrSwitch(): boolean {
    return this.compiledSwitches.length + this.compiledBehaviorals.length > 0;
  }

  /** @internal */ get hasAnyNonlinear(): boolean {
    return this.diodes.length + this.bjts.length + this.mosfets.length + this.compiledSwitches.length + this.compiledBehaviorals.length + this.compiledJfets.length > 0;
  }

  /** @internal */ initBehavioralTranState(
    curX: Float64Array,
    bidx: Map<string, number>,
    time = 0,
  ): BehavioralTranState | undefined {
    if (this.totalBehDdt === 0 && this.totalBehIdt === 0) return undefined;
    const state: BehavioralTranState = {
      ddtXPrev: new Float64Array(this.totalBehDdt),
      ddtXPrev2: new Float64Array(this.totalBehDdt),
      idtXPrev: new Float64Array(this.totalBehIdt),
      idtYPrev: new Float64Array(this.totalBehIdt),
      idtYPrev2: new Float64Array(this.totalBehIdt),
      idtWasReset: new Uint8Array(this.totalBehIdt),
    };
    for (let bi = 0; bi < this.compiledBehaviorals.length; bi++) {
      const beh = this.compiledBehaviorals[bi]!;
      if (beh.expr.ddtCount === 0 && beh.expr.idtCount === 0) continue;
      const vv = fillBehavioralVarValues(beh, curX, this.index, bidx);
      initBehavioralExprState(beh.expr, vv, state, beh.ddtOffset, beh.idtOffset, time);
    }
    return state;
  }

  private initInductorCurrentsCache: Map<string, number> | undefined;

  /** Known inductor IC currents for UIC `init` mode (where inductors have no MNA branch row). */
  private getInitInductorCurrents(): Map<string, number> {
    if (this.initInductorCurrentsCache === undefined) {
      const m = new Map<string, number>();
      for (const e of this.inds) {
        m.set(e.name, this.ic.inductorCurrents.get(e.name) ?? e.params['ic'] ?? 0);
      }
      this.initInductorCurrentsCache = m;
    }
    return this.initInductorCurrentsCache;
  }

  /** @internal */ commitBehavioralTranState(
    state: BehavioralTranState,
    method: StepIntegrator,
    dt: number,
    dtPrev: number,
    time: number,
    curX: Float64Array,
    bidx: Map<string, number>,
  ): void {
    if (dt <= 0 || (this.totalBehDdt === 0 && this.totalBehIdt === 0)) return;
    const ic = stepIntegratorCoeffs(method, dt, dtPrev);
    const ddtIc = stepIntegratorCoeffs(method === 'be' || dtPrev <= 0 ? 'be' : 'gear', dt, dtPrev);
    const ctx = this.behCtxScratch;
    ctx.time = time;
    ctx.dt = dt;
    ctx.a0 = ic.a0;
    ctx.a1 = ic.a1;
    ctx.a2 = ic.a2;
    ctx.b1 = ic.b1;
    ctx.ddtA0 = ddtIc.a0;
    ctx.ddtA1 = ddtIc.a1;
    ctx.ddtA2 = ddtIc.a2;
    ctx.state = state;
    for (let bi = 0; bi < this.compiledBehaviorals.length; bi++) {
      const beh = this.compiledBehaviorals[bi]!;
      if (beh.expr.ddtCount === 0 && beh.expr.idtCount === 0) continue;
      const vv = fillBehavioralVarValues(beh, curX, this.index, bidx);
      ctx.ddtOffset = beh.ddtOffset;
      ctx.idtOffset = beh.idtOffset;
      commitBehavioralExprState(beh.expr, vv, ctx);
    }
  }

  /** @internal */ stampNonlinearDense(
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
    curX?: Float64Array,
    bidx?: Map<string, number>,
    prevVb?: Float64Array,
    prevVm?: Float64Array,
    method: StepIntegrator = 'be',
    capState?: NonlinearCapState,
    vj?: Float64Array,
    dtPrev = 0,
    time = 0,
    behState?: BehavioralTranState,
  ): void {
    const ic = stepIntegratorCoeffs(method, dt, dtPrev);
    const { a0: alpha, a1, a2, b1 } = ic;
    const diodes = this.compiledDiodes;
    for (let d = 0; d < diodes.length; d++) {
      const dev = diodes[d]!;
      const vdi = vd[d]!;
      const nvt = dev.nvt;
      const arg = vdi / nvt;
      let ex: number;
      let dex: number;
      if (arg > 80) {
        ex = EXP_80 * (1 + arg - 80);
        dex = EXP_80;
      } else if (arg < -80) {
        ex = EXP_M80;
        dex = EXP_M80;
      } else {
        ex = Math.exp(arg);
        dex = ex;
      }
      const idFwd = dev.isat * (ex - 1);
      const gdFwd = (dev.isat / nvt) * dex;
      let idd = idFwd + 1e-12 * vdi;
      let gd = gdFwd + 1e-12;
      if (dev.bv > 0) {
        const bvArg = -(vdi + dev.bv) / nvt;
        let ebv: number;
        let debv: number;
        if (bvArg > 60) {
          ebv = EXP_60 * (1 + bvArg - 60);
          debv = EXP_60;
        } else if (bvArg < -60) {
          ebv = EXP_M60;
          debv = 0;
        } else {
          ebv = Math.exp(bvArg);
          debv = ebv;
        }
        idd -= dev.ibv * ebv;
        gd += (dev.ibv / nvt) * debv;
      }
      if (dt > 0 && dev.hasCap && (capState !== undefined || prevVd !== undefined)) {
        const nowQC = diodeChargeAndCap(dev, vdi, idFwd, gdFwd);
        let qPrev: number;
        let qPrev2 = 0;
        let iPrev: number;
        if (capState !== undefined) {
          qPrev = capState.dQPrev[d]!;
          qPrev2 = capState.dQPrev2[d]!;
          iPrev = b1 * capState.dIPrev[d]!;
        } else {
          const vPrev = prevVd![d]!;
          const pArg = vPrev / nvt;
          const pEx = pArg > 80 ? EXP_80 * (1 + pArg - 80) : pArg < -80 ? EXP_M80 : Math.exp(pArg);
          qPrev = diodeChargeAndCap(dev, vPrev, dev.isat * (pEx - 1), 0).q;
          iPrev = 0;
        }
        idd += alpha * nowQC.q - (a1 * qPrev - a2 * qPrev2 + iPrev);
        gd += alpha * nowQC.cap;
      }
      const a = dev.a;
      const c = dev.c;
      const ieq = idd - gd * vdi;
      if (a >= 0) {
        const aOff = a * size;
        A[aOff + a]! += gd;
        z[a]! -= ieq;
        if (c >= 0) {
          const cOff = c * size;
          A[cOff + c]! += gd;
          z[c]! += ieq;
          A[aOff + c]! -= gd;
          A[cOff + a]! -= gd;
        }
      } else if (c >= 0) {
        A[c * size + c]! += gd;
        z[c]! += ieq;
      }
    }

    const bjts = this.compiledBjts;
    for (let q = 0; q < bjts.length; q++) {
      const dev = bjts[q]!;
      const vbe = vb[2 * q]!;
      const vbc = vb[2 * q + 1]!;
      const gp = evalBjtGummelPoon(dev, vbe, vbc);
      let gbe = gp.gbe;
      let gbc = gp.gbc;
      const gm = gp.gm;
      const gmr = gp.gmr;
      let gCapBeBc = 0;
      const pol = dev.pol;
      let ieqBe = pol * (gp.ibe - gbe * vbe);
      let ieqBc = pol * (gp.ibc - gbc * vbc);
      const ieqCe = pol * (gp.iCe - gm * vbe + gmr * vbc);
      if (dt > 0 && dev.hasCap && (capState !== undefined || prevVb !== undefined)) {
        const nowQC = bjtChargeAndCap(
          dev, vbe, vbc, gp.ifwd, gp.irev, gp.gmfRaw, gp.gmrRaw,
        );
        let qbePrev: number;
        let qbcPrev: number;
        let qbePrev2 = 0;
        let qbcPrev2 = 0;
        let ibePrev: number;
        let ibcPrev: number;
        if (capState !== undefined) {
          qbePrev = capState.bQbePrev[q]!;
          qbcPrev = capState.bQbcPrev[q]!;
          qbePrev2 = capState.bQbePrev2[q]!;
          qbcPrev2 = capState.bQbcPrev2[q]!;
          ibePrev = b1 * capState.bIbePrev[q]!;
          ibcPrev = b1 * capState.bIbcPrev[q]!;
        } else {
          const pVbe = prevVb![2 * q]!;
          const pVbc = prevVb![2 * q + 1]!;
          const prevQC = bjtChargeAndCap(
            dev, pVbe, pVbc, dev.isat * (expLin(pVbe / dev.vtf, 50) - 1), dev.isat * (expLin(pVbc / dev.vtr, 50) - 1), 0, 0,
          );
          qbePrev = prevQC.qbe;
          qbcPrev = prevQC.qbc;
          ibePrev = 0;
          ibcPrev = 0;
        }
        const gCapBe = alpha * nowQC.cbe;
        gCapBeBc = alpha * nowQC.cbeBc;
        const iCapBe = alpha * nowQC.qbe - (a1 * qbePrev - a2 * qbePrev2 + ibePrev);
        const gCapBc = alpha * nowQC.cbc;
        const iCapBc = alpha * nowQC.qbc - (a1 * qbcPrev - a2 * qbcPrev2 + ibcPrev);
        gbe += gCapBe;
        gbc += gCapBc;
        ieqBe += pol * (iCapBe - gCapBe * vbe - gCapBeBc * vbc);
        ieqBc += pol * (iCapBc - gCapBc * vbc);
      }

      const c = dev.c;
      const b = dev.b;
      const e = dev.e;
      const gmNet = gm - gmr;
      if (b >= 0) {
        const bOff = b * size;
        A[bOff + b]! += gbe + gbc + gCapBeBc;
        z[b]! -= ieqBe + ieqBc;
        if (e >= 0) A[bOff + e]! -= gbe;
        if (c >= 0) A[bOff + c]! -= gbc + gCapBeBc;
      }
      if (e >= 0) {
        const eOff = e * size;
        A[eOff + e]! += gbe + gm;
        z[e]! += ieqBe + ieqCe;
        if (b >= 0) A[eOff + b]! -= gbe + gmNet + gCapBeBc;
        if (c >= 0) A[eOff + c]! += gCapBeBc - gmr;
      }
      if (c >= 0) {
        const cOff = c * size;
        A[cOff + c]! += gbc + gmr;
        z[c]! += ieqBc - ieqCe;
        if (b >= 0) A[cOff + b]! += gmNet - gbc;
        if (e >= 0) A[cOff + e]! -= gm;
      }
    }

    const mos = this.compiledMos;
    for (let m = 0; m < mos.length; m++) {
      const dev = mos[m]!;
      const baseM = 5 * m;
      const vgs = vm[baseM]!;
      const vds = vm[baseM + 1]!;
      const vsb = vm[baseM + 2]!;
      const vbd = vm[baseM + 3]!;
      const vbs = vm[baseM + 4]!;
      const { idd, gm, gds, gmb } = evalMosLevel1(dev, vgs, vds, vsb);
      const d = dev.d;
      const g = dev.g;
      const s = dev.s;
      const b = dev.b;
      const ieq = dev.pol * (idd - gm * vgs - gds * vds + gmb * vsb);
      const gSum = gm + gds + gmb;
      const dOff = d >= 0 ? d * size : -1;
      const sOff = s >= 0 ? s * size : -1;
      const bOff = b >= 0 ? b * size : -1;
      if (d >= 0) {
        z[d]! -= ieq;
        A[dOff + d]! += gds;
        if (g >= 0) A[dOff + g]! += gm;
        if (b >= 0) A[dOff + b]! += gmb;
        if (s >= 0) A[dOff + s]! -= gSum;
      }
      if (s >= 0) {
        z[s]! += ieq;
        A[sOff + s]! += gSum;
        if (g >= 0) A[sOff + g]! -= gm;
        if (b >= 0) A[sOff + b]! -= gmb;
        if (d >= 0) A[sOff + d]! -= gds;
      }
      // Intrinsic Drain-Bulk and Source-Bulk body diodes (SPICE3 Level-1)
      if (dev.isat > 0) {
        const vtM = dev.vt;
        if (b !== d) {
          const argBd = vbd / vtM;
          let exBd: number;
          let gbd: number;
          if (argBd > 80) {
            exBd = EXP_80 * (1 + argBd - 80);
            gbd = (dev.isat / vtM) * EXP_80 + 1e-12;
          } else if (argBd < -80) {
            exBd = EXP_M80;
            gbd = 1e-12;
          } else {
            exBd = Math.exp(argBd);
            gbd = (dev.isat / vtM) * exBd + 1e-12;
          }
          const ibd = dev.isat * (exBd - 1) + 1e-12 * vbd;
          const ieqBd = dev.pol * (ibd - gbd * vbd);
          if (b >= 0) {
            A[bOff + b]! += gbd;
            if (d >= 0) A[bOff + d]! -= gbd;
            z[b]! -= ieqBd;
          }
          if (d >= 0) {
            A[dOff + d]! += gbd;
            if (b >= 0) A[dOff + b]! -= gbd;
            z[d]! += ieqBd;
          }
        }
        if (b !== s) {
          const argBs = vbs / vtM;
          let exBs: number;
          let gbs: number;
          if (argBs > 80) {
            exBs = EXP_80 * (1 + argBs - 80);
            gbs = (dev.isat / vtM) * EXP_80 + 1e-12;
          } else if (argBs < -80) {
            exBs = EXP_M80;
            gbs = 1e-12;
          } else {
            exBs = Math.exp(argBs);
            gbs = (dev.isat / vtM) * exBs + 1e-12;
          }
          const ibs = dev.isat * (exBs - 1) + 1e-12 * vbs;
          const ieqBs = dev.pol * (ibs - gbs * vbs);
          if (b >= 0) {
            A[bOff + b]! += gbs;
            if (s >= 0) A[bOff + s]! -= gbs;
            z[b]! -= ieqBs;
          }
          if (s >= 0) {
            A[sOff + s]! += gbs;
            if (b >= 0) A[sOff + b]! -= gbs;
            z[s]! += ieqBs;
          }
        }
      }
      // SPICE3 Level-1 Meyer gate + bulk junction dynamic capacitances
      if (dt > 0 && prevVm !== undefined && dev.hasCap) {
        const pVgs = prevVm[baseM]!;
        const pVds = prevVm[baseM + 1]!;
        const pVsb = prevVm[baseM + 2]!;
        const pVbd = prevVm[baseM + 3]!;
        const pVbs = prevVm[baseM + 4]!;
        const nowC = evalMosCaps(dev, vgs, vds, vsb, vbd, vbs);
        const prevC = capState === undefined ? evalMosCaps(dev, pVgs, pVds, pVsb, pVbd, pVbs) : undefined;
        const stampPair = (p: number, qn: number, gVal: number, ieqVal: number): void => {
          if (gVal === 0 && ieqVal === 0) return;
          if (p >= 0) { A[p * size + p]! += gVal; z[p]! -= ieqVal; }
          if (qn >= 0) { A[qn * size + qn]! += gVal; z[qn]! += ieqVal; }
          if (p >= 0 && qn >= 0) { A[p * size + qn]! -= gVal; A[qn * size + p]! -= gVal; }
        };
        const cgsPrev = capState !== undefined ? capState.mCgsPrev[m]! : prevC!.cgs;
        const cgsEff = 0.5 * (nowC.cgs + cgsPrev);
        if (cgsEff > 0) {
          const gGs = cgsEff * alpha;
          const vGsPrev = capState !== undefined ? capState.mVgsPrev[m]! : dev.pol * pVgs;
          const dqGsPrev = capState !== undefined ? capState.mDqGsPrev[m]! : 0;
          stampPair(g, s, gGs, -gGs * vGsPrev - a2 * dqGsPrev - (capState !== undefined ? b1 * capState.mIgsPrev[m]! : 0));
        }
        if (dev.isVdmos) {
          if (nowC.cgd > 0 || dev.cgdmax > 0 || dev.cgdmin > 0) {
            const gGd = nowC.cgd * alpha;
            const qGdPrev = capState !== undefined ? capState.mQgdPrev[m]! : prevC!.qgd;
            const qGdPrev2 = capState !== undefined ? capState.mQgdPrev2[m]! : qGdPrev;
            const iGdCap = alpha * nowC.qgd - (a1 * qGdPrev - a2 * qGdPrev2 + (capState !== undefined ? b1 * dev.pol * capState.mIgdPrev[m]! : 0));
            stampPair(g, d, gGd, dev.pol * (iGdCap - gGd * (vgs - vds)));
          }
        } else {
          const cgdPrev = capState !== undefined ? capState.mCgdPrev[m]! : prevC!.cgd;
          const cgdEff = 0.5 * (nowC.cgd + cgdPrev);
          if (cgdEff > 0) {
            const gGd = cgdEff * alpha;
            const vGdPrev = capState !== undefined ? capState.mVgdPrev[m]! : dev.pol * (pVgs - pVds);
            const dqGdPrev = capState !== undefined ? capState.mDqGdPrev[m]! : 0;
            stampPair(g, d, gGd, -gGd * vGdPrev - a2 * dqGdPrev - (capState !== undefined ? b1 * capState.mIgdPrev[m]! : 0));
          }
        }
        const cgbPrev = capState !== undefined ? capState.mCgbPrev[m]! : prevC!.cgb;
        const cgbEff = 0.5 * (nowC.cgb + cgbPrev);
        if (cgbEff > 0) {
          const gGb = cgbEff * alpha;
          const vGbPrev = capState !== undefined ? capState.mVgbPrev[m]! : dev.pol * (pVgs - pVbs);
          const dqGbPrev = capState !== undefined ? capState.mDqGbPrev[m]! : 0;
          stampPair(g, b, gGb, -gGb * vGbPrev - a2 * dqGbPrev - (capState !== undefined ? b1 * capState.mIgbPrev[m]! : 0));
        }
        if (nowC.cbd > 0 || dev.czbd > 0) {
          const gBdCap = nowC.cbd * alpha;
          const qBdPrev = capState !== undefined ? capState.mQbdPrev[m]! : prevC!.qbd;
          const qBdPrev2 = capState !== undefined ? capState.mQbdPrev2[m]! : qBdPrev;
          const iBdCap = alpha * nowC.qbd - (a1 * qBdPrev - a2 * qBdPrev2 + (capState !== undefined ? b1 * capState.mIbdPrev[m]! : 0));
          stampPair(b, d, gBdCap, dev.pol * (iBdCap - gBdCap * vbd));
        }
        if (nowC.cbs > 0 || dev.czbs > 0) {
          const gBsCap = nowC.cbs * alpha;
          const qBsPrev = capState !== undefined ? capState.mQbsPrev[m]! : prevC!.qbs;
          const qBsPrev2 = capState !== undefined ? capState.mQbsPrev2[m]! : qBsPrev;
          const iBsCap = alpha * nowC.qbs - (a1 * qBsPrev - a2 * qBsPrev2 + (capState !== undefined ? b1 * capState.mIbsPrev[m]! : 0));
          stampPair(b, s, gBsCap, dev.pol * (iBsCap - gBsCap * vbs));
        }
      }
    }

    if (this.compiledJfets.length > 0 && (vj !== undefined || curX !== undefined)) {
      for (let ji = 0; ji < this.compiledJfets.length; ji++) {
        const dev = this.compiledJfets[ji]!;
        let vgs: number;
        let vgd: number;
        let vds: number;
        if (vj !== undefined) {
          vgs = dev.pol * vj[2 * ji]!;
          vgd = dev.pol * vj[2 * ji + 1]!;
          vds = vgs - vgd;
        } else {
          const vdVal = dev.d >= 0 ? curX![dev.d]! : 0;
          const vgVal = dev.g >= 0 ? curX![dev.g]! : 0;
          const vsVal = dev.s >= 0 ? curX![dev.s]! : 0;
          vgs = vgVal - vsVal;
          vds = vdVal - vsVal;
          vgd = vgVal - vdVal;
        }
        const { id, gm, gds, igs, ggs, igd, ggd } = evalJfetOrMesfet(dev, vgs, vds);
        const { d, g, s } = dev;
        const ieqCh = dev.pol * id - gm * vgs - gds * vds;
        if (d >= 0) {
          z[d]! -= ieqCh;
          A[d * size + d]! += gds;
          if (g >= 0) A[d * size + g]! += gm;
          if (s >= 0) A[d * size + s]! -= gm + gds;
        }
        if (s >= 0) {
          z[s]! += ieqCh;
          A[s * size + s]! += gm + gds;
          if (g >= 0) A[s * size + g]! -= gm;
          if (d >= 0) A[s * size + d]! -= gds;
        }
        const ieqGs = dev.pol * igs - ggs * vgs;
        if (g >= 0) { A[g * size + g]! += ggs; z[g]! -= ieqGs; }
        if (s >= 0) { A[s * size + s]! += ggs; z[s]! += ieqGs; }
        if (g >= 0 && s >= 0) { A[g * size + s]! -= ggs; A[s * size + g]! -= ggs; }
        const ieqGd = dev.pol * igd - ggd * vgd;
        if (g >= 0) { A[g * size + g]! += ggd; z[g]! -= ieqGd; }
        if (d >= 0) { A[d * size + d]! += ggd; z[d]! += ieqGd; }
        if (g >= 0 && d >= 0) { A[g * size + d]! -= ggd; A[d * size + g]! -= ggd; }
        if (dt > 0 && dev.hasCap && capState !== undefined) {
          const nowC = evalJfetCaps(dev, vgs, vds);
          if (nowC.cgs > 0 || dev.cgs > 0) {
            const gGsCap = nowC.cgs * alpha;
            const iGsCap = alpha * nowC.qgs - (a1 * capState.jQgsPrev[ji]! - a2 * capState.jQgsPrev2[ji]! + b1 * capState.jIgsPrev[ji]!);
            const ieqGsCap = dev.pol * iGsCap - gGsCap * vgs;
            if (g >= 0) { A[g * size + g]! += gGsCap; z[g]! -= ieqGsCap; }
            if (s >= 0) { A[s * size + s]! += gGsCap; z[s]! += ieqGsCap; }
            if (g >= 0 && s >= 0) { A[g * size + s]! -= gGsCap; A[s * size + g]! -= gGsCap; }
          }
          if (nowC.cgd > 0 || dev.cgd > 0) {
            const gGdCap = nowC.cgd * alpha;
            const iGdCap = alpha * nowC.qgd - (a1 * capState.jQgdPrev[ji]! - a2 * capState.jQgdPrev2[ji]! + b1 * capState.jIgdPrev[ji]!);
            const ieqGdCap = dev.pol * iGdCap - gGdCap * vgd;
            if (g >= 0) { A[g * size + g]! += gGdCap; z[g]! -= ieqGdCap; }
            if (d >= 0) { A[d * size + d]! += gGdCap; z[d]! += ieqGdCap; }
            if (g >= 0 && d >= 0) { A[g * size + d]! -= gGdCap; A[d * size + g]! -= gGdCap; }
          }
        }
      }
    }

    if (this.compiledSwitches.length > 0 && curX) {
      for (let si = 0; si < this.compiledSwitches.length; si++) {
        const sw = this.compiledSwitches[si]!;
        let ctrl = 0;
        let ctrlBranch = -1;
        if (sw.kind === 'S') {
          ctrl = (sw.ca >= 0 ? curX[sw.ca]! : 0) - (sw.cb >= 0 ? curX[sw.cb]! : 0);
        } else if (sw.ctrlSrc && bidx) {
          ctrlBranch = bidx.get(sw.ctrlSrc) ?? -1;
          ctrl = ctrlBranch >= 0 ? curX[ctrlBranch]! : 0;
        }
        const { g, dg } = evalSmoothSwitch(sw, ctrl);
        const va = sw.a >= 0 ? curX[sw.a]! : 0;
        const vbv = sw.b >= 0 ? curX[sw.b]! : 0;
        const vab = va - vbv;
        const gm = dg * vab;
        const a = sw.a;
        const b = sw.b;
        if (a >= 0) A[a * size + a]! += g;
        if (b >= 0) A[b * size + b]! += g;
        if (a >= 0 && b >= 0) {
          A[a * size + b]! -= g;
          A[b * size + a]! -= g;
        }
        if (gm !== 0) {
          const ieq = -gm * ctrl;
          if (sw.kind === 'S') {
            if (a >= 0) {
              if (sw.ca >= 0) A[a * size + sw.ca]! += gm;
              if (sw.cb >= 0) A[a * size + sw.cb]! -= gm;
              z[a]! -= ieq;
            }
            if (b >= 0) {
              if (sw.ca >= 0) A[b * size + sw.ca]! -= gm;
              if (sw.cb >= 0) A[b * size + sw.cb]! += gm;
              z[b]! += ieq;
            }
          } else if (ctrlBranch >= 0) {
            if (a >= 0) {
              A[a * size + ctrlBranch]! += gm;
              z[a]! -= ieq;
            }
            if (b >= 0) {
              A[b * size + ctrlBranch]! -= gm;
              z[b]! += ieq;
            }
          }
        }
      }
    }

    if (this.compiledBehaviorals.length > 0 && curX && bidx) {
      const behCtx = dt > 0 || time !== 0 ? this.behCtxScratch : undefined;
      if (behCtx !== undefined) {
        const ddtIc = dt > 0 ? stepIntegratorCoeffs(method === 'be' || dtPrev <= 0 ? 'be' : 'gear', dt, dtPrev) : undefined;
        behCtx.time = time;
        behCtx.dt = dt;
        behCtx.a0 = alpha;
        behCtx.a1 = a1;
        behCtx.a2 = a2;
        behCtx.b1 = b1;
        behCtx.ddtA0 = ddtIc !== undefined ? ddtIc.a0 : 0;
        behCtx.ddtA1 = ddtIc !== undefined ? ddtIc.a1 : 0;
        behCtx.ddtA2 = ddtIc !== undefined ? ddtIc.a2 : 0;
        behCtx.state = behState;
      }
      const initIndFallback =
        this.inds.length > 0 && bidx === this.bidxCache.get('init') ? this.getInitInductorCurrents() : undefined;
      for (let bi = 0; bi < this.compiledBehaviorals.length; bi++) {
        const beh = this.compiledBehaviorals[bi]!;
        const { val, partials } = evalBehavioralMna(beh, curX, this.index, bidx, behCtx, initIndFallback);
        let linSum = 0;
        for (const [col, deriv] of partials) linSum += deriv * (curX[col] ?? 0);
        const rhsEq = val - linSum;
        const a = beh.a;
        const b = beh.b;
        if (beh.kind === 'i') {
          if (a >= 0) {
            for (const [col, deriv] of partials) A[a * size + col]! += deriv;
            z[a]! -= rhsEq;
          }
          if (b >= 0) {
            for (const [col, deriv] of partials) A[b * size + col]! -= deriv;
            z[b]! += rhsEq;
          }
        } else {
          const k = bidx.get(beh.e.name)!;
          if (a >= 0) {
            A[a * size + k]! += 1;
            A[k * size + a]! += 1;
          }
          if (b >= 0) {
            A[b * size + k]! -= 1;
            A[k * size + b]! -= 1;
          }
          for (const [col, deriv] of partials) A[k * size + col]! -= deriv;
          z[k]! += rhsEq;
        }
      }
    }

    if (gmin > 0) {
      for (let ni = 0; ni < n; ni++) A[ni * size + ni]! += gmin;
    }
  }

  /** Update nonlinear junction/terminal states with SPICE3 pnjlim/fetlim and return max |delta|. */
  /** @internal */ updateNonlinearState(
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
    const ms = this.mosSoa;
    const nm = ms.count;
    if (nm > 0) {
      const mD = ms.d;
      const mG = ms.g;
      const mS = ms.s;
      const mB = ms.b;
      const mPol = ms.pol;
      const mVto0 = ms.vto0;
      const mGamma = ms.gamma;
      const mVt = ms.vt;
      const mVcrit = ms.vcrit;
      const mHasBd = ms.hasBdDiode;
      const mHasBs = ms.hasBsDiode;
      const needSb = ms.hasAnyGamma || ms.hasAnyCap;
      const needCap = ms.hasAnyCap;
      for (let m = 0, baseM = 0; m < nm; m++, baseM += 5) {
        const sIdx = mS[m]!;
        const dIdx = mD[m]!;
        const gIdx = mG[m]!;
        const pol = mPol[m]!;
        const vsVal = sIdx >= 0 ? v[sIdx]! : 0;
        const vdVal = dIdx >= 0 ? v[dIdx]! : 0;
        const rawGs = pol * ((gIdx >= 0 ? v[gIdx]! : 0) - vsVal);
        const rawDs = pol * (vdVal - vsVal);
        const prevGs = curVm[baseM]!;
        const prevDs = curVm[baseM + 1]!;
        let limGs = Math.abs(rawGs - prevGs) <= 0.5 ? rawGs : fetlim(rawGs, prevGs, mVto0[m]!);
        let limDs = Math.abs(rawDs - prevDs) <= 2.0 ? rawDs : limitVds(rawDs, prevDs);
        if (conservativeBjt) {
          limGs = NativeCircuit.limit(limGs, prevGs, 0.25);
          limDs = NativeCircuit.limit(limDs, prevDs, 0.35);
        }
        nextVm[baseM] = limGs;
        nextVm[baseM + 1] = limDs;
        const d1 = Math.abs(limGs - prevGs);
        if (d1 > delta) delta = d1;
        const d2 = Math.abs(limDs - prevDs);
        if (d2 > delta) delta = d2;

        const hasBd = mHasBd[m] === 1;
        const hasBs = mHasBs[m] === 1;
        if (needSb || hasBd || hasBs) {
          const bIdx = mB[m]!;
          const vbVal = bIdx >= 0 ? v[bIdx]! : 0;
          if (needSb) {
            const rawSb = pol * (vsVal - vbVal);
            const prevSb = curVm[baseM + 2]!;
            const limSb = Math.abs(rawSb - prevSb) <= 1.0 ? rawSb : NativeCircuit.limit(rawSb, prevSb, 1.0);
            nextVm[baseM + 2] = limSb;
            if (mGamma[m]! > 0) {
              const d3 = Math.abs(limSb - prevSb);
              if (d3 > delta) delta = d3;
            }
          }
          if (hasBd || needCap) {
            const rawBd = pol * (vbVal - vdVal);
            const prevBd = curVm[baseM + 3]!;
            let limBd = hasBd
              ? (rawBd <= mVcrit[m]! || Math.abs(rawBd - prevBd) <= 2 * mVt[m]! ? rawBd : pnjlim(rawBd, prevBd, mVt[m]!, mVcrit[m]!))
              : rawBd;
            if (conservativeBjt) limBd = NativeCircuit.limit(limBd, prevBd, 0.2);
            nextVm[baseM + 3] = limBd;
            if (hasBd) {
              const d4 = Math.abs(limBd - prevBd);
              if (d4 > delta) delta = d4;
            }
          }
          if (hasBs || needCap) {
            const rawBs = pol * (vbVal - vsVal);
            const prevBs = curVm[baseM + 4]!;
            let limBs = hasBs
              ? (rawBs <= mVcrit[m]! || Math.abs(rawBs - prevBs) <= 2 * mVt[m]! ? rawBs : pnjlim(rawBs, prevBs, mVt[m]!, mVcrit[m]!))
              : rawBs;
            if (conservativeBjt) limBs = NativeCircuit.limit(limBs, prevBs, 0.2);
            nextVm[baseM + 4] = limBs;
            if (hasBs) {
              const d5 = Math.abs(limBs - prevBs);
              if (d5 > delta) delta = d5;
            }
          }
        }
      }
    }
    return delta;
  }

  /** Initialize JFET/MESFET polarity-normalized gate-junction states [vgsPol, vgdPol] from node voltages. */
  /** @internal */ initJfetState(v: Float64Array, outVj: Float64Array): void {
    const jfets = this.compiledJfets;
    for (let ji = 0; ji < jfets.length; ji++) {
      const dev = jfets[ji]!;
      const vdVal = dev.d >= 0 ? v[dev.d]! : 0;
      const vgVal = dev.g >= 0 ? v[dev.g]! : 0;
      const vsVal = dev.s >= 0 ? v[dev.s]! : 0;
      outVj[2 * ji] = dev.pol * (vgVal - vsVal);
      outVj[2 * ji + 1] = dev.pol * (vgVal - vdVal);
    }
  }

  /** Update JFET/MESFET gate-junction states with SPICE3f5 pnjlim and return max |delta|. */
  /** @internal */ updateJfetState(
    v: Float64Array,
    curVj: Float64Array,
    nextVj: Float64Array,
    conservative = false,
  ): number {
    let delta = 0;
    const jfets = this.compiledJfets;
    for (let ji = 0; ji < jfets.length; ji++) {
      const dev = jfets[ji]!;
      const vdVal = dev.d >= 0 ? v[dev.d]! : 0;
      const vgVal = dev.g >= 0 ? v[dev.g]! : 0;
      const vsVal = dev.s >= 0 ? v[dev.s]! : 0;
      const rawGs = dev.pol * (vgVal - vsVal);
      const rawGd = dev.pol * (vgVal - vdVal);
      const prevGs = curVj[2 * ji]!;
      const prevGd = curVj[2 * ji + 1]!;
      let limGs = pnjlim(rawGs, prevGs, dev.nvt, dev.vcrit);
      let limGd = pnjlim(rawGd, prevGd, dev.nvt, dev.vcrit);
      if (conservative) {
        limGs = NativeCircuit.limit(limGs, prevGs, 0.2);
        limGd = NativeCircuit.limit(limGd, prevGd, 0.2);
      }
      nextVj[2 * ji] = limGs;
      nextVj[2 * ji + 1] = limGd;
      const d1 = Math.max(Math.abs(limGs - prevGs), Math.abs(rawGs - limGs));
      const d2 = Math.max(Math.abs(limGd - prevGd), Math.abs(rawGd - limGd));
      if (d1 > delta) delta = d1;
      if (d2 > delta) delta = d2;
    }
    return delta;
  }

  // ---- real assembly (DC / transient) -------------------------------------

  /** @internal */ assembleReal(
    mode: 'dc' | 'tran' | 'init',
    o: {
      dt?: number;
      dtPrev?: number;
      method?: StepIntegrator;
      stateV?: Float64Array;
      stateI?: Float64Array;
      stateVPrev2?: Float64Array;
      stateIPrev2?: Float64Array;
      stateIc?: Float64Array;
      stateVl?: Float64Array;
      vd?: Float64Array;
      prevVd?: Float64Array;
      vb?: Float64Array;
      prevVb?: Float64Array;
      vm?: Float64Array;
      prevVm?: Float64Array;
      vj?: Float64Array;
      sourceOverride?: SourceOverride;
      time?: number;
      /** Optional diagonal conductance to ground (used by Gmin stepping). */
      gmin?: number;
      /** Optional independent-source scale factor in [0, 1] (used by Source stepping). */
      sourceScale?: number;
      /** Optional tiny DC series resistance on inductors to regularize parallel inductor loops. */
      indRser?: number;
      /** Current full MNA state vector (for S/W switches and behavioral E/G/B). */
      curX?: Float64Array;
      /** Optional persistent nonlinear cap state for TRAP/BE integration. */
      capState?: NonlinearCapState;
      /** Optional persistent behavioral ddt/idt state for transient integration. */
      behState?: BehavioralTranState;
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
    const tranIc = mode === 'tran' ? stepIntegratorCoeffs(method, dt, o.dtPrev ?? 0) : undefined;
    const stateV = o.stateV;
    const stateI = o.stateI;
    const stateVPrev2 = o.stateVPrev2;
    const stateIPrev2 = o.stateIPrev2;

    for (const e of this.elements) {
      if (e.kind === 'D' || e.kind === 'Q' || e.kind === 'M' || e.kind === 'S' || e.kind === 'W' || e.kind === 'B' || e.behavioral !== undefined) continue;
      const [i, j] = e.nodes as [string, string];
      switch (e.kind) {
        case 'R':
          g(i, j, 1 / (e.value === 0 ? 1e-6 : e.value));
          break;
        case 'I': {
          const ovI = getSourceOverride(o.sourceOverride, e.name);
          const rawI = ovI !== undefined
            ? ovI
            : mode === 'dc' && !this.tranDcInit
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
            const { a0, a1, a2, b1 } = tranIc!;
            const vprev = (stateV ? this.nodeVoltage(stateV, i) : 0) - (stateV ? this.nodeVoltage(stateV, j) : 0);
            const vprev2 = a2 !== 0 && stateVPrev2
              ? this.nodeVoltage(stateVPrev2, i) - this.nodeVoltage(stateVPrev2, j)
              : 0;
            const iprev = b1 !== 0 ? (o.stateIc?.[this.capIdx.get(e)!] ?? 0) : 0;
            g(i, j, a0 * e.value);
            cur(i, j, -(e.value * (a1 * vprev - a2 * vprev2) + b1 * iprev));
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
          } else {
            const { a0, a1, a2, b1 } = tranIc!;
            const iprev = stateI?.[k - n] ?? 0;
            const iprev2 = a2 !== 0 && stateIPrev2 ? (stateIPrev2[k - n] ?? 0) : 0;
            const vprev = b1 !== 0 ? (o.stateVl?.[this.indIdx.get(e)!] ?? 0) : 0;
            branch(i, j, k, -(e.value * (a1 * iprev - a2 * iprev2) + b1 * vprev));
            A.add(k, k, -a0 * e.value);
          }
          break;
        }
        case 'V': {
          const k = bidx.get(e.name)!;
          const ovV = getSourceOverride(o.sourceOverride, e.name);
          const rawV = ovV !== undefined
            ? ovV
            : mode === 'dc' && !this.tranDcInit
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

    if (mode === 'tran' && this.compiledCouplings.length > 0) {
      const { a0, a1, a2 } = tranIc!;
      for (const cp of this.compiledCouplings) {
        const k1 = bidx.get(cp.l1Name);
        const k2 = bidx.get(cp.l2Name);
        if (k1 === undefined || k2 === undefined) continue;
        A.add(k1, k2, -cp.m * a0);
        A.add(k2, k1, -cp.m * a0);
        if (stateI) {
          const i1Prev = stateI[k1 - n] ?? 0;
          const i2Prev = stateI[k2 - n] ?? 0;
          const i1Prev2 = a2 !== 0 && stateIPrev2 ? (stateIPrev2[k1 - n] ?? 0) : 0;
          const i2Prev2 = a2 !== 0 && stateIPrev2 ? (stateIPrev2[k2 - n] ?? 0) : 0;
          z[k1]! += -cp.m * (a1 * i2Prev - a2 * i2Prev2);
          z[k2]! += -cp.m * (a1 * i1Prev - a2 * i1Prev2);
        }
      }
    }
    if (this.compiledTlines.length > 0) {
      for (const tl of this.compiledTlines) {
        const k1 = bidx.get(tl.b1Name);
        const k2 = bidx.get(tl.b2Name);
        if (k1 === undefined || k2 === undefined) continue;
        if (tl.n1p >= 0) A.add(tl.n1p, k1, 1);
        if (tl.n1m >= 0) A.add(tl.n1m, k1, -1);
        if (tl.n2p >= 0) A.add(tl.n2p, k2, 1);
        if (tl.n2m >= 0) A.add(tl.n2m, k2, -1);
        if (mode === 'dc' || mode === 'init') {
          if (tl.n1p >= 0) A.add(k1, tl.n1p, 1);
          if (tl.n1m >= 0) A.add(k1, tl.n1m, -1);
          if (tl.n2p >= 0) A.add(k1, tl.n2p, -1);
          if (tl.n2m >= 0) A.add(k1, tl.n2m, 1);
          A.add(k2, k1, 1);
          A.add(k2, k2, 1);
        } else {
          if (tl.n1p >= 0) A.add(k1, tl.n1p, 1);
          if (tl.n1m >= 0) A.add(k1, tl.n1m, -1);
          A.add(k1, k1, -tl.z0);
          if (tl.n2p >= 0) A.add(k2, tl.n2p, 1);
          if (tl.n2m >= 0) A.add(k2, tl.n2m, -1);
          A.add(k2, k2, -tl.z0);
          const delayed = interpTlineHistory(tl, (o.time ?? 0) - tl.td);
          z[k1]! += delayed.v2 + tl.z0 * delayed.i2;
          z[k2]! += delayed.v1 + tl.z0 * delayed.i1;
        }
      }
    }

    // Nonlinear devices (linearized around the state passed in).
    if (mode === 'dc' || mode === 'tran' || mode === 'init') {
      const dtTran = mode === 'tran' ? (o.dt ?? 0) : 0;
      const tranMethod: StepIntegrator = o.method ?? 'be';
      const tranIc = dtTran > 0 ? stepIntegratorCoeffs(tranMethod, dtTran, o.dtPrev ?? 0) : { a0: 0, a1: 0, a2: 0, b1: 0 };
      const { a0: alphaCap, a1: capA1, a2: capA2, b1: capB1 } = tranIc;
      const capState = o.capState;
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
          const bvArg = -(vdi + dev.bv) / nvt;
          let ebv: number;
          let debv: number;
          if (bvArg > 60) {
            const e60 = Math.exp(60);
            ebv = e60 * (1 + bvArg - 60);
            debv = e60;
          } else if (bvArg < -60) {
            ebv = Math.exp(-60);
            debv = 0;
          } else {
            ebv = Math.exp(bvArg);
            debv = ebv;
          }
          idd -= dev.ibv * ebv;
          gd += (dev.ibv / nvt) * debv;
        }
        if (dtTran > 0 && dev.hasCap && (capState !== undefined || o.prevVd !== undefined)) {
          const nowQC = diodeChargeAndCap(dev, vdi, idFwd, gdFwd);
          let qPrev: number;
          let qPrev2: number;
          let iPrev: number;
          if (capState !== undefined) {
            qPrev = capState.dQPrev[d]!;
            qPrev2 = capState.dQPrev2[d]!;
            iPrev = capB1 * capState.dIPrev[d]!;
          } else {
            const vPrev = o.prevVd![d]!;
            const pArg = vPrev / nvt;
            const pEx = pArg > 80 ? Math.exp(80) * (1 + pArg - 80) : pArg < -80 ? Math.exp(-80) : Math.exp(pArg);
            qPrev = diodeChargeAndCap(dev, vPrev, dev.isat * (pEx - 1), 0).q;
            qPrev2 = qPrev;
            iPrev = 0;
          }
          idd += alphaCap * nowQC.q - capA1 * qPrev + capA2 * qPrev2 - iPrev;
          gd += alphaCap * nowQC.cap;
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
        const gp = evalBjtGummelPoon(dev, vbe, vbc);
        let gbe = gp.gbe;
        let gbc = gp.gbc;
        const gm = gp.gm;
        const gmr = gp.gmr;
        const pol = dev.pol;
        let ieqBe = pol * (gp.ibe - gbe * vbe);
        let ieqBc = pol * (gp.ibc - gbc * vbc);
        if (dtTran > 0 && dev.hasCap && (capState !== undefined || o.prevVb !== undefined)) {
          const nowQC = bjtChargeAndCap(
            dev, vbe, vbc, gp.ifwd, gp.irev, gp.gmfRaw, gp.gmrRaw,
          );
          let qbePrev: number;
          let qbePrev2: number;
          let qbcPrev: number;
          let qbcPrev2: number;
          let ibePrev: number;
          let ibcPrev: number;
          if (capState !== undefined) {
            qbePrev = capState.bQbePrev[q]!;
            qbePrev2 = capState.bQbePrev2[q]!;
            qbcPrev = capState.bQbcPrev[q]!;
            qbcPrev2 = capState.bQbcPrev2[q]!;
            ibePrev = capB1 * capState.bIbePrev[q]!;
            ibcPrev = capB1 * capState.bIbcPrev[q]!;
          } else {
            const pVbe = o.prevVb![2 * q]!;
            const pVbc = o.prevVb![2 * q + 1]!;
            const pExb = Math.exp(Math.max(Math.min(pVbe / dev.vtf, 40), -50));
            const pExc = Math.exp(Math.max(Math.min(pVbc / dev.vtr, 40), -50));
            const prevQC = bjtChargeAndCap(
              dev, pVbe, pVbc, dev.isat * (pExb - 1), dev.isat * (pExc - 1), 0, 0,
            );
            qbePrev = prevQC.qbe;
            qbePrev2 = qbePrev;
            qbcPrev = prevQC.qbc;
            qbcPrev2 = qbcPrev;
            ibePrev = 0;
            ibcPrev = 0;
          }
          const gCapBe = alphaCap * nowQC.cbe;
          const iCapBe = alphaCap * nowQC.qbe - capA1 * qbePrev + capA2 * qbePrev2 - ibePrev;
          const gCapBc = alphaCap * nowQC.cbc;
          const iCapBc = alphaCap * nowQC.qbc - capA1 * qbcPrev + capA2 * qbcPrev2 - ibcPrev;
          gbe += gCapBe;
          gbc += gCapBc;
          ieqBe += pol * (iCapBe - gCapBe * vbe);
          ieqBc += pol * (iCapBc - gCapBc * vbc);
        }
        g(b, em, gbe);
        cur(b, em, ieqBe);
        g(b, c, gbc);
        cur(b, c, ieqBc);
        cur(c, em, pol * (gp.iCe - gm * vbe + gmr * vbc));
        vccs(c, em, b, em, gm);
        vccs(c, em, b, c, -gmr);
      }

      for (let m = 0; m < this.mosfets.length; m++) {
        const e = this.mosfets[m]!;
        const dev = this.compiledMos[m]!;
        const [d, gate, s, bulk] = e.nodes as [string, string, string, string];
        const baseM = 5 * m;
        const vgs = o.vm?.[baseM] ?? 0;
        const vds = o.vm?.[baseM + 1] ?? 0;
        const vsb = o.vm?.[baseM + 2] ?? 0;
        const vbd = o.vm?.[baseM + 3] ?? 0;
        const vbs = o.vm?.[baseM + 4] ?? 0;
        const { idd, gm, gds, gmb } = evalMosLevel1(dev, vgs, vds, vsb);
        cur(d, s, dev.pol * (idd - gm * vgs - gds * vds + gmb * vsb));
        vccs(d, s, gate, s, gm);
        vccs(d, s, d, s, gds);
        if (gmb !== 0) vccs(d, s, bulk, s, gmb);
        if (dev.isat > 0) {
          const vtM = dev.vt;
          if (dev.b !== dev.d) {
            const argBd = vbd / vtM;
            const exBd = argBd > 80 ? Math.exp(80) * (1 + argBd - 80) : argBd < -80 ? Math.exp(-80) : Math.exp(argBd);
            const gbd = (argBd > 80 ? (dev.isat / vtM) * Math.exp(80) : argBd < -80 ? 0 : (dev.isat / vtM) * exBd) + 1e-12;
            const ibd = dev.isat * (exBd - 1) + 1e-12 * vbd;
            g(bulk, d, gbd);
            cur(bulk, d, dev.pol * (ibd - gbd * vbd));
          }
          if (dev.b !== dev.s) {
            const argBs = vbs / vtM;
            const exBs = argBs > 80 ? Math.exp(80) * (1 + argBs - 80) : argBs < -80 ? Math.exp(-80) : Math.exp(argBs);
            const gbs = (argBs > 80 ? (dev.isat / vtM) * Math.exp(80) : argBs < -80 ? 0 : (dev.isat / vtM) * exBs) + 1e-12;
            const ibs = dev.isat * (exBs - 1) + 1e-12 * vbs;
            g(bulk, s, gbs);
            cur(bulk, s, dev.pol * (ibs - gbs * vbs));
          }
        }
        if (dtTran > 0 && o.prevVm !== undefined && dev.hasCap) {
          const pVgs = o.prevVm[baseM]!;
          const pVds = o.prevVm[baseM + 1]!;
          const pVsb = o.prevVm[baseM + 2]!;
          const pVbd = o.prevVm[baseM + 3]!;
          const pVbs = o.prevVm[baseM + 4]!;
          const nowC = evalMosCaps(dev, vgs, vds, vsb, vbd, vbs);
          const prevC = capState === undefined ? evalMosCaps(dev, pVgs, pVds, pVsb, pVbd, pVbs) : undefined;
          const cgsPrev = capState !== undefined ? capState.mCgsPrev[m]! : prevC!.cgs;
          const cgsEff = 0.5 * (nowC.cgs + cgsPrev);
          if (cgsEff > 0) {
            const gGs = cgsEff * alphaCap;
            const vgsP1 = capState !== undefined ? capState.mVgsPrev[m]! : dev.pol * pVgs;
            const dqGsPrev = capState !== undefined ? capState.mDqGsPrev[m]! : 0;
            g(gate, s, gGs);
            cur(gate, s, -gGs * vgsP1 - capA2 * dqGsPrev - (capState !== undefined ? capB1 * capState.mIgsPrev[m]! : 0));
          }
          if (dev.isVdmos) {
            if (nowC.cgd > 0 || dev.cgdmax > 0 || dev.cgdmin > 0) {
              const gGd = nowC.cgd * alphaCap;
              const qGdPrev = capState !== undefined ? capState.mQgdPrev[m]! : prevC!.qgd;
              const qGdPrev2 = capState !== undefined ? capState.mQgdPrev2[m]! : qGdPrev;
              const iGdCap = alphaCap * nowC.qgd - capA1 * qGdPrev + capA2 * qGdPrev2 - (capState !== undefined ? capB1 * dev.pol * capState.mIgdPrev[m]! : 0);
              g(gate, d, gGd);
              cur(gate, d, dev.pol * (iGdCap - gGd * (vgs - vds)));
            }
          } else {
            const cgdPrev = capState !== undefined ? capState.mCgdPrev[m]! : prevC!.cgd;
            const cgdEff = 0.5 * (nowC.cgd + cgdPrev);
            if (cgdEff > 0) {
              const gGd = cgdEff * alphaCap;
              const vgdP1 = capState !== undefined ? capState.mVgdPrev[m]! : dev.pol * (pVgs - pVds);
              const dqGdPrev = capState !== undefined ? capState.mDqGdPrev[m]! : 0;
              g(gate, d, gGd);
              cur(gate, d, -gGd * vgdP1 - capA2 * dqGdPrev - (capState !== undefined ? capB1 * capState.mIgdPrev[m]! : 0));
            }
          }
          const cgbPrev = capState !== undefined ? capState.mCgbPrev[m]! : prevC!.cgb;
          const cgbEff = 0.5 * (nowC.cgb + cgbPrev);
          if (cgbEff > 0) {
            const gGb = cgbEff * alphaCap;
            const vgbP1 = capState !== undefined ? capState.mVgbPrev[m]! : dev.pol * (pVgs - pVbs);
            const dqGbPrev = capState !== undefined ? capState.mDqGbPrev[m]! : 0;
            g(gate, bulk, gGb);
            cur(gate, bulk, -gGb * vgbP1 - capA2 * dqGbPrev - (capState !== undefined ? capB1 * capState.mIgbPrev[m]! : 0));
          }
          if (nowC.cbd > 0 || dev.czbd > 0) {
            const gBdCap = nowC.cbd * alphaCap;
            const qBdPrev = capState !== undefined ? capState.mQbdPrev[m]! : prevC!.qbd;
            const qBdPrev2 = capState !== undefined ? capState.mQbdPrev2[m]! : qBdPrev;
            const iBdCap = alphaCap * nowC.qbd - capA1 * qBdPrev + capA2 * qBdPrev2 - (capState !== undefined ? capB1 * capState.mIbdPrev[m]! : 0);
            g(bulk, d, gBdCap);
            cur(bulk, d, dev.pol * (iBdCap - gBdCap * vbd));
          }
          if (nowC.cbs > 0 || dev.czbs > 0) {
            const gBsCap = nowC.cbs * alphaCap;
            const qBsPrev = capState !== undefined ? capState.mQbsPrev[m]! : prevC!.qbs;
            const qBsPrev2 = capState !== undefined ? capState.mQbsPrev2[m]! : qBsPrev;
            const iBsCap = alphaCap * nowC.qbs - capA1 * qBsPrev + capA2 * qBsPrev2 - (capState !== undefined ? capB1 * capState.mIbsPrev[m]! : 0);
            g(bulk, s, gBsCap);
            cur(bulk, s, dev.pol * (iBsCap - gBsCap * vbs));
          }
        }
      }
      const curX = o.curX ?? new Float64Array(size);
      const vjArr = o.vj;
      for (let ji = 0; ji < this.compiledJfets.length; ji++) {
        const dev = this.compiledJfets[ji]!;
        let vgs: number;
        let vgd: number;
        let vds: number;
        if (vjArr !== undefined) {
          vgs = dev.pol * vjArr[2 * ji]!;
          vgd = dev.pol * vjArr[2 * ji + 1]!;
          vds = vgs - vgd;
        } else {
          const vdVal = dev.d >= 0 ? curX[dev.d]! : 0;
          const vgVal = dev.g >= 0 ? curX[dev.g]! : 0;
          const vsVal = dev.s >= 0 ? curX[dev.s]! : 0;
          vgs = vgVal - vsVal;
          vds = vdVal - vsVal;
          vgd = vgVal - vdVal;
        }
        const { id, gm, gds, igs, ggs, igd, ggd } = evalJfetOrMesfet(dev, vgs, vds);
        const { d, g: gn, s: sn } = dev;
        const ieqCh = dev.pol * id - gm * vgs - gds * vds;
        if (d >= 0) {
          z[d]! -= ieqCh;
          A.add(d, d, gds);
          if (gn >= 0) A.add(d, gn, gm);
          if (sn >= 0) A.add(d, sn, -(gm + gds));
        }
        if (sn >= 0) {
          z[sn]! += ieqCh;
          A.add(sn, sn, gm + gds);
          if (gn >= 0) A.add(sn, gn, -gm);
          if (d >= 0) A.add(sn, d, -gds);
        }
        const ieqGs = dev.pol * igs - ggs * vgs;
        if (gn >= 0) { A.add(gn, gn, ggs); z[gn]! -= ieqGs; }
        if (sn >= 0) { A.add(sn, sn, ggs); z[sn]! += ieqGs; }
        if (gn >= 0 && sn >= 0) { A.add(gn, sn, -ggs); A.add(sn, gn, -ggs); }
        const ieqGd = dev.pol * igd - ggd * vgd;
        if (gn >= 0) { A.add(gn, gn, ggd); z[gn]! -= ieqGd; }
        if (d >= 0) { A.add(d, d, ggd); z[d]! += ieqGd; }
        if (gn >= 0 && d >= 0) { A.add(gn, d, -ggd); A.add(d, gn, -ggd); }
        if (dt > 0 && dev.hasCap && capState !== undefined) {
          const nowC = evalJfetCaps(dev, vgs, vds);
          if (nowC.cgs > 0 || dev.cgs > 0) {
            const gGsCap = nowC.cgs * alphaCap;
            const iGsCap = alphaCap * nowC.qgs - capA1 * capState.jQgsPrev[ji]! + capA2 * capState.jQgsPrev2[ji]! - capB1 * capState.jIgsPrev[ji]!;
            const ieqGsCap = dev.pol * iGsCap - gGsCap * vgs;
            if (gn >= 0) { A.add(gn, gn, gGsCap); z[gn]! -= ieqGsCap; }
            if (sn >= 0) { A.add(sn, sn, gGsCap); z[sn]! += ieqGsCap; }
            if (gn >= 0 && sn >= 0) { A.add(gn, sn, -gGsCap); A.add(sn, gn, -gGsCap); }
          }
          if (nowC.cgd > 0 || dev.cgd > 0) {
            const gGdCap = nowC.cgd * alphaCap;
            const iGdCap = alphaCap * nowC.qgd - capA1 * capState.jQgdPrev[ji]! + capA2 * capState.jQgdPrev2[ji]! - capB1 * capState.jIgdPrev[ji]!;
            const ieqGdCap = dev.pol * iGdCap - gGdCap * vgd;
            if (gn >= 0) { A.add(gn, gn, gGdCap); z[gn]! -= ieqGdCap; }
            if (d >= 0) { A.add(d, d, gGdCap); z[d]! += ieqGdCap; }
            if (gn >= 0 && d >= 0) { A.add(gn, d, -gGdCap); A.add(d, gn, -gGdCap); }
          }
        }
      }
      for (let si = 0; si < this.compiledSwitches.length; si++) {
        const sw = this.compiledSwitches[si]!;
        let ctrl = 0;
        let ctrlBranch = -1;
        if (sw.kind === 'S') {
          ctrl = (sw.ca >= 0 ? curX[sw.ca]! : 0) - (sw.cb >= 0 ? curX[sw.cb]! : 0);
        } else if (sw.ctrlSrc) {
          ctrlBranch = bidx.get(sw.ctrlSrc) ?? -1;
          ctrl = ctrlBranch >= 0 ? curX[ctrlBranch]! : 0;
        }
        const { g: gsw, dg } = evalSmoothSwitch(sw, ctrl);
        const vab = (sw.a >= 0 ? curX[sw.a]! : 0) - (sw.b >= 0 ? curX[sw.b]! : 0);
        const gm = dg * vab;
        if (sw.a >= 0) A.add(sw.a, sw.a, gsw);
        if (sw.b >= 0) A.add(sw.b, sw.b, gsw);
        if (sw.a >= 0 && sw.b >= 0) {
          A.add(sw.a, sw.b, -gsw);
          A.add(sw.b, sw.a, -gsw);
        }
        if (gm !== 0) {
          const ieq = -gm * ctrl;
          if (sw.kind === 'S') {
            if (sw.a >= 0) {
              if (sw.ca >= 0) A.add(sw.a, sw.ca, gm);
              if (sw.cb >= 0) A.add(sw.a, sw.cb, -gm);
              z[sw.a]! -= ieq;
            }
            if (sw.b >= 0) {
              if (sw.ca >= 0) A.add(sw.b, sw.ca, -gm);
              if (sw.cb >= 0) A.add(sw.b, sw.cb, gm);
              z[sw.b]! += ieq;
            }
          } else if (ctrlBranch >= 0) {
            if (sw.a >= 0) {
              A.add(sw.a, ctrlBranch, gm);
              z[sw.a]! -= ieq;
            }
            if (sw.b >= 0) {
              A.add(sw.b, ctrlBranch, -gm);
              z[sw.b]! += ieq;
            }
          }
        }
      }
      const behCtx =
        this.compiledBehaviorals.length > 0 && (mode === 'tran' || (o.time ?? 0) !== 0)
          ? this.behCtxScratch
          : undefined;
      if (behCtx !== undefined) {
        const ddtIc =
          mode === 'tran' && dt > 0
            ? stepIntegratorCoeffs(method === 'be' || (o.dtPrev ?? 0) <= 0 ? 'be' : 'gear', dt, o.dtPrev ?? 0)
            : undefined;
        behCtx.time = o.time ?? 0;
        behCtx.dt = mode === 'tran' ? dt : 0;
        behCtx.a0 = tranIc !== undefined ? tranIc.a0 : 0;
        behCtx.a1 = tranIc !== undefined ? tranIc.a1 : 0;
        behCtx.a2 = tranIc !== undefined ? tranIc.a2 : 0;
        behCtx.b1 = tranIc !== undefined ? tranIc.b1 : 0;
        behCtx.ddtA0 = ddtIc !== undefined ? ddtIc.a0 : 0;
        behCtx.ddtA1 = ddtIc !== undefined ? ddtIc.a1 : 0;
        behCtx.ddtA2 = ddtIc !== undefined ? ddtIc.a2 : 0;
        behCtx.state = o.behState;
      }
      const initIndFallback = mode === 'init' && this.inds.length > 0 ? this.getInitInductorCurrents() : undefined;
      for (let bi = 0; bi < this.compiledBehaviorals.length; bi++) {
        const beh = this.compiledBehaviorals[bi]!;
        const { val, partials } = evalBehavioralMna(beh, curX, this.index, bidx, behCtx, initIndFallback);
        let linSum = 0;
        for (const [col, deriv] of partials) linSum += deriv * (curX[col] ?? 0);
        const rhsEq = val - linSum;
        if (beh.kind === 'i') {
          if (beh.a >= 0) {
            for (const [col, deriv] of partials) A.add(beh.a, col, deriv);
            z[beh.a]! -= rhsEq;
          }
          if (beh.b >= 0) {
            for (const [col, deriv] of partials) A.add(beh.b, col, -deriv);
            z[beh.b]! += rhsEq;
          }
        } else {
          const k = bidx.get(beh.e.name)!;
          if (beh.a >= 0) {
            A.add(beh.a, k, 1);
            A.add(k, beh.a, 1);
          }
          if (beh.b >= 0) {
            A.add(beh.b, k, -1);
            A.add(k, beh.b, -1);
          }
          for (const [col, deriv] of partials) A.add(k, col, -deriv);
          z[k]! += rhsEq;
        }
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
  /** @internal */ assembleRhsReal(
    o: {
      dt: number;
      dtPrev?: number;
      method: StepIntegrator;
      stateV: Float64Array;
      stateI: Float64Array;
      stateVPrev2?: Float64Array;
      stateIPrev2?: Float64Array;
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
    const ic = stepIntegratorCoeffs(method, dt, o.dtPrev ?? 0);
    const { a1, a2, b1 } = ic;
    const idx = o.nodeIdx;

    const cur = (ii: number, jj: number, value: number): void => {
      if (ii >= 0) z[ii]! -= value;
      if (jj >= 0) z[jj]! += value;
    };

    for (let ei = 0; ei < this.elements.length; ei++) {
      const e = this.elements[ei]!;
      if (e.kind === 'D' || e.kind === 'Q' || e.kind === 'M' || e.kind === 'S' || e.kind === 'W' || e.kind === 'B' || e.behavioral !== undefined) continue;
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
          const vprev = (ii >= 0 ? o.stateV[ii]! : 0) - (jj >= 0 ? o.stateV[jj]! : 0);
          const vprev2 = a2 !== 0 && o.stateVPrev2
            ? (ii >= 0 ? o.stateVPrev2[ii]! : 0) - (jj >= 0 ? o.stateVPrev2[jj]! : 0)
            : 0;
          const iprev = b1 !== 0 ? (o.stateIc[this.capIdx.get(e)!] ?? 0) : 0;
          cur(ii, jj, -(e.value * (a1 * vprev - a2 * vprev2) + b1 * iprev));
          break;
        }
        case 'L': {
          const k = o.bidx.get(e.name)!;
          const iprev = o.stateI[k - n] ?? 0;
          const iprev2 = a2 !== 0 && o.stateIPrev2 ? (o.stateIPrev2[k - n] ?? 0) : 0;
          const vprev = b1 !== 0 ? (o.stateVl[this.indIdx.get(e)!] ?? 0) : 0;
          z[k]! += -(e.value * (a1 * iprev - a2 * iprev2) + b1 * vprev);
          break;
        }
      }
    }
    if (this.compiledCouplings.length > 0) {
      for (const cp of this.compiledCouplings) {
        const k1 = o.bidx.get(cp.l1Name);
        const k2 = o.bidx.get(cp.l2Name);
        if (k1 === undefined || k2 === undefined) continue;
        const i1Prev = o.stateI[k1 - n] ?? 0;
        const i2Prev = o.stateI[k2 - n] ?? 0;
        const i1Prev2 = a2 !== 0 && o.stateIPrev2 ? (o.stateIPrev2[k1 - n] ?? 0) : 0;
        const i2Prev2 = a2 !== 0 && o.stateIPrev2 ? (o.stateIPrev2[k2 - n] ?? 0) : 0;
        z[k1]! += -cp.m * (a1 * i2Prev - a2 * i2Prev2);
        z[k2]! += -cp.m * (a1 * i1Prev - a2 * i1Prev2);
      }
    }
    if (this.compiledTlines.length > 0) {
      for (const tl of this.compiledTlines) {
        const k1 = o.bidx.get(tl.b1Name);
        const k2 = o.bidx.get(tl.b2Name);
        if (k1 === undefined || k2 === undefined) continue;
        const delayed = interpTlineHistory(tl, o.time - tl.td);
        z[k1]! += delayed.v2 + tl.z0 * delayed.i2;
        z[k2]! += delayed.v1 + tl.z0 * delayed.i1;
      }
    }
    return z;
  }

  // ---- solving ------------------------------------------------------------

  /** @internal */ solveReal(A: RealCscBuilder, z: Float64Array, skipCacheCheck = false): Float64Array {
    return this.solveRealCsc(A.build(), z, false, skipCacheCheck);
  }

  /** @internal */ solveRealCscInto(
    csc: { indptr: Int32Array; indices: Int32Array; data: Float64Array },
    z: Float64Array,
    outX: Float64Array,
    assumeSameLu = false,
    skipCacheCheck = false,
  ): Float64Array {
    const { indptr, indices, data } = csc;
    const prev = this.realCache;
    if (
      !assumeSameLu &&
      skipCacheCheck &&
      prev !== undefined &&
      prev.solver.supportsFusedRealSolve === true &&
      prev.solver.factorizeAndSolveNumeric !== undefined &&
      this.realSymbolicToken > 0 &&
      prev.solver.realPatternToken === this.realSymbolicToken &&
      prev.indptr === indptr &&
      prev.indices === indices
    ) {
      let fusedOk = false;
      try {
        fusedOk = prev.solver.factorizeAndSolveNumeric(data, z, outX, 1e-8);
      } catch (err) {
        this.realSymbolicToken = 0;
        prev.factorEpoch = prev.solver.realFactorEpoch ?? 0;
        throw new Error(`linear solve failed: ${(err as Error).message}`);
      }
      if (fusedOk) {
        prev.data = data;
        prev.factorEpoch = prev.solver.realFactorEpoch ?? 0;
        return outX;
      }
    }
    const x = this.solveRealCsc(csc, z, assumeSameLu, skipCacheCheck);
    outX.set(x);
    return outX;
  }

  /** @internal */ solveRealCsc(
    csc: { indptr: Int32Array; indices: Int32Array; data: Float64Array },
    z: Float64Array,
    assumeSameLu = false,
    skipCacheCheck = false,
  ): Float64Array {
    const { indptr, indices, data } = csc;
    const n = indptr.length - 1;
    let solver: SparseSolver;
    let usedRefactor = false;
    const cacheEpochValid = Boolean(
      this.realCache &&
      this.realCache.factorEpoch === (this.realCache.solver.realFactorEpoch ?? 0),
    );
    if (assumeSameLu && cacheEpochValid && this.realCache) {
      solver = this.realCache.solver;
    } else if (
      !skipCacheCheck &&
      cacheEpochValid &&
      this.realCache &&
      this.realCache.indptr.length === indptr.length &&
      this.realCache.indptr.every((v, i) => v === indptr[i]) &&
      this.realCache.indices.every((v, i) => v === indices[i]) &&
      this.realCache.data.every((v, i) => v === data[i])
    ) {
      solver = this.realCache.solver;
    } else {
      const prev = this.realCache;
      const canReuseSolver = Boolean(prev && prev.solver.supportsRealSymbolicReuse);
      solver = canReuseSolver ? prev!.solver : this.realFactory();
      if (!canReuseSolver && this.ownsSolvers && prev) {
        prev.solver.dispose();
        this.realCache = undefined;
      }
      try {
        if (solver.supportsRealSymbolicReuse && solver.analyzePattern && solver.factorizeNumeric) {
          let patternSame =
            canReuseSolver &&
            this.realSymbolicToken > 0 &&
            solver.realPatternToken === this.realSymbolicToken &&
            prev!.indptr.length === indptr.length &&
            prev!.indices.length === indices.length;
          if (patternSame) {
            if (prev!.indptr !== indptr) {
              for (let i = 0; i < indptr.length; i++) {
                if (prev!.indptr[i] !== indptr[i]) { patternSame = false; break; }
              }
            }
            if (patternSame && prev!.indices !== indices) {
              for (let i = 0; i < indices.length; i++) {
                if (prev!.indices[i] !== indices[i]) { patternSame = false; break; }
              }
            }
          }
          if (patternSame && solver.factorizeNumeric(data)) {
            usedRefactor = true;
          } else {
            solver.analyzePattern(n, indptr, indices, data);
            this.realSymbolicToken = solver.realPatternToken ?? 0;
          }
        } else {
          solver.factorize(n, indptr, indices, data);
          this.realSymbolicToken = 0;
        }
      } catch (err) {
        if (!canReuseSolver && this.ownsSolvers) solver.dispose();
        this.realCache = undefined;
        this.realSymbolicToken = 0;
        throw new Error(`matrix factorization failed: ${(err as Error).message}`);
      }
      this.realCache = { indptr, indices, data, solver, factorEpoch: solver.realFactorEpoch ?? 0 };
    }

    const computeResidual = (sol: Float64Array): { residual: number; scale: number; finite: boolean } => {
      if (this.residualScratch.length < n) this.residualScratch = new Float64Array(n);
      const acc = this.residualScratch;
      acc.fill(0, 0, n);
      for (let j = 0; j < n; j++) {
        const xj = sol[j]!;
        if (!Number.isFinite(xj)) return { residual: Infinity, scale: 1, finite: false };
        for (let k = indptr[j]!; k < indptr[j + 1]!; k++) {
          acc[indices[k]!]! += data[k]! * xj;
        }
      }
      let residual = 0;
      let scale = 1;
      for (let i = 0; i < n; i++) {
        const r = Math.abs(acc[i]! - z[i]!);
        if (!Number.isFinite(r)) return { residual: Infinity, scale, finite: false };
        if (r > residual) residual = r;
        const sz = Math.abs(z[i]!);
        if (sz > scale) scale = sz;
      }
      return { residual, scale, finite: true };
    };

    let x = solver.solve(z);
    if (assumeSameLu) {
      let allFinite = true;
      for (let i = 0; i < n; i++) {
        if (!Number.isFinite(x[i]!)) {
          allFinite = false;
          break;
        }
      }
      if (allFinite) return x;
    }
    let check = computeResidual(x);
    if ((!check.finite || check.residual > 1e-8 * check.scale) && usedRefactor) {
      // Refactorization (no pivoting) lost accuracy; retry once with full pivoting factorization.
      this.realSymbolicToken = 0;
      solver.factorize(n, indptr, indices, data);
      if (this.realCache && this.realCache.solver === solver) {
        this.realCache.factorEpoch = solver.realFactorEpoch ?? 0;
      }
      x = solver.solve(z);
      check = computeResidual(x);
    }
    if (!check.finite || check.residual > 1e-8 * check.scale) {
      throw new Error(`linear solve residual too large: ${check.finite ? check.residual.toExponential(3) : 'non-finite'}`);
    }
    return x;
  }

  /** @internal */ solveComplex(A: ComplexCscBuilder, zRe: Float64Array, zIm: Float64Array): { re: Float64Array; im: Float64Array } {
    const { indptr, indices, re, im } = A.build();
    return factorizeAndSolveComplex.call(this, A.n, indptr, indices, re, im, zRe, zIm);
  }

  /** Factorize + solve one complex AC system (shared by the builder and fast paths). */
  // ---- analyses -----------------------------------------------------------

  solveDc(override?: SourceOverride): DcResult {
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
    fixedOverride?: { name: string; value: number },
  ): { voltages: Record<string, Float64Array>; branchCurrents: Record<string, Float64Array> } {
    return solveDcSweepImpl.call(this, sourceName, values, fixedOverride);
  }

  /** @internal */ solveOperatingPoint(mode: 'dc' | 'init', override?: SourceOverride): DcResult {
    return solveOperatingPointImpl.call(this, mode, override);
  }

  solveTran(
    tstop: number,
    dt: number,
    method: NativeTranMethod = 'be',
    opts: { uic?: boolean; tstart?: number; tmax?: number; deferModTrap?: boolean; fraHook?: TranFraHook } = {},
  ): TranResult {
    const dtEff = opts.tmax !== undefined ? Math.min(dt, opts.tmax) : dt;
    const prevDefaultEdge = this.tranDefaultEdge;
    this.tranDefaultEdge = opts.fraHook?.defaultEdge !== undefined
      ? opts.fraHook.defaultEdge
      : (dtEff > 0 ? dtEff : 0);
    try {
      return solveTranImpl.call(this, tstop, dt, method, opts);
    } finally {
      this.tranDefaultEdge = prevDefaultEdge;
    }
  }

  solveAc(freqs: ArrayLike<number>): AcResult {
    return solveAcImpl.call(this, freqs);
  }

  acSweep(fmin: number, fmax: number, ppd = 10, scale: 'dec' | 'oct' | 'lin' = 'dec'): AcResult {
    return acSweepImpl.call(this, fmin, fmax, ppd, scale);
  }

  solveTf(outVar: TfOutVar, inSrcName: string): TfResult {
    return solveTfImpl.call(this, outVar, inSrcName);
  }

  solveNoise(outPosName: string, outNegName: string, inSrcName: string, freqs: Float64Array): NoiseResult {
    return solveNoiseImpl.call(this, outPosName, outNegName, inSrcName, freqs);
  }

  noiseSweep(
    outPosName: string,
    outNegName: string,
    inSrcName: string,
    fstart: number,
    fstop: number,
    ppd = 10,
    scale: 'dec' | 'oct' | 'lin' = 'dec',
  ): NoiseResult {
    const freqs = buildFrequencyGrid(fstart, fstop, ppd, scale);
    return solveNoiseImpl.call(this, outPosName, outNegName, inSrcName, freqs);
  }
}
