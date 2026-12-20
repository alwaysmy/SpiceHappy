/**
 * Sparse solver boundary for the native/WASM simulation backend.
 *
 * A is CSC (0-based): indptr[n+1], indices[nnz], data[nnz].
 * The solver is a leaf dependency: it knows nothing about netlists or devices.
 */
export interface NrMosSetupParams {
  nNodes: number;
  nSize: number;
  count: number;
  d: Int32Array;
  g: Int32Array;
  s: Int32Array;
  b: Int32Array;
  pol: Float64Array;
  vto0: Float64Array;
  beta: Float64Array;
  lam: Float64Array;
  gamma: Float64Array;
  phi: Float64Array;
  isat: Float64Array;
  vt: Float64Array;
  vcrit: Float64Array;
  mosSlots16: Int32Array;
  diagSlots: Int32Array;
}

export interface NrSemiSetupParams {
  nNodes: number;
  nSize: number;
  nDiodes: number;
  nBjts: number;
  nMos: number;
  dInt: Int32Array;
  dDbl: Float64Array;
  bInt: Int32Array;
  bDbl: Float64Array;
  mInt: Int32Array;
  mDbl: Float64Array;
  diagSlots: Int32Array;
}

export interface SparseSolver {
  factorize(n: number, indptr: Int32Array, indices: Int32Array, data: Float64Array): void;
  solve(b: Float64Array): Float64Array;
  dispose(): void;
  /** Optional real-matrix symbolic-reuse ABI (analyzePattern once, numeric per Newton iter). */
  analyzePattern?(n: number, indptr: Int32Array, indices: Int32Array, data: Float64Array): void;
  /** Returns false if the sparsity pattern changed (rc=5) and caller must re-analyze. */
  factorizeNumeric?(data: Float64Array): boolean;
  /**
   * Optional fused real numeric refactor + solve + in-WASM residual check (zero JS allocation).
   * Writes solution directly into `outX`. Returns true on success, false if pattern changed (rc=5/2).
   * Throws on singular / residual failure (rc=1).
   */
  factorizeAndSolveNumeric?(data: Float64Array, b: Float64Array, outX: Float64Array, tolRatio?: number): boolean;
  /** Optional zero-copy WASM Newton-Raphson kernel for Level-1 MOSFET sparse circuits. */
  setupNrMos?(params: NrMosSetupParams): boolean;
  solveNrMos?(
    stepData: Float64Array,
    stepZ: Float64Array,
    initPrevX: Float64Array,
    vmIo: Float64Array,
    gmin: number,
    maxIters: number,
    conservative: boolean,
    outX: Float64Array,
    tolRatio?: number,
  ): { converged: boolean; iters: number } | null;
  /** Optional resident-state transient step ABI for Level-1 MOSFET NR kernel (Phase 5B-2A). */
  setNrMosVm?(vm: Float64Array): boolean;
  solveNrMosStep?(
    stepData: Float64Array | null,
    stepZ: Float64Array,
    initPrevX: Float64Array,
    vPred: Float64Array | null,
    gmin: number,
    maxIters: number,
    conservative: boolean,
    outX: Float64Array,
    tolRatio?: number,
  ): { converged: boolean; iters: number } | null;
  commitNrMosVm?(): boolean;
  /** Optional unified resident-state transient step ABI for Diode + BJT + Level-1 MOSFET NR (Phase 5B-2B). */
  setupNrSemi?(params: NrSemiSetupParams): boolean;
  setNrSemiState?(
    vd: Float64Array | null,
    vb: Float64Array | null,
    vm: Float64Array | null,
    dCap: Float64Array | null,
    bCap: Float64Array | null,
    mCap?: Float64Array | null,
  ): boolean;
  solveNrSemiStep?(
    stepData: Float64Array | null,
    stepZ: Float64Array,
    initPrevX: Float64Array,
    vPred: Float64Array | null,
    gmin: number,
    maxIters: number,
    conservative: boolean,
    alpha: number,
    a1: number,
    a2: number,
    b1: number,
    outX: Float64Array,
    tolRatio?: number,
  ): { converged: boolean; iters: number; singular?: boolean } | null;
  commitNrSemiState?(
    a0: number,
    a1: number,
    a2: number,
    b1: number,
    outDI: Float64Array | null,
    outBIbe: Float64Array | null,
    outBIbc: Float64Array | null,
    outMCapsI?: Float64Array | null,
  ): boolean;
  getNrSemiCapState?(
    outDCap: Float64Array | null,
    outBCap: Float64Array | null,
    outMCap?: Float64Array | null,
  ): boolean;
  readonly supportsRealSymbolicReuse?: boolean;
  readonly supportsFusedRealSolve?: boolean;
  readonly supportsNrMosKernel?: boolean;
  readonly supportsNrMosStepKernel?: boolean;
  readonly supportsNrSemiStepKernel?: boolean;
  readonly nrMosPatternToken?: number;
  readonly nrSemiPatternToken?: number;
  readonly realPatternToken?: number;
  /** Monotonic counter incremented on every real factorization/dispose so shared solvers never alias stale LU cache. */
  readonly realFactorEpoch?: number;
  /** True when compiled with WASM SIMD128 (-msimd128). */
  readonly hasSimd128?: boolean;
  /** Solve A*X = B for nrhs column-major RHS vectors (length n*nrhs). */
  solveBatch?(nrhs: number, B: Float64Array): Float64Array;
}

/** Complex counterpart used by the AC analysis (A is complex, CSC 0-based). */
export interface ComplexSparseSolver {
  factorizeComplex(
    n: number,
    indptr: Int32Array,
    indices: Int32Array,
    re: Float64Array,
    im: Float64Array,
  ): void;
  solveComplex(bRe: Float64Array, bIm: Float64Array): { re: Float64Array; im: Float64Array };
  dispose(): void;
  /**
   * Optional symbolic-reuse ABI (WASM artifacts built with the extended exports):
   * analyze the CSC pattern once, then numeric-factorize per frequency with the
   * same pattern. Solvers that do not implement it keep factorizeComplex().
   *
   * Contract: `analyzePatternComplex` receives the full pattern (indptr/indices
   * and the first frequency's values); every later `factorizeNumericComplex`
   * call must pass the same nnz in the same CSC position order, only values
   * changing. `supportsSymbolicReuse` lets the caller choose the path cheaply.
   */
  analyzePatternComplex?(
    n: number,
    indptr: Int32Array,
    indices: Int32Array,
    re: Float64Array,
    im: Float64Array,
  ): void;
  factorizeNumericComplex?(re: Float64Array, im: Float64Array): void;
  readonly supportsSymbolicReuse?: boolean;
  readonly complexPatternToken?: number;
  readonly analyzeFactorizes?: boolean;
  /** Solve complex A*X = B for nrhs column-major RHS vectors (length n*nrhs). */
  solveBatchComplex?(nrhs: number, bRe: Float64Array, bIm: Float64Array): { re: Float64Array; im: Float64Array };
}

interface EmscriptenModule {
  _malloc(size: number): number;
  _free(ptr: number): void;
  _slu_factorize(n: number, nnz: number, indptr: number, indices: number, data: number): number;
  _slu_solve(b: number, x: number): number;
  _slu_dispose(): void;
  _slu_last_error(): number;
  _slu_analyze_r?(n: number, nnz: number, indptr: number, indices: number, data: number): number;
  _slu_factor_r?(data: number): number;
  _slu_factor_solve_r?(data: number, b: number, x: number, tolRatio: number): number;
  _slu_nr_mos_setup?(
    nNodes: number, nSize: number, nMos: number,
    d: number, g: number, s: number, b: number,
    pol: number, vto0: number, beta: number, lam: number,
    gamma: number, phi: number, isat: number, vt: number, vcrit: number,
    mosSlots16: number, diagSlots: number,
  ): number;
  _slu_nr_mos_solve?(
    stepData: number, stepZ: number, initPrevX: number,
    vmIo: number, gmin: number, maxIters: number, conservative: number, tolRatio: number,
    outX: number, outIters: number,
  ): number;
  _slu_nr_mos_set_vm?(vmIn: number): number;
  _slu_nr_mos_commit_vm?(): number;
  _slu_nr_mos_solve_step?(
    stepDataOrNull: number, stepZ: number, initPrevX: number,
    vPredOrNull: number, gmin: number, maxIters: number, conservative: number, tolRatio: number,
    outX: number, outIters: number,
  ): number;
  _slu_nr_semi_setup?(
    nNodes: number, nSize: number, nDiodes: number, nBjts: number, nMos: number,
    dInt: number, dDbl: number, bInt: number, bDbl: number, mInt: number, mDbl: number,
    diagSlots: number,
  ): number;
  _slu_nr_semi_set_state?(
    vdIn: number, vbIn: number, vmIn: number, dCapIn: number, bCapIn: number, mCapIn: number,
  ): number;
  _slu_nr_semi_solve_step?(
    stepDataOrNull: number, stepZ: number, initPrevX: number,
    vPredOrNull: number, gmin: number, maxIters: number, conservative: number, tolRatio: number,
    alpha: number, a1: number, a2: number, b1: number,
    outX: number, outIters: number,
  ): number;
  _slu_nr_semi_commit_state?(
    a0: number, a1: number, a2: number, b1: number,
    outDI: number, outBIbe: number, outBIbc: number, outMCapsI: number,
  ): number;
  _slu_nr_semi_get_cap_state?(outDCap: number, outBCap: number, outMCap: number): number;
  _slu_pattern_n_r?(): number;
  _slu_pattern_nnz_r?(): number;
  _slu_factorize_c(n: number, nnz: number, indptr: number, indices: number, dataRe: number, dataIm: number): number;
  _slu_solve_c(bRe: number, bIm: number, xRe: number, xIm: number): number;
  _slu_dispose_c(): void;
  _slu_last_error_c(): number;
  /** Symbolic-reuse ABI (optional: older committed artifacts do not export it). */
  _slu_analyze_c?(n: number, nnz: number, indptr: number, indices: number, dataRe: number, dataIm: number): number;
  _slu_factor_c?(dataRe: number, dataIm: number): number;
  _slu_pattern_n_c?(): number;
  _slu_pattern_nnz_c?(): number;
  _slu_has_simd128?(): number;
  _slu_backend_id?(): number;
  _slu_solve_batch?(nrhs: number, B: number, X: number): number;
  _slu_solve_batch_c?(nrhs: number, bRe: number, bIm: number, xRe: number, xIm: number): number;
  HEAP32: Int32Array;
  HEAPF64: Float64Array;
}

function errName(code: number): string {
  if (code === 1) return 'singular or factorization failed';
  if (code === 2) return 'invalid arguments';
  if (code === 3) return 'out of memory';
  if (code === 4) return 'symbolic analysis failed';
  return `error ${code}`;
}

function errNameComplex(code: number): string {
  if (code === 1) return 'singular or numerical factorization failed';
  if (code === 2) return 'invalid arguments / no cached pattern';
  if (code === 3) return 'symbolic analysis failed';
  if (code === 4) return 'CSC pattern cannot be mapped 1:1 (duplicate entries?)';
  return `error ${code}`;
}

export class WasmSparseSolver implements SparseSolver, ComplexSparseSolver {
  private n = 0;
  private nc = 0;
  private disposed = false;
  /** Pattern currently cached by the complex symbolic-reuse ABI (undefined = none). */
  private symbolic: { n: number; nnz: number; token: number } | undefined;
  private nextComplexToken = 1;
  /** Pattern currently cached by the real symbolic-reuse ABI (undefined = none). */
  private symbolicReal: { n: number; nnz: number; token: number } | undefined;
  private nextRealToken = 1;

  // Persistent WASM heap scratch buffers (grow-only, freed in dispose()) to
  // avoid 2-4 _malloc/_free round-trips on every Newton/AC/transient iteration.
  private capN = 0;
  private capNnz = 0;
  private pIndptr = 0;
  private pIndices = 0;
  private pDataRe = 0;
  private pDataIm = 0;
  private pBRe = 0;
  private pBIm = 0;
  private pXRe = 0;
  private pXIm = 0;
  private capNrN = 0;
  private capNrMos = 0;
  private pNrPrevX = 0;
  private pNrVPred = 0;
  private pNrVm = 0;
  private pNrOutIters = 0;
  private nrMosToken = 0;
  private nrMosCount = 0;
  private nrMosNodes = 0;
  private hasResidentTrial = false;
  private capNrSemiD = 0;
  private capNrSemiB = 0;
  private capNrSemiM = 0;
  private pNrSemiVd = 0;
  private pNrSemiVb = 0;
  private pNrSemiDCap = 0;
  private pNrSemiBCap = 0;
  private pNrSemiMCap = 0;
  private pNrSemiOutDI = 0;
  private pNrSemiOutBIbe = 0;
  private pNrSemiOutBIbc = 0;
  private pNrSemiOutMCapsI = 0;
  private nrSemiToken = 0;
  private nrSemiNodes = 0;
  private nrSemiDiodes = 0;
  private nrSemiBjts = 0;
  private nrSemiMos = 0;
  private hasSemiResidentTrial = false;
  private hasSemiCommittedState = false;
  private _realFactorEpoch = 0;

  constructor(private readonly mod: EmscriptenModule) {}

  private allocChecked(bytes: number): number {
    const ptr = this.mod._malloc(bytes);
    if (!ptr) throw new Error(`WASM out of memory allocating ${bytes} bytes`);
    return ptr;
  }

  private ensureN(n: number): void {
    const need = Math.max(1, n);
    if (need <= this.capN) return;
    this.freeN();
    try {
      this.pIndptr = this.allocChecked((need + 1) * 4);
      this.pBRe = this.allocChecked(need * 8);
      this.pBIm = this.allocChecked(need * 8);
      this.pXRe = this.allocChecked(need * 8);
      this.pXIm = this.allocChecked(need * 8);
      this.capN = need;
    } catch (err) {
      this.freeN();
      throw err;
    }
  }

  private ensureNnz(nnz: number): void {
    const need = Math.max(1, nnz);
    if (need <= this.capNnz) return;
    this.freeNnz();
    try {
      this.pIndices = this.allocChecked(need * 4);
      this.pDataRe = this.allocChecked(need * 8);
      this.pDataIm = this.allocChecked(need * 8);
      this.capNnz = need;
    } catch (err) {
      this.freeNnz();
      throw err;
    }
  }

  private freeN(): void {
    if (this.pIndptr) this.mod._free(this.pIndptr);
    if (this.pBRe) this.mod._free(this.pBRe);
    if (this.pBIm) this.mod._free(this.pBIm);
    if (this.pXRe) this.mod._free(this.pXRe);
    if (this.pXIm) this.mod._free(this.pXIm);
    this.pIndptr = this.pBRe = this.pBIm = this.pXRe = this.pXIm = 0;
    this.capN = 0;
  }

  private freeNnz(): void {
    if (this.pIndices) this.mod._free(this.pIndices);
    if (this.pDataRe) this.mod._free(this.pDataRe);
    if (this.pDataIm) this.mod._free(this.pDataIm);
    this.pIndices = this.pDataRe = this.pDataIm = 0;
    this.capNnz = 0;
  }

  private ensureNr(nSize: number, nMos: number): void {
    const needN = Math.max(1, nSize);
    const needMos = Math.max(1, nMos);
    if (needN > this.capNrN) {
      if (this.pNrPrevX) this.mod._free(this.pNrPrevX);
      if (this.pNrVPred) this.mod._free(this.pNrVPred);
      this.pNrPrevX = 0;
      this.pNrVPred = 0;
      this.capNrN = 0;
      this.pNrPrevX = this.allocChecked(needN * 8);
      this.pNrVPred = this.allocChecked(needN * 8);
      this.capNrN = needN;
    }
    if (needMos > this.capNrMos) {
      if (this.pNrVm) this.mod._free(this.pNrVm);
      this.pNrVm = 0;
      this.capNrMos = 0;
      this.pNrVm = this.allocChecked(needMos * 5 * 8);
      this.capNrMos = needMos;
    }
    if (!this.pNrOutIters) {
      this.pNrOutIters = this.allocChecked(4);
    }
  }

  private ensureNrSemi(nSize: number, nDiodes: number, nBjts: number, nMos: number): void {
    this.ensureNr(nSize, Math.max(1, nMos));
    if (nDiodes > this.capNrSemiD) {
      if (this.pNrSemiVd) this.mod._free(this.pNrSemiVd);
      if (this.pNrSemiDCap) this.mod._free(this.pNrSemiDCap);
      if (this.pNrSemiOutDI) this.mod._free(this.pNrSemiOutDI);
      this.pNrSemiVd = this.pNrSemiDCap = this.pNrSemiOutDI = 0;
      this.capNrSemiD = 0;
      try {
        this.pNrSemiVd = this.allocChecked(nDiodes * 8);
        this.pNrSemiDCap = this.allocChecked(nDiodes * 3 * 8);
        this.pNrSemiOutDI = this.allocChecked(nDiodes * 8);
        this.capNrSemiD = nDiodes;
      } catch (err) {
        if (this.pNrSemiVd) this.mod._free(this.pNrSemiVd);
        if (this.pNrSemiDCap) this.mod._free(this.pNrSemiDCap);
        if (this.pNrSemiOutDI) this.mod._free(this.pNrSemiOutDI);
        this.pNrSemiVd = this.pNrSemiDCap = this.pNrSemiOutDI = 0;
        throw err;
      }
    }
    if (nBjts > this.capNrSemiB) {
      if (this.pNrSemiVb) this.mod._free(this.pNrSemiVb);
      if (this.pNrSemiBCap) this.mod._free(this.pNrSemiBCap);
      if (this.pNrSemiOutBIbe) this.mod._free(this.pNrSemiOutBIbe);
      if (this.pNrSemiOutBIbc) this.mod._free(this.pNrSemiOutBIbc);
      this.pNrSemiVb = this.pNrSemiBCap = this.pNrSemiOutBIbe = this.pNrSemiOutBIbc = 0;
      this.capNrSemiB = 0;
      try {
        this.pNrSemiVb = this.allocChecked(nBjts * 2 * 8);
        this.pNrSemiBCap = this.allocChecked(nBjts * 6 * 8);
        this.pNrSemiOutBIbe = this.allocChecked(nBjts * 8);
        this.pNrSemiOutBIbc = this.allocChecked(nBjts * 8);
        this.capNrSemiB = nBjts;
      } catch (err) {
        if (this.pNrSemiVb) this.mod._free(this.pNrSemiVb);
        if (this.pNrSemiBCap) this.mod._free(this.pNrSemiBCap);
        if (this.pNrSemiOutBIbe) this.mod._free(this.pNrSemiOutBIbe);
        if (this.pNrSemiOutBIbc) this.mod._free(this.pNrSemiOutBIbc);
        this.pNrSemiVb = this.pNrSemiBCap = this.pNrSemiOutBIbe = this.pNrSemiOutBIbc = 0;
        throw err;
      }
    }
    if (nMos > this.capNrSemiM) {
      if (this.pNrSemiMCap) this.mod._free(this.pNrSemiMCap);
      if (this.pNrSemiOutMCapsI) this.mod._free(this.pNrSemiOutMCapsI);
      this.pNrSemiMCap = this.pNrSemiOutMCapsI = 0;
      this.capNrSemiM = 0;
      try {
        this.pNrSemiMCap = this.allocChecked(nMos * 18 * 8);
        this.pNrSemiOutMCapsI = this.allocChecked(nMos * 5 * 8);
        this.capNrSemiM = nMos;
      } catch (err) {
        if (this.pNrSemiMCap) this.mod._free(this.pNrSemiMCap);
        if (this.pNrSemiOutMCapsI) this.mod._free(this.pNrSemiOutMCapsI);
        this.pNrSemiMCap = this.pNrSemiOutMCapsI = 0;
        throw err;
      }
    }
  }

  private freeNr(): void {
    if (this.pNrPrevX) this.mod._free(this.pNrPrevX);
    if (this.pNrVPred) this.mod._free(this.pNrVPred);
    if (this.pNrVm) this.mod._free(this.pNrVm);
    if (this.pNrOutIters) this.mod._free(this.pNrOutIters);
    if (this.pNrSemiVd) this.mod._free(this.pNrSemiVd);
    if (this.pNrSemiVb) this.mod._free(this.pNrSemiVb);
    if (this.pNrSemiDCap) this.mod._free(this.pNrSemiDCap);
    if (this.pNrSemiBCap) this.mod._free(this.pNrSemiBCap);
    if (this.pNrSemiMCap) this.mod._free(this.pNrSemiMCap);
    if (this.pNrSemiOutDI) this.mod._free(this.pNrSemiOutDI);
    if (this.pNrSemiOutBIbe) this.mod._free(this.pNrSemiOutBIbe);
    if (this.pNrSemiOutBIbc) this.mod._free(this.pNrSemiOutBIbc);
    if (this.pNrSemiOutMCapsI) this.mod._free(this.pNrSemiOutMCapsI);
    this.pNrPrevX = this.pNrVPred = this.pNrVm = this.pNrOutIters = 0;
    this.pNrSemiVd = this.pNrSemiVb = this.pNrSemiDCap = this.pNrSemiBCap = this.pNrSemiMCap = 0;
    this.pNrSemiOutDI = this.pNrSemiOutBIbe = this.pNrSemiOutBIbc = this.pNrSemiOutMCapsI = 0;
    this.capNrN = this.capNrMos = this.capNrSemiD = this.capNrSemiB = this.capNrSemiM = 0;
    this.nrMosToken = 0;
    this.nrMosCount = 0;
    this.nrMosNodes = 0;
    this.hasResidentTrial = false;
    this.nrSemiToken = 0;
    this.nrSemiNodes = 0;
    this.nrSemiDiodes = 0;
    this.nrSemiBjts = 0;
    this.nrSemiMos = 0;
    this.hasSemiResidentTrial = false;
    this.hasSemiCommittedState = false;
  }

  /** True when the loaded WASM artifact exports the complex symbolic-reuse ABI. */
  get supportsSymbolicReuse(): boolean {
    return typeof this.mod._slu_analyze_c === 'function' && typeof this.mod._slu_factor_c === 'function';
  }

  /** True when the loaded WASM artifact exports the real symbolic-reuse ABI. */
  get supportsRealSymbolicReuse(): boolean {
    return typeof this.mod._slu_analyze_r === 'function' && typeof this.mod._slu_factor_r === 'function';
  }

  /** True when the loaded WASM artifact exports the fused real factor+solve+residual ABI. */
  get supportsFusedRealSolve(): boolean {
    return this.supportsRealSymbolicReuse && typeof this.mod._slu_factor_solve_r === 'function';
  }

  /** True when the loaded WASM artifact exports the zero-copy Level-1 MOSFET NR kernel (KLU backend only). */
  get supportsNrMosKernel(): boolean {
    return (
      this.backendName === 'klu' &&
      this.supportsRealSymbolicReuse &&
      typeof this.mod._slu_nr_mos_setup === 'function' &&
      typeof this.mod._slu_nr_mos_solve === 'function'
    );
  }

  /** True when the loaded WASM artifact exports the resident-state transient step ABI for Level-1 MOSFET NR. */
  get supportsNrMosStepKernel(): boolean {
    return (
      this.supportsNrMosKernel &&
      typeof this.mod._slu_nr_mos_set_vm === 'function' &&
      typeof this.mod._slu_nr_mos_solve_step === 'function' &&
      typeof this.mod._slu_nr_mos_commit_vm === 'function'
    );
  }

  /** True when the loaded WASM artifact exports the unified Diode+BJT+MOS resident NR kernel (KLU backend only). */
  get supportsNrSemiStepKernel(): boolean {
    return (
      this.backendName === 'klu' &&
      this.supportsRealSymbolicReuse &&
      typeof this.mod._slu_nr_semi_setup === 'function' &&
      typeof this.mod._slu_nr_semi_set_state === 'function' &&
      typeof this.mod._slu_nr_semi_solve_step === 'function' &&
      typeof this.mod._slu_nr_semi_commit_state === 'function' &&
      typeof this.mod._slu_nr_semi_get_cap_state === 'function'
    );
  }

  get nrMosPatternToken(): number {
    return this.nrMosToken;
  }

  get nrSemiPatternToken(): number {
    return this.nrSemiToken;
  }

  get realPatternToken(): number {
    return this.symbolicReal?.token ?? 0;
  }

  get realFactorEpoch(): number {
    return this._realFactorEpoch;
  }

  get complexPatternToken(): number {
    return this.symbolic?.token ?? 0;
  }

  get analyzeFactorizes(): boolean {
    return true;
  }

  factorize(n: number, indptr: Int32Array, indices: Int32Array, data: Float64Array): void {
    if (this.disposed) throw new Error('solver disposed');
    this.hasResidentTrial = false;
    this.hasSemiResidentTrial = false;
    if (indptr.length !== n + 1) throw new Error(`indptr length ${indptr.length} != n+1 (${n + 1})`);
    if (indices.length !== data.length) throw new Error('indices/data length mismatch');

    this.symbolicReal = undefined;
    this._realFactorEpoch++;
    const nnz = data.length;
    this.ensureN(n);
    this.ensureNnz(nnz);
    this.mod.HEAP32.set(indptr, this.pIndptr >> 2);
    this.mod.HEAP32.set(indices, this.pIndices >> 2);
    this.mod.HEAPF64.set(data, this.pDataRe >> 3);
    const rc = this.mod._slu_factorize(n, nnz, this.pIndptr, this.pIndices, this.pDataRe);
    if (rc !== 0) throw new Error(`factorize failed: ${errName(rc)}`);
    this.n = n;
  }

  analyzePattern(n: number, indptr: Int32Array, indices: Int32Array, data: Float64Array): void {
    if (this.disposed) throw new Error('solver disposed');
    this.hasResidentTrial = false;
    this.hasSemiResidentTrial = false;
    if (!this.supportsRealSymbolicReuse) {
      this.factorize(n, indptr, indices, data);
      return;
    }
    if (indptr.length !== n + 1) throw new Error(`indptr length ${indptr.length} != n+1 (${n + 1})`);
    if (indices.length !== data.length) throw new Error('indices/data length mismatch');
    const nnz = data.length;
    this.ensureN(n);
    this.ensureNnz(nnz);
    this.mod.HEAP32.set(indptr, this.pIndptr >> 2);
    this.mod.HEAP32.set(indices, this.pIndices >> 2);
    this.mod.HEAPF64.set(data, this.pDataRe >> 3);
    const rc = this.mod._slu_analyze_r!(n, nnz, this.pIndptr, this.pIndices, this.pDataRe);
    this._realFactorEpoch++;
    if (rc !== 0) {
      this.symbolicReal = undefined;
      throw new Error(`real symbolic analysis failed: ${errNameComplex(rc)}`);
    }
    this.n = n;
    this.symbolicReal = { n, nnz, token: this.nextRealToken++ };
  }

  factorizeNumeric(data: Float64Array): boolean {
    if (this.disposed) throw new Error('solver disposed');
    this.hasResidentTrial = false;
    this.hasSemiResidentTrial = false;
    const sym = this.symbolicReal;
    if (!sym || !this.supportsRealSymbolicReuse) return false;
    if (data.length !== sym.nnz) return false;
    this.ensureNnz(sym.nnz);
    this.mod.HEAPF64.set(data, this.pDataRe >> 3);
    const rc = this.mod._slu_factor_r!(this.pDataRe);
    this._realFactorEpoch++;
    if (rc === 5 || rc === 2) {
      this.symbolicReal = undefined;
      return false;
    }
    if (rc !== 0) throw new Error(`real numeric factorization failed: ${errNameComplex(rc)}`);
    this.n = sym.n;
    return true;
  }

  factorizeAndSolveNumeric(
    data: Float64Array,
    b: Float64Array,
    outX: Float64Array,
    tolRatio = 1e-8,
  ): boolean {
    if (this.disposed) throw new Error('solver disposed');
    this.hasResidentTrial = false;
    this.hasSemiResidentTrial = false;
    const sym = this.symbolicReal;
    if (!sym || !this.supportsFusedRealSolve) return false;
    if (data.length !== sym.nnz || b.length !== sym.n || outX.length < sym.n) return false;
    this.ensureN(sym.n);
    this.ensureNnz(sym.nnz);
    this.mod.HEAPF64.set(data, this.pDataRe >> 3);
    this.mod.HEAPF64.set(b, this.pBRe >> 3);
    const rc = this.mod._slu_factor_solve_r!(this.pDataRe, this.pBRe, this.pXRe, tolRatio);
    this._realFactorEpoch++;
    if (rc === 5 || rc === 2) {
      this.symbolicReal = undefined;
      return false;
    }
    if (rc !== 0) {
      throw new Error(`fused real factor+solve failed: ${errNameComplex(rc)}`);
    }
    this.n = sym.n;
    const xBase = this.pXRe >> 3;
    outX.set(this.mod.HEAPF64.subarray(xBase, xBase + sym.n));
    return true;
  }

  setupNrMos(params: NrMosSetupParams): boolean {
    if (this.disposed) throw new Error('solver disposed');
    this.hasResidentTrial = false;
    this.hasSemiResidentTrial = false;
    const sym = this.symbolicReal;
    if (
      !sym ||
      !this.supportsNrMosKernel ||
      params.nSize !== sym.n ||
      params.nNodes <= 0 ||
      params.nNodes > params.nSize ||
      params.count <= 0
    ) {
      this.nrMosToken = 0;
      this.nrMosCount = 0;
      this.nrMosNodes = 0;
      return false;
    }
    const nm = params.count;
    if (
      params.d.length < nm ||
      params.g.length < nm ||
      params.s.length < nm ||
      params.b.length < nm ||
      params.pol.length < nm ||
      params.vto0.length < nm ||
      params.beta.length < nm ||
      params.lam.length < nm ||
      params.gamma.length < nm ||
      params.phi.length < nm ||
      params.isat.length < nm ||
      params.vt.length < nm ||
      params.vcrit.length < nm ||
      params.mosSlots16.length < nm * 16 ||
      params.diagSlots.length < params.nNodes
    ) {
      this.nrMosToken = 0;
      this.nrMosCount = 0;
      this.nrMosNodes = 0;
      return false;
    }
    const allocs: number[] = [];
    const pushI32 = (arr: Int32Array): number => {
      const p = this.allocChecked(Math.max(1, arr.length) * 4);
      allocs.push(p);
      this.mod.HEAP32.set(arr, p >> 2);
      return p;
    };
    const pushF64 = (arr: Float64Array): number => {
      const p = this.allocChecked(Math.max(1, arr.length) * 8);
      allocs.push(p);
      this.mod.HEAPF64.set(arr, p >> 3);
      return p;
    };
    try {
      const pD = pushI32(params.d);
      const pG = pushI32(params.g);
      const pS = pushI32(params.s);
      const pB = pushI32(params.b);
      const pPol = pushF64(params.pol);
      const pVto0 = pushF64(params.vto0);
      const pBeta = pushF64(params.beta);
      const pLam = pushF64(params.lam);
      const pGamma = pushF64(params.gamma);
      const pPhi = pushF64(params.phi);
      const pIsat = pushF64(params.isat);
      const pVt = pushF64(params.vt);
      const pVcrit = pushF64(params.vcrit);
      const pSlots = pushI32(params.mosSlots16);
      const pDiag = pushI32(params.diagSlots);
      const rc = this.mod._slu_nr_mos_setup!(
        params.nNodes, params.nSize, nm,
        pD, pG, pS, pB,
        pPol, pVto0, pBeta, pLam, pGamma, pPhi, pIsat, pVt, pVcrit,
        pSlots, pDiag,
      );
      if (rc !== 0) {
        this.nrMosToken = 0;
        this.nrMosCount = 0;
        this.nrMosNodes = 0;
        return false;
      }
      this.nrMosToken = sym.token;
      this.nrMosCount = nm;
      this.nrMosNodes = params.nNodes;
      return true;
    } finally {
      for (let i = 0; i < allocs.length; i++) this.mod._free(allocs[i]!);
    }
  }

  solveNrMos(
    stepData: Float64Array,
    stepZ: Float64Array,
    initPrevX: Float64Array,
    vmIo: Float64Array,
    gmin: number,
    maxIters: number,
    conservative: boolean,
    outX: Float64Array,
    tolRatio = 1e-8,
  ): { converged: boolean; iters: number } | null {
    if (this.disposed) throw new Error('solver disposed');
    this.hasResidentTrial = false;
    this.hasSemiResidentTrial = false;
    const sym = this.symbolicReal;
    if (!sym || !this.supportsNrMosKernel || this.nrMosToken !== sym.token || this.nrMosCount <= 0) return null;
    if (stepData.length !== sym.nnz || stepZ.length !== sym.n || initPrevX.length !== sym.n || outX.length < sym.n) return null;
    const vmLen = this.nrMosCount * 5;
    if (vmIo.length < vmLen) return null;
    this.ensureN(sym.n);
    this.ensureNnz(sym.nnz);
    this.ensureNr(sym.n, this.nrMosCount);
    this.mod.HEAPF64.set(stepData, this.pDataRe >> 3);
    this.mod.HEAPF64.set(stepZ, this.pBRe >> 3);
    this.mod.HEAPF64.set(initPrevX, this.pNrPrevX >> 3);
    this.mod.HEAPF64.set(vmIo.subarray(0, vmLen), this.pNrVm >> 3);
    const rc = this.mod._slu_nr_mos_solve!(
      this.pDataRe,
      this.pBRe,
      this.pNrPrevX,
      this.pNrVm,
      gmin,
      maxIters,
      conservative ? 1 : 0,
      tolRatio,
      this.pXRe,
      this.pNrOutIters,
    );
    this._realFactorEpoch++;
    if (rc === -2) {
      this.symbolicReal = undefined;
      this.nrMosToken = 0;
      return null;
    }
    if (rc < 0) return null;
    const iters = this.mod.HEAP32[this.pNrOutIters >> 2]!;
    const vmBase = this.pNrVm >> 3;
    vmIo.set(this.mod.HEAPF64.subarray(vmBase, vmBase + vmLen));
    if (rc === 1) {
      this.n = sym.n;
      const xBase = this.pXRe >> 3;
      outX.set(this.mod.HEAPF64.subarray(xBase, xBase + sym.n));
      return { converged: true, iters };
    }
    return { converged: false, iters };
  }

  setNrMosVm(vm: Float64Array): boolean {
    if (this.disposed) throw new Error('solver disposed');
    this.hasResidentTrial = false;
    this.hasSemiResidentTrial = false;
    const sym = this.symbolicReal;
    if (!sym || !this.supportsNrMosStepKernel || this.nrMosToken !== sym.token || this.nrMosCount <= 0) return false;
    const vmLen = this.nrMosCount * 5;
    if (vm.length < vmLen) return false;
    this.ensureNr(sym.n, this.nrMosCount);
    this.mod.HEAPF64.set(vm.length === vmLen ? vm : vm.subarray(0, vmLen), this.pNrVm >> 3);
    return this.mod._slu_nr_mos_set_vm!(this.pNrVm) === 0;
  }

  commitNrMosVm(): boolean {
    if (this.disposed) throw new Error('solver disposed');
    if (!this.hasResidentTrial) return false;
    this.hasResidentTrial = false;
    const sym = this.symbolicReal;
    if (!sym || !this.supportsNrMosStepKernel || this.nrMosToken !== sym.token || this.nrMosCount <= 0) return false;
    return this.mod._slu_nr_mos_commit_vm!() === 0;
  }

  solveNrMosStep(
    stepData: Float64Array | null,
    stepZ: Float64Array,
    initPrevX: Float64Array,
    vPred: Float64Array | null,
    gmin: number,
    maxIters: number,
    conservative: boolean,
    outX: Float64Array,
    tolRatio = 1e-8,
  ): { converged: boolean; iters: number } | null {
    if (this.disposed) throw new Error('solver disposed');
    this.hasResidentTrial = false;
    this.hasSemiResidentTrial = false;
    const sym = this.symbolicReal;
    if (!sym || !this.supportsNrMosStepKernel || this.nrMosToken !== sym.token || this.nrMosCount <= 0) return null;
    if (
      (stepData !== null && stepData.length !== sym.nnz) ||
      stepZ.length !== sym.n ||
      initPrevX.length !== sym.n ||
      (vPred !== null && vPred.length < this.nrMosNodes) ||
      outX.length < sym.n
    ) {
      return null;
    }
    this.ensureN(sym.n);
    this.ensureNnz(sym.nnz);
    this.ensureNr(sym.n, this.nrMosCount);
    let pStepData = 0;
    if (stepData !== null) {
      this.mod.HEAPF64.set(stepData, this.pDataRe >> 3);
      pStepData = this.pDataRe;
    }
    this.mod.HEAPF64.set(stepZ, this.pBRe >> 3);
    this.mod.HEAPF64.set(initPrevX, this.pNrPrevX >> 3);
    let pVPred = 0;
    if (vPred !== null) {
      this.mod.HEAPF64.set(
        vPred.length === this.nrMosNodes ? vPred : vPred.subarray(0, this.nrMosNodes),
        this.pNrVPred >> 3,
      );
      pVPred = this.pNrVPred;
    }
    const rc = this.mod._slu_nr_mos_solve_step!(
      pStepData,
      this.pBRe,
      this.pNrPrevX,
      pVPred,
      gmin,
      maxIters,
      conservative ? 1 : 0,
      tolRatio,
      this.pXRe,
      this.pNrOutIters,
    );
    this._realFactorEpoch++;
    if (rc === -2) {
      this.symbolicReal = undefined;
      this.nrMosToken = 0;
      return null;
    }
    if (rc < 0) return null;
    const iters = this.mod.HEAP32[this.pNrOutIters >> 2]!;
    if (rc === 1) {
      this.n = sym.n;
      const xBase = this.pXRe >> 3;
      outX.set(this.mod.HEAPF64.subarray(xBase, xBase + sym.n));
      this.hasResidentTrial = true;
      return { converged: true, iters };
    }
    return { converged: false, iters };
  }

  setupNrSemi(params: NrSemiSetupParams): boolean {
    if (this.disposed) throw new Error('solver disposed');
    this.hasResidentTrial = false;
    this.hasSemiResidentTrial = false;
    this.hasSemiCommittedState = false;
    const sym = this.symbolicReal;
    const isI32 = (v: number): boolean => Number.isSafeInteger(v) && v >= 0 && v <= 0x7fffffff;
    const totalDevs = params.nDiodes + params.nBjts + params.nMos;
    if (
      !sym ||
      !this.supportsNrSemiStepKernel ||
      !isI32(params.nNodes) ||
      !isI32(params.nSize) ||
      !isI32(params.nDiodes) ||
      !isI32(params.nBjts) ||
      !isI32(params.nMos) ||
      params.nSize !== sym.n ||
      params.nNodes <= 0 ||
      params.nNodes > params.nSize ||
      totalDevs <= 0 ||
      totalDevs > 0x7fffffff
    ) {
      this.nrSemiToken = 0;
      this.nrSemiNodes = 0;
      this.nrSemiDiodes = 0;
      this.nrSemiBjts = 0;
      this.nrSemiMos = 0;
      return false;
    }
    if (
      params.dInt.length < params.nDiodes * 6 ||
      params.dDbl.length < params.nDiodes * 12 ||
      params.bInt.length < params.nBjts * 12 ||
      params.bDbl.length < params.nBjts * 28 ||
      params.mInt.length < params.nMos * 20 ||
      params.mDbl.length < params.nMos * 20 ||
      params.diagSlots.length < params.nNodes
    ) {
      this.nrSemiToken = 0;
      this.nrSemiNodes = 0;
      this.nrSemiDiodes = 0;
      this.nrSemiBjts = 0;
      this.nrSemiMos = 0;
      return false;
    }
    const allocs: number[] = [];
    const pushI32 = (arr: Int32Array, len: number): number => {
      if (len <= 0) return 0;
      const p = this.allocChecked(len * 4);
      allocs.push(p);
      this.mod.HEAP32.set(arr.length === len ? arr : arr.subarray(0, len), p >> 2);
      return p;
    };
    const pushF64 = (arr: Float64Array, len: number): number => {
      if (len <= 0) return 0;
      const p = this.allocChecked(len * 8);
      allocs.push(p);
      this.mod.HEAPF64.set(arr.length === len ? arr : arr.subarray(0, len), p >> 3);
      return p;
    };
    try {
      const pDInt = pushI32(params.dInt, params.nDiodes * 6);
      const pDDbl = pushF64(params.dDbl, params.nDiodes * 12);
      const pBInt = pushI32(params.bInt, params.nBjts * 12);
      const pBDbl = pushF64(params.bDbl, params.nBjts * 28);
      const pMInt = pushI32(params.mInt, params.nMos * 20);
      const pMDbl = pushF64(params.mDbl, params.nMos * 20);
      const pDiag = pushI32(params.diagSlots, params.nNodes);
      const rc = this.mod._slu_nr_semi_setup!(
        params.nNodes,
        params.nSize,
        params.nDiodes,
        params.nBjts,
        params.nMos,
        pDInt,
        pDDbl,
        pBInt,
        pBDbl,
        pMInt,
        pMDbl,
        pDiag,
      );
      if (rc !== 0) {
        this.nrSemiToken = 0;
        this.nrSemiNodes = 0;
        this.nrSemiDiodes = 0;
        this.nrSemiBjts = 0;
        this.nrSemiMos = 0;
        return false;
      }
      this.nrSemiToken = sym.token;
      this.nrSemiNodes = params.nNodes;
      this.nrSemiDiodes = params.nDiodes;
      this.nrSemiBjts = params.nBjts;
      this.nrSemiMos = params.nMos;
      return true;
    } finally {
      for (let i = 0; i < allocs.length; i++) this.mod._free(allocs[i]!);
    }
  }

  setNrSemiState(
    vd: Float64Array | null,
    vb: Float64Array | null,
    vm: Float64Array | null,
    dCap: Float64Array | null,
    bCap: Float64Array | null,
    mCap: Float64Array | null = null,
  ): boolean {
    if (this.disposed) throw new Error('solver disposed');
    this.hasResidentTrial = false;
    this.hasSemiResidentTrial = false;
    const sym = this.symbolicReal;
    if (!sym || !this.supportsNrSemiStepKernel || this.nrSemiToken !== sym.token) return false;
    const nd = this.nrSemiDiodes;
    const nb = this.nrSemiBjts;
    const nm = this.nrSemiMos;
    if (nd > 0 && (vd === null || vd.length < nd)) return false;
    if (nb > 0 && (vb === null || vb.length < nb * 2)) return false;
    if (nm > 0 && (vm === null || vm.length < nm * 5)) return false;
    if (nd > 0 && dCap !== null && dCap.length < nd * 3) return false;
    if (nb > 0 && bCap !== null && bCap.length < nb * 6) return false;
    if (nm > 0 && mCap !== null && mCap.length < nm * 18) return false;
    this.ensureNrSemi(sym.n, nd, nb, nm);
    let pVd = 0;
    let pVb = 0;
    let pVm = 0;
    let pDCap = 0;
    let pBCap = 0;
    let pMCap = 0;
    if (nd > 0 && vd !== null) {
      this.mod.HEAPF64.set(vd.length === nd ? vd : vd.subarray(0, nd), this.pNrSemiVd >> 3);
      pVd = this.pNrSemiVd;
      if (dCap !== null) {
        const len = nd * 3;
        this.mod.HEAPF64.set(dCap.length === len ? dCap : dCap.subarray(0, len), this.pNrSemiDCap >> 3);
        pDCap = this.pNrSemiDCap;
      }
    }
    if (nb > 0 && vb !== null) {
      const len = nb * 2;
      this.mod.HEAPF64.set(vb.length === len ? vb : vb.subarray(0, len), this.pNrSemiVb >> 3);
      pVb = this.pNrSemiVb;
      if (bCap !== null) {
        const clen = nb * 6;
        this.mod.HEAPF64.set(bCap.length === clen ? bCap : bCap.subarray(0, clen), this.pNrSemiBCap >> 3);
        pBCap = this.pNrSemiBCap;
      }
    }
    if (nm > 0 && vm !== null) {
      const len = nm * 5;
      this.mod.HEAPF64.set(vm.length === len ? vm : vm.subarray(0, len), this.pNrVm >> 3);
      pVm = this.pNrVm;
      if (mCap !== null) {
        const clen = nm * 18;
        this.mod.HEAPF64.set(mCap.length === clen ? mCap : mCap.subarray(0, clen), this.pNrSemiMCap >> 3);
        pMCap = this.pNrSemiMCap;
      }
    }
    const ok = this.mod._slu_nr_semi_set_state!(pVd, pVb, pVm, pDCap, pBCap, pMCap) === 0;
    if (ok) this.hasSemiCommittedState = true;
    return ok;
  }

  solveNrSemiStep(
    stepData: Float64Array | null,
    stepZ: Float64Array,
    initPrevX: Float64Array,
    vPred: Float64Array | null,
    gmin: number,
    maxIters: number,
    conservative: boolean,
    alpha: number,
    a1: number,
    a2: number,
    b1: number,
    outX: Float64Array,
    tolRatio = 1e-8,
  ): { converged: boolean; iters: number; singular?: boolean } | null {
    if (this.disposed) throw new Error('solver disposed');
    this.hasResidentTrial = false;
    this.hasSemiResidentTrial = false;
    const sym = this.symbolicReal;
    if (!sym || !this.supportsNrSemiStepKernel || this.nrSemiToken !== sym.token) return null;
    if (
      (stepData !== null && stepData.length !== sym.nnz) ||
      stepZ.length !== sym.n ||
      initPrevX.length !== sym.n ||
      (vPred !== null && vPred.length < this.nrSemiNodes) ||
      outX.length < sym.n
    ) {
      return null;
    }
    this.ensureN(sym.n);
    this.ensureNnz(sym.nnz);
    this.ensureNrSemi(sym.n, this.nrSemiDiodes, this.nrSemiBjts, this.nrSemiMos);
    let pStepData = 0;
    if (stepData !== null) {
      this.mod.HEAPF64.set(stepData, this.pDataRe >> 3);
      pStepData = this.pDataRe;
    }
    this.mod.HEAPF64.set(stepZ, this.pBRe >> 3);
    this.mod.HEAPF64.set(initPrevX, this.pNrPrevX >> 3);
    let pVPred = 0;
    if (vPred !== null) {
      this.mod.HEAPF64.set(
        vPred.length === this.nrSemiNodes ? vPred : vPred.subarray(0, this.nrSemiNodes),
        this.pNrVPred >> 3,
      );
      pVPred = this.pNrVPred;
    }
    const rc = this.mod._slu_nr_semi_solve_step!(
      pStepData,
      this.pBRe,
      this.pNrPrevX,
      pVPred,
      gmin,
      maxIters,
      conservative ? 1 : 0,
      tolRatio,
      alpha,
      a1,
      a2,
      b1,
      this.pXRe,
      this.pNrOutIters,
    );
    this._realFactorEpoch++;
    if (rc === -2) {
      this.symbolicReal = undefined;
      this.nrMosToken = 0;
      this.nrSemiToken = 0;
      return null;
    }
    if (rc < 0) return null;
    const iters = this.mod.HEAP32[this.pNrOutIters >> 2]!;
    if (rc === 1) {
      this.n = sym.n;
      const xBase = this.pXRe >> 3;
      outX.set(this.mod.HEAPF64.subarray(xBase, xBase + sym.n));
      this.hasSemiResidentTrial = true;
      return { converged: true, iters };
    }
    return { converged: false, iters, singular: this.mod._slu_last_error() === 1 };
  }

  commitNrSemiState(
    a0: number,
    a1: number,
    a2: number,
    b1: number,
    outDI: Float64Array | null,
    outBIbe: Float64Array | null,
    outBIbc: Float64Array | null,
    outMCapsI: Float64Array | null = null,
  ): boolean {
    if (this.disposed) throw new Error('solver disposed');
    if (!this.hasSemiResidentTrial) return false;
    const sym = this.symbolicReal;
    if (!sym || !this.supportsNrSemiStepKernel || this.nrSemiToken !== sym.token) {
      this.hasSemiResidentTrial = false;
      return false;
    }
    const nd = this.nrSemiDiodes;
    const nb = this.nrSemiBjts;
    const nm = this.nrSemiMos;
    if (nd > 0 && outDI !== null && outDI.length < nd) return false;
    if (nb > 0 && outBIbe !== null && outBIbe.length < nb) return false;
    if (nb > 0 && outBIbc !== null && outBIbc.length < nb) return false;
    if (nm > 0 && outMCapsI !== null && outMCapsI.length < nm * 5) return false;
    this.ensureNrSemi(sym.n, nd, nb, nm);
    const pDI = nd > 0 && outDI !== null ? this.pNrSemiOutDI : 0;
    const pBIbe = nb > 0 && outBIbe !== null ? this.pNrSemiOutBIbe : 0;
    const pBIbc = nb > 0 && outBIbc !== null ? this.pNrSemiOutBIbc : 0;
    const pMCapsI = nm > 0 && outMCapsI !== null ? this.pNrSemiOutMCapsI : 0;
    if (pDI) this.mod.HEAPF64.fill(0, pDI >> 3, (pDI >> 3) + nd);
    if (pBIbe) this.mod.HEAPF64.fill(0, pBIbe >> 3, (pBIbe >> 3) + nb);
    if (pBIbc) this.mod.HEAPF64.fill(0, pBIbc >> 3, (pBIbc >> 3) + nb);
    if (pMCapsI) this.mod.HEAPF64.fill(0, pMCapsI >> 3, (pMCapsI >> 3) + nm * 5);
    const rc = this.mod._slu_nr_semi_commit_state!(a0, a1, a2, b1, pDI, pBIbe, pBIbc, pMCapsI);
    if (rc !== 0) return false;
    this.hasSemiResidentTrial = false;
    this.hasSemiCommittedState = true;
    if (pDI && outDI !== null) {
      const base = pDI >> 3;
      outDI.set(this.mod.HEAPF64.subarray(base, base + nd));
    }
    if (pBIbe && outBIbe !== null) {
      const base = pBIbe >> 3;
      outBIbe.set(this.mod.HEAPF64.subarray(base, base + nb));
    }
    if (pBIbc && outBIbc !== null) {
      const base = pBIbc >> 3;
      outBIbc.set(this.mod.HEAPF64.subarray(base, base + nb));
    }
    if (pMCapsI && outMCapsI !== null) {
      const base = pMCapsI >> 3;
      outMCapsI.set(this.mod.HEAPF64.subarray(base, base + nm * 5));
    }
    return true;
  }

  getNrSemiCapState(
    outDCap: Float64Array | null,
    outBCap: Float64Array | null,
    outMCap: Float64Array | null = null,
  ): boolean {
    if (this.disposed) throw new Error('solver disposed');
    if (!this.supportsNrSemiStepKernel || !this.hasSemiCommittedState) return false;
    const nd = this.nrSemiDiodes;
    const nb = this.nrSemiBjts;
    const nm = this.nrSemiMos;
    if (nd > 0 && outDCap !== null && outDCap.length < nd * 3) return false;
    if (nb > 0 && outBCap !== null && outBCap.length < nb * 6) return false;
    if (nm > 0 && outMCap !== null && outMCap.length < nm * 18) return false;
    this.ensureNrSemi(Math.max(1, this.n), nd, nb, nm);
    const pDCap = nd > 0 && outDCap !== null ? this.pNrSemiDCap : 0;
    const pBCap = nb > 0 && outBCap !== null ? this.pNrSemiBCap : 0;
    const pMCap = nm > 0 && outMCap !== null ? this.pNrSemiMCap : 0;
    const rc = this.mod._slu_nr_semi_get_cap_state!(pDCap, pBCap, pMCap);
    if (rc !== 0) return false;
    if (pDCap && outDCap !== null) {
      const base = pDCap >> 3;
      outDCap.set(this.mod.HEAPF64.subarray(base, base + nd * 3));
    }
    if (pBCap && outBCap !== null) {
      const base = pBCap >> 3;
      outBCap.set(this.mod.HEAPF64.subarray(base, base + nb * 6));
    }
    if (pMCap && outMCap !== null) {
      const base = pMCap >> 3;
      outMCap.set(this.mod.HEAPF64.subarray(base, base + nm * 18));
    }
    return true;
  }

  solve(b: Float64Array): Float64Array {
    if (this.disposed) throw new Error('solver disposed');
    if (b.length !== this.n) throw new Error(`rhs length ${b.length} != n (${this.n})`);
    this.ensureN(this.n);
    this.mod.HEAPF64.set(b, this.pBRe >> 3);
    const rc = this.mod._slu_solve(this.pBRe, this.pXRe);
    if (rc !== 0) throw new Error(`solve failed: ${errName(rc)}`);
    const x = new Float64Array(this.n);
    x.set(this.mod.HEAPF64.subarray(this.pXRe >> 3, (this.pXRe >> 3) + this.n));
    return x;
  }

  get hasSimd128(): boolean {
    return typeof this.mod._slu_has_simd128 === 'function' && this.mod._slu_has_simd128() === 1;
  }

  get backendName(): 'klu' | 'eigen' {
    return typeof this.mod._slu_backend_id === 'function' && this.mod._slu_backend_id() === 2 ? 'klu' : 'eigen';
  }

  get tier(): 'klu-simd' | 'klu-scalar' | 'eigen-simd' | 'eigen-scalar' {
    return `${this.backendName}-${this.hasSimd128 ? 'simd' : 'scalar'}`;
  }

  solveBatch(nrhs: number, B: Float64Array): Float64Array {
    if (this.disposed) throw new Error('solver disposed');
    if (nrhs <= 0 || B.length !== this.n * nrhs) throw new Error(`batch rhs length ${B.length} != n*nrhs (${this.n * nrhs})`);
    if (typeof this.mod._slu_solve_batch !== 'function') {
      const out = new Float64Array(this.n * nrhs);
      for (let c = 0; c < nrhs; c++) {
        out.set(this.solve(B.subarray(c * this.n, (c + 1) * this.n)), c * this.n);
      }
      return out;
    }
    const total = this.n * nrhs;
    let pB = 0;
    let pX = 0;
    try {
      pB = this.allocChecked(total * 8);
      pX = this.allocChecked(total * 8);
      this.mod.HEAPF64.set(B, pB >> 3);
      const rc = this.mod._slu_solve_batch(nrhs, pB, pX);
      if (rc !== 0) throw new Error(`batch solve failed: ${errName(rc)}`);
      const X = new Float64Array(total);
      X.set(this.mod.HEAPF64.subarray(pX >> 3, (pX >> 3) + total));
      return X;
    } finally {
      if (pB) this.mod._free(pB);
      if (pX) this.mod._free(pX);
    }
  }

  factorizeComplex(
    n: number,
    indptr: Int32Array,
    indices: Int32Array,
    reIn: Float64Array,
    imIn: Float64Array,
  ): void {
    if (this.disposed) throw new Error('solver disposed');
    if (indptr.length !== n + 1) throw new Error(`indptr length ${indptr.length} != n+1 (${n + 1})`);
    if (indices.length !== reIn.length || reIn.length !== imIn.length) throw new Error('indices/re/im length mismatch');

    this.symbolic = undefined;
    const nnz = reIn.length;
    this.ensureN(n);
    this.ensureNnz(nnz);
    this.mod.HEAP32.set(indptr, this.pIndptr >> 2);
    this.mod.HEAP32.set(indices, this.pIndices >> 2);
    this.mod.HEAPF64.set(reIn, this.pDataRe >> 3);
    this.mod.HEAPF64.set(imIn, this.pDataIm >> 3);
    const rc = this.mod._slu_factorize_c(n, nnz, this.pIndptr, this.pIndices, this.pDataRe, this.pDataIm);
    if (rc !== 0) throw new Error(`complex factorize failed: ${errName(rc)}`);
    this.nc = n;
  }

  /**
   * Symbolic-reuse ABI, step 1: upload the CSC pattern once and run Eigen
   * analyzePattern. Per-frequency `factorizeNumericComplex()` calls then only
   * overwrite values for the same pattern (AC sweeps of a fixed topology).
   *
   * Requires a WASM artifact built with `-sEXPORTED_FUNCTIONS=...,_slu_analyze_c,
   * _slu_factor_c,_slu_pattern_n_c,_slu_pattern_nnz_c` (see
   * wasm/build-symbolic-prototype.ps1); the committed artifact does not export
   * them yet, so this throws an actionable error instead of silently degrading.
   */
  analyzePatternComplex(
    n: number,
    indptr: Int32Array,
    indices: Int32Array,
    reIn: Float64Array,
    imIn: Float64Array,
  ): void {
    if (this.disposed) throw new Error('solver disposed');
    if (!this.supportsSymbolicReuse) {
      throw new Error(
        'WASM artifact does not export the symbolic-reuse ABI (_slu_analyze_c/_slu_factor_c); rebuild it with wasm/build-symbolic-prototype.ps1',
      );
    }
    if (indptr.length !== n + 1) throw new Error(`indptr length ${indptr.length} != n+1 (${n + 1})`);
    if (indices.length !== reIn.length || reIn.length !== imIn.length) throw new Error('indices/re/im length mismatch');
    const nnz = reIn.length;
    this.ensureN(n);
    this.ensureNnz(nnz);
    this.mod.HEAP32.set(indptr, this.pIndptr >> 2);
    this.mod.HEAP32.set(indices, this.pIndices >> 2);
    this.mod.HEAPF64.set(reIn, this.pDataRe >> 3);
    this.mod.HEAPF64.set(imIn, this.pDataIm >> 3);
    const rc = this.mod._slu_analyze_c!(n, nnz, this.pIndptr, this.pIndices, this.pDataRe, this.pDataIm);
    if (rc !== 0) {
      this.symbolic = undefined;
      throw new Error(`complex symbolic analysis failed: ${errNameComplex(rc)}`);
    }
    this.nc = n;
    this.symbolic = { n, nnz, token: this.nextComplexToken++ };
  }

  /** Symbolic-reuse ABI, step 2..N: numeric factorization for the cached pattern. */
  factorizeNumericComplex(reIn: Float64Array, imIn: Float64Array): void {
    if (this.disposed) throw new Error('solver disposed');
    const symbolic = this.symbolic;
    if (!symbolic) throw new Error('factorizeNumericComplex: no analyzed pattern (call analyzePatternComplex first)');
    if (reIn.length !== symbolic.nnz || imIn.length !== symbolic.nnz) {
      throw new Error(`factorizeNumericComplex: values length ${reIn.length}/${imIn.length} != analyzed nnz ${symbolic.nnz}`);
    }
    this.ensureNnz(symbolic.nnz);
    this.mod.HEAPF64.set(reIn, this.pDataRe >> 3);
    this.mod.HEAPF64.set(imIn, this.pDataIm >> 3);
    const rc = this.mod._slu_factor_c!(this.pDataRe, this.pDataIm);
    if (rc !== 0) {
      if (rc === 5 || rc === 2) this.symbolic = undefined;
      throw new Error(`complex numeric factorization failed: ${errNameComplex(rc)}`);
    }
    this.nc = symbolic.n;
  }

  solveComplex(bRe: Float64Array, bIm: Float64Array): { re: Float64Array; im: Float64Array } {
    if (this.disposed) throw new Error('solver disposed');
    if (bRe.length !== this.nc || bIm.length !== this.nc) throw new Error(`rhs length mismatch (expected ${this.nc})`);
    const n = this.nc;
    this.ensureN(n);
    this.mod.HEAPF64.set(bRe, this.pBRe >> 3);
    this.mod.HEAPF64.set(bIm, this.pBIm >> 3);
    const rc = this.mod._slu_solve_c(this.pBRe, this.pBIm, this.pXRe, this.pXIm);
    if (rc !== 0) throw new Error(`complex solve failed: ${errName(rc)}`);
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    re.set(this.mod.HEAPF64.subarray(this.pXRe >> 3, (this.pXRe >> 3) + n));
    im.set(this.mod.HEAPF64.subarray(this.pXIm >> 3, (this.pXIm >> 3) + n));
    return { re, im };
  }

  solveBatchComplex(nrhs: number, bRe: Float64Array, bIm: Float64Array): { re: Float64Array; im: Float64Array } {
    if (this.disposed) throw new Error('solver disposed');
    const total = this.nc * nrhs;
    if (nrhs <= 0 || bRe.length !== total || bIm.length !== total) throw new Error('complex batch rhs length mismatch');
    if (typeof this.mod._slu_solve_batch_c !== 'function') {
      const re = new Float64Array(total);
      const im = new Float64Array(total);
      for (let c = 0; c < nrhs; c++) {
        const s = this.solveComplex(
          bRe.subarray(c * this.nc, (c + 1) * this.nc),
          bIm.subarray(c * this.nc, (c + 1) * this.nc),
        );
        re.set(s.re, c * this.nc);
        im.set(s.im, c * this.nc);
      }
      return { re, im };
    }
    let pBr = 0;
    let pBi = 0;
    let pXr = 0;
    let pXi = 0;
    try {
      pBr = this.allocChecked(total * 8);
      pBi = this.allocChecked(total * 8);
      pXr = this.allocChecked(total * 8);
      pXi = this.allocChecked(total * 8);
      this.mod.HEAPF64.set(bRe, pBr >> 3);
      this.mod.HEAPF64.set(bIm, pBi >> 3);
      const rc = this.mod._slu_solve_batch_c(nrhs, pBr, pBi, pXr, pXi);
      if (rc !== 0) throw new Error(`complex batch solve failed: ${errName(rc)}`);
      const re = new Float64Array(total);
      const im = new Float64Array(total);
      re.set(this.mod.HEAPF64.subarray(pXr >> 3, (pXr >> 3) + total));
      im.set(this.mod.HEAPF64.subarray(pXi >> 3, (pXi >> 3) + total));
      return { re, im };
    } finally {
      if (pBr) this.mod._free(pBr);
      if (pBi) this.mod._free(pBi);
      if (pXr) this.mod._free(pXr);
      if (pXi) this.mod._free(pXi);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.freeN();
    this.freeNnz();
    this.freeNr();
    this.mod._slu_dispose();
    this.mod._slu_dispose_c();
    this.symbolic = undefined;
    this.symbolicReal = undefined;
    this._realFactorEpoch++;
    this.disposed = true;
  }
}

/** Minimal valid WASM module returning v128 (i8x16.splat) to probe runtime SIMD128 support. */
const WASM_SIMD128_PROBE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
  0x03, 0x02, 0x01, 0x00,
  0x0a, 0x08, 0x01, 0x06, 0x00, 0x41, 0x00, 0xfd, 0x0f, 0x0b,
]);

/** Returns true when the current JS/WASM engine supports WebAssembly SIMD128 (v128). */
export function detectWasmSimd128(): boolean {
  try {
    const wa = (globalThis as { WebAssembly?: { validate?: (bytes: Uint8Array) => boolean } }).WebAssembly;
    return typeof wa?.validate === 'function' && wa.validate(WASM_SIMD128_PROBE);
  } catch {
    return false;
  }
}

function forceScalarWasmByEnv(): boolean {
  const v = process.env['SPICEHAPPY_WASM_FORCE_SCALAR'];
  if (v === undefined) return false;
  const n = v.trim().toLowerCase();
  return n !== '' && n !== '0' && n !== 'false';
}

/**
 * Load the Emscripten ES6 WASM sparse solver with automatic SIMD128 -> Scalar fallback.
 * Fallback chain: WASM KLU SIMD128 -> WASM KLU Scalar -> (caller backend.ts) TS Dense.
 */
export async function createWasmSolver(distDir?: string, opts?: { forceScalar?: boolean }): Promise<WasmSparseSolver> {
  const path = await import('node:path');
  const { existsSync, readFileSync } = await import('node:fs');
  const { fileURLToPath, pathToFileURL } = await import('node:url');
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = distDir ?? path.resolve(here, '..', '..', '..', 'wasm', 'dist');
  const simdPath = path.join(root, 'sparse_solver.mjs');
  const scalarPath = path.join(root, 'sparse_solver_scalar.mjs');

  const forceScalar = Boolean(opts?.forceScalar) || forceScalarWasmByEnv();
  if (forceScalar && !existsSync(scalarPath)) {
    throw new Error(
      `Scalar WASM solver requested (SPICEHAPPY_WASM_FORCE_SCALAR) but ${scalarPath} does not exist`,
    );
  }

  const preferSimd = !forceScalar && detectWasmSimd128();
  const candidates = forceScalar
    ? [scalarPath]
    : preferSimd
      ? [simdPath, ...(existsSync(scalarPath) ? [scalarPath] : [])]
      : [...(existsSync(scalarPath) ? [scalarPath] : []), simdPath];

  const errors: string[] = [];
  for (const modulePath of candidates) {
    try {
      const mod = await import(pathToFileURL(modulePath).href);
      const wasmPath = modulePath.replace(/\.mjs$/i, '.wasm');
      const wasmBinary = existsSync(wasmPath) ? readFileSync(wasmPath) : undefined;
      const instance = await mod.default(wasmBinary ? { wasmBinary } : undefined);
      return new WasmSparseSolver(instance as EmscriptenModule);
    } catch (err) {
      errors.push(`${path.basename(modulePath)}: ${(err as Error)?.message ?? String(err)}`);
    }
  }
  throw new Error(
    `WASM solver not available (${candidates.join(', ')}): ${errors.join('; ')}. ` +
      'Run `pwsh -File wasm/build.ps1` first.',
  );
}

/**
 * Dense LU fallback (partial pivoting). For tiny circuits and unit tests only;
 * O(n^3) time / O(n^2) memory. Production paths should use the WASM solver.
 */
export class DenseSolver implements SparseSolver {
  private n = 0;
  private lu: Float64Array = new Float64Array(0);
  private piv: Int32Array = new Int32Array(0);
  private _realFactorEpoch = 0;

  get realFactorEpoch(): number {
    return this._realFactorEpoch;
  }

  factorize(n: number, indptr: Int32Array, indices: Int32Array, data: Float64Array): void {
    if (indptr.length !== n + 1) throw new Error('indptr length mismatch');
    const a = new Float64Array(n * n);
    for (let j = 0; j < n; j++) {
      for (let k = indptr[j]!; k < indptr[j + 1]!; k++) {
        const idx = indices[k]! * n + j;
        a[idx] = a[idx]! + data[k]!;
      }
    }
    const piv = new Int32Array(n);
    for (let i = 0; i < n; i++) piv[i] = i;
    for (let k = 0; k < n; k++) {
      let p = k;
      let best = Math.abs(a[k * n + k]!);
      for (let i = k + 1; i < n; i++) {
        const v = Math.abs(a[i * n + k]!);
        if (v > best) { best = v; p = i; }
      }
      if (!(best > 1e-18) || !Number.isFinite(best)) throw new Error('matrix is singular');
      if (p !== k) {
        for (let j = 0; j < n; j++) {
          const t = a[k * n + j]!; a[k * n + j] = a[p * n + j]!; a[p * n + j] = t;
        }
        const t = piv[k]!; piv[k] = piv[p]!; piv[p] = t;
      }
      const d = a[k * n + k]!;
      for (let i = k + 1; i < n; i++) {
        const f = a[i * n + k]! / d;
        a[i * n + k] = f;
        if (f === 0) continue;
        for (let j = k + 1; j < n; j++) a[i * n + j]! -= f * a[k * n + j]!;
      }
    }
    this.n = n;
    this.lu = a;
    this.piv = piv;
    this._realFactorEpoch++;
  }

  solve(b: Float64Array): Float64Array {
    const { n, lu, piv } = this;
    if (b.length !== n) throw new Error('rhs length mismatch');
    const y = new Float64Array(n);
    for (let i = 0; i < n; i++) y[i] = b[piv[i]!]!;
    for (let i = 0; i < n; i++) {
      let s = y[i]!;
      for (let j = 0; j < i; j++) s -= lu[i * n + j]! * y[j]!;
      y[i] = s;
    }
    for (let i = n - 1; i >= 0; i--) {
      let s = y[i]!;
      for (let j = i + 1; j < n; j++) s -= lu[i * n + j]! * y[j]!;
      y[i] = s / lu[i * n + i]!;
    }
    return y;
  }

  dispose(): void {
    this.lu = new Float64Array(0);
    this.piv = new Int32Array(0);
    this.n = 0;
    this._realFactorEpoch++;
  }
}

/**
 * Dense complex LU fallback for AC analysis. Same caveat as DenseSolver:
 * unit tests and small circuits; the WASM backend is the production path.
 */
export class DenseComplexSolver implements ComplexSparseSolver {
  private n = 0;
  private re = new Float64Array(0);
  private im = new Float64Array(0);
  private piv = new Int32Array(0);

  factorizeComplex(
    n: number,
    indptr: Int32Array,
    indices: Int32Array,
    reIn: Float64Array,
    imIn: Float64Array,
  ): void {
    if (indptr.length !== n + 1) throw new Error('indptr length mismatch');
    const re = new Float64Array(n * n);
    const im = new Float64Array(n * n);
    for (let j = 0; j < n; j++) {
      for (let k = indptr[j]!; k < indptr[j + 1]!; k++) {
        const idx = indices[k]! * n + j;
        re[idx] = re[idx]! + reIn[k]!;
        im[idx] = im[idx]! + imIn[k]!;
      }
    }
    const piv = new Int32Array(n);
    for (let i = 0; i < n; i++) piv[i] = i;

    for (let k = 0; k < n; k++) {
      let p = k;
      let best = Math.hypot(re[k * n + k]!, im[k * n + k]!);
      for (let i = k + 1; i < n; i++) {
        const v = Math.hypot(re[i * n + k]!, im[i * n + k]!);
        if (v > best) {
          best = v;
          p = i;
        }
      }
      if (!(best > 1e-18) || !Number.isFinite(best)) throw new Error('matrix is singular');
      if (p !== k) {
        for (let j = 0; j < n; j++) {
          const tr = re[k * n + j]!; re[k * n + j] = re[p * n + j]!; re[p * n + j] = tr;
          const ti = im[k * n + j]!; im[k * n + j] = im[p * n + j]!; im[p * n + j] = ti;
        }
        const t = piv[k]!; piv[k] = piv[p]!; piv[p] = t;
      }
      const dr = re[k * n + k]!;
      const di = im[k * n + k]!;
      const den = dr * dr + di * di;
      for (let i = k + 1; i < n; i++) {
        const ar = re[i * n + k]!;
        const ai = im[i * n + k]!;
        // f = a / d
        const fr = (ar * dr + ai * di) / den;
        const fi = (ai * dr - ar * di) / den;
        re[i * n + k] = fr;
        im[i * n + k] = fi;
        if (fr === 0 && fi === 0) continue;
        for (let j = k + 1; j < n; j++) {
          const br = re[k * n + j]!;
          const bi = im[k * n + j]!;
          re[i * n + j]! -= fr * br - fi * bi;
          im[i * n + j]! -= fr * bi + fi * br;
        }
      }
    }
    this.n = n;
    this.re = re;
    this.im = im;
    this.piv = piv;
  }

  solveComplex(bRe: Float64Array, bIm: Float64Array): { re: Float64Array; im: Float64Array } {
    const { n, re, im, piv } = this;
    if (bRe.length !== n || bIm.length !== n) throw new Error('rhs length mismatch');
    const yr = new Float64Array(n);
    const yi = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      yr[i] = bRe[piv[i]!]!;
      yi[i] = bIm[piv[i]!]!;
    }
    for (let i = 0; i < n; i++) {
      let sr = yr[i]!;
      let si = yi[i]!;
      for (let j = 0; j < i; j++) {
        const ar = re[i * n + j]!;
        const ai = im[i * n + j]!;
        sr -= ar * yr[j]! - ai * yi[j]!;
        si -= ar * yi[j]! + ai * yr[j]!;
      }
      yr[i] = sr;
      yi[i] = si;
    }
    for (let i = n - 1; i >= 0; i--) {
      let sr = yr[i]!;
      let si = yi[i]!;
      for (let j = i + 1; j < n; j++) {
        const ar = re[i * n + j]!;
        const ai = im[i * n + j]!;
        sr -= ar * yr[j]! - ai * yi[j]!;
        si -= ar * yi[j]! + ai * yr[j]!;
      }
      const dr = re[i * n + i]!;
      const di = im[i * n + i]!;
      const den = dr * dr + di * di;
      yr[i] = (sr * dr + si * di) / den;
      yi[i] = (si * dr - sr * di) / den;
    }
    return { re: yr, im: yi };
  }

  dispose(): void {
    this.re = new Float64Array(0);
    this.im = new Float64Array(0);
    this.piv = new Int32Array(0);
    this.n = 0;
  }
}
