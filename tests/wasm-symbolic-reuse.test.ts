/**
 * WASM symbolic-reuse ABI (spike): TS-side contract + NativeCircuit AC wiring.
 *
 * The committed `wasm/dist` artifact does not export `_slu_analyze_c` /
 * `_slu_factor_c` yet (build blocked: see audit/exec/perf-wasm-lu-spike.md), so
 * these tests use a fake Emscripten module and a pure-JS symbolic-reuse wrapper.
 * They pin the contract the rebuilt artifact must satisfy and the engine wiring:
 *   - old artifact (no new exports): supportsSymbolicReuse=false, old path works;
 *   - new artifact: analyzePattern once, numeric per frequency, sizes validated;
 *   - AC results via symbolic reuse are identical to the dense/old path;
 *   - any ABI failure falls back to a full factorization (never a wrong answer).
 */
import { describe, expect, it } from 'vitest';
import {
  DenseComplexSolver,
  WasmSparseSolver,
  type ComplexSparseSolver,
} from '../src/core/sim/sparse-solver.js';
import { NativeCircuit } from '../src/core/native/circuit.js';
import { parseNativeNetlist } from '../src/core/native/netlist.js';
import type { NativeEngineOptions } from '../src/core/native/circuit.js';

interface FakeCall {
  fn: string;
  args: number[];
}

/** Minimal Emscripten module stand-in: bump allocator + call log + heap access. */
class FakeEmscriptenModule {
  readonly calls: FakeCall[] = [];
  readonly writes: Array<{ ptr: number; kind: 'i32' | 'f64'; length: number }> = [];
  private next = 8;
  HEAP32 = new Int32Array(1 << 18);
  HEAPF64 = new Float64Array(1 << 18);
  _slu_analyze_c?: (n: number, nnz: number, indptr: number, indices: number, re: number, im: number) => number;
  _slu_factor_c?: (re: number, im: number) => number;
  _slu_pattern_n_c?: () => number;
  _slu_pattern_nnz_c?: () => number;

  constructor(withSymbolicAbi: boolean) {
    if (!withSymbolicAbi) return;
    // Assign in the constructor body: with useDefineForClassFields, field
    // initializers run before constructor parameter properties are assigned.
    this._slu_analyze_c = (n, nnz, indptr, indices, re, im) => {
      this.calls.push({ fn: '_slu_analyze_c', args: [n, nnz, indptr, indices, re, im] });
      this.writes.push({ ptr: indptr, kind: 'i32', length: n + 1 });
      this.writes.push({ ptr: indices, kind: 'i32', length: nnz });
      this.writes.push({ ptr: re, kind: 'f64', length: nnz });
      this.writes.push({ ptr: im, kind: 'f64', length: nnz });
      return 0;
    };
    this._slu_factor_c = (re, im) => {
      this.calls.push({ fn: '_slu_factor_c', args: [re, im] });
      return 0;
    };
    this._slu_pattern_n_c = () => 2;
    this._slu_pattern_nnz_c = () => 3;
  }

  _malloc(size: number): number {
    const ptr = this.next;
    this.next += Math.max(8, size + ((8 - (size % 8)) % 8));
    return ptr;
  }
  _free(_ptr: number): void {}

  _slu_factorize(): number {
    this.calls.push({ fn: '_slu_factorize', args: [] });
    return 0;
  }
  _slu_solve(_b: number, _x: number): number {
    this.calls.push({ fn: '_slu_solve', args: [] });
    return 0;
  }
  _slu_dispose(): void {
    this.calls.push({ fn: '_slu_dispose', args: [] });
  }
  _slu_last_error(): number {
    return 0;
  }
  _slu_factorize_c(n: number, nnz: number, indptr: number, indices: number, re: number, im: number): number {
    this.calls.push({ fn: '_slu_factorize_c', args: [n, nnz, indptr, indices, re, im] });
    this.writes.push({ ptr: indptr, kind: 'i32', length: n + 1 });
    this.writes.push({ ptr: indices, kind: 'i32', length: nnz });
    this.writes.push({ ptr: re, kind: 'f64', length: nnz });
    this.writes.push({ ptr: im, kind: 'f64', length: nnz });
    return 0;
  }
  _slu_solve_c(bRe: number, bIm: number, xRe: number, xIm: number): number {
    this.calls.push({ fn: '_slu_solve_c', args: [bRe, bIm, xRe, xIm] });
    // write zeros as the solution: enough for the TS-side contract tests
    this.HEAPF64.fill(0, xRe >> 3, (xRe >> 3) + 2);
    this.HEAPF64.fill(0, xIm >> 3, (xIm >> 3) + 2);
    return 0;
  }
  _slu_dispose_c(): void {
    this.calls.push({ fn: '_slu_dispose_c', args: [] });
  }
  _slu_last_error_c(): number {
    return 0;
  }
}

const TRIDIAG = {
  n: 3,
  indptr: Int32Array.from([0, 2, 5, 7]),
  indices: Int32Array.from([0, 1, 0, 1, 2, 1, 2]),
  re: Float64Array.from([2, -1, -1, 2, -1, -1, 2]),
  im: Float64Array.from([0.1, 0, 0, 0.2, 0, 0, 0.3]),
};

describe('WasmSparseSolver symbolic-reuse ABI (contract)', () => {
  it('old artifact (no new exports): supportsSymbolicReuse=false + actionable error', () => {
    const mod = new FakeEmscriptenModule(false);
    const solver = new WasmSparseSolver(mod as never);
    expect(solver.supportsSymbolicReuse).toBe(false);
    expect(() => solver.analyzePatternComplex(3, TRIDIAG.indptr, TRIDIAG.indices, TRIDIAG.re, TRIDIAG.im)).toThrow(
      /symbolic-reuse ABI/,
    );
    // old full factorization still works
    solver.factorizeComplex(3, TRIDIAG.indptr, TRIDIAG.indices, TRIDIAG.re, TRIDIAG.im);
    expect(mod.calls.some((c) => c.fn === '_slu_factorize_c')).toBe(true);
    expect(() => solver.factorizeNumericComplex(TRIDIAG.re, TRIDIAG.im)).toThrow(/no analyzed pattern/);
  });

  it('new artifact: analyze once uploads pattern; numeric factor only uploads values', () => {
    const mod = new FakeEmscriptenModule(true);
    const solver = new WasmSparseSolver(mod as never);
    expect(solver.supportsSymbolicReuse).toBe(true);

    solver.analyzePatternComplex(3, TRIDIAG.indptr, TRIDIAG.indices, TRIDIAG.re, TRIDIAG.im);
    const analyze = mod.calls.find((c) => c.fn === '_slu_analyze_c')!;
    expect(analyze.args.slice(0, 2)).toEqual([3, 7]);
    const [, , pIndptr, pIndices, pRe, pIm] = analyze.args;
    expect(Array.from(mod.HEAP32.subarray(pIndptr >> 2, (pIndptr >> 2) + 4))).toEqual([0, 2, 5, 7]);
    expect(Array.from(mod.HEAP32.subarray(pIndices >> 2, (pIndices >> 2) + 7))).toEqual([0, 1, 0, 1, 2, 1, 2]);
    expect(mod.HEAPF64[pRe >> 3]).toBeCloseTo(2, 15);
    expect(mod.HEAPF64[(pIm >> 3) + 3]).toBeCloseTo(0.2, 15);

    // per-frequency numeric factorization: values only (no pattern upload)
    const re2 = Float64Array.from(TRIDIAG.re, (v) => v * 1.5);
    solver.factorizeNumericComplex(re2, TRIDIAG.im);
    const numeric = mod.calls.filter((c) => c.fn === '_slu_factor_c');
    expect(numeric).toHaveLength(1);
    expect(numeric[0]!.args).toHaveLength(2);
    expect(Array.from(mod.HEAPF64.subarray(numeric[0]!.args[0]! >> 3, (numeric[0]!.args[0]! >> 3) + 7)).map((v) => +v.toFixed(12))).toEqual(
      Array.from(re2).map((v) => +v.toFixed(12)),
    );

    // wrong nnz rejected before crossing the ABI
    expect(() => solver.factorizeNumericComplex(Float64Array.from([1, 2]), TRIDIAG.im)).toThrow(/analyzed nnz/);
    // a full factorize invalidates the cached pattern
    solver.factorizeComplex(3, TRIDIAG.indptr, TRIDIAG.indices, TRIDIAG.re, TRIDIAG.im);
    expect(() => solver.factorizeNumericComplex(TRIDIAG.re, TRIDIAG.im)).toThrow(/no analyzed pattern/);
  });
});

/** Pure-JS solver exposing the symbolic-reuse contract on top of DenseComplexSolver. */
class JsSymbolicReuseSolver implements ComplexSparseSolver {
  readonly supportsSymbolicReuse = true;
  readonly counts = { analyze: 0, numeric: 0, full: 0 };
  private readonly inner = new DenseComplexSolver();
  private pattern: { n: number; indptr: Int32Array; indices: Int32Array; nnz: number } | undefined;
  /** when set, numeric factorization always throws (fallback path test). */
  constructor(private readonly failNumeric = false) {}

  analyzePatternComplex(n: number, indptr: Int32Array, indices: Int32Array, re: Float64Array, im: Float64Array): void {
    this.counts.analyze++;
    this.pattern = { n, indptr: Int32Array.from(indptr), indices: Int32Array.from(indices), nnz: re.length };
    // Dense has no symbolic phase; factorization happens in the numeric step.
  }
  factorizeNumericComplex(re: Float64Array, im: Float64Array): void {
    this.counts.numeric++;
    if (this.failNumeric) throw new Error('simulated ABI failure');
    const p = this.pattern!;
    this.inner.factorizeComplex(p.n, p.indptr, p.indices, re, im);
  }
  factorizeComplex(n: number, indptr: Int32Array, indices: Int32Array, re: Float64Array, im: Float64Array): void {
    this.counts.full++;
    this.inner.factorizeComplex(n, indptr, indices, re, im);
  }
  solveComplex(bRe: Float64Array, bIm: Float64Array): { re: Float64Array; im: Float64Array } {
    return this.inner.solveComplex(bRe, bIm);
  }
  dispose(): void {
    this.inner.dispose();
  }
}

const RC_AC = `* rc ac symbolic reuse
V1 in 0 AC 1
R1 in out 1k
C1 out 0 1u
.ac dec 10 1 1meg
.end
`;

function runAc(createComplexSolver: () => ComplexSparseSolver) {
  const parsed = parseNativeNetlist(RC_AC);
  const opts: NativeEngineOptions = { createComplexSolver, ownsSolvers: true };
  const circuit = new NativeCircuit(parsed, opts);
  try {
    return circuit.acSweep(1, 1e6, 10, 'dec');
  } finally {
    circuit.dispose();
  }
}

describe('NativeCircuit AC wiring with symbolic reuse', () => {
  it('symbolic reuse gives bit-identical results to the old per-frequency path', () => {
    const reuseSolver = new JsSymbolicReuseSolver();
    const oldPath = runAc(() => new DenseComplexSolver());
    const reused = runAc(() => reuseSolver);
    expect(reuseSolver.counts.analyze).toBe(1);
    expect(reuseSolver.counts.numeric).toBeGreaterThan(1);
    expect(reuseSolver.counts.full).toBe(1); // the first frequency uses the builder path
    let maxAbs = 0;
    for (const name of Object.keys(oldPath.voltages)) {
      const a = oldPath.voltages[name]!;
      const b = reused.voltages[name]!;
      for (let i = 0; i < a.re.length; i++) {
        maxAbs = Math.max(maxAbs, Math.abs(a.re[i]! - b.re[i]!), Math.abs(a.im[i]! - b.im[i]!));
      }
    }
    expect(maxAbs).toBeLessThan(1e-12);
  });

  it('ABI failure falls back to a full factorization and still returns the right answer', () => {
    const failing = new JsSymbolicReuseSolver(true);
    const oldPath = runAc(() => new DenseComplexSolver());
    const out = runAc(() => failing);
    expect(failing.counts.analyze).toBe(1);
    expect(failing.counts.numeric).toBe(1);
    expect(failing.counts.full).toBeGreaterThan(0); // fallback used at least once
    const vOld = oldPath.voltages['out']!;
    const vNew = out.voltages['out']!;
    let maxAbs = 0;
    for (let i = 0; i < vOld.re.length; i++) {
      maxAbs = Math.max(maxAbs, Math.abs(vOld.re[i]! - vNew.re[i]!), Math.abs(vOld.im[i]! - vNew.im[i]!));
    }
    expect(maxAbs).toBeLessThan(1e-12);
  });

  it('solver without the new methods keeps the old path (no analyze calls)', () => {
    const plain = new DenseComplexSolver();
    let analyzeCalls = 0;
    const wrapper: ComplexSparseSolver = {
      factorizeComplex: plain.factorizeComplex.bind(plain),
      solveComplex: plain.solveComplex.bind(plain),
      dispose: plain.dispose.bind(plain),
      analyzePatternComplex: () => {
        analyzeCalls++;
        throw new Error('should not be called');
      },
    };
    const out = runAc(() => wrapper);
    expect(analyzeCalls).toBe(0);
    expect(out.freqs.length).toBeGreaterThan(1);
  });
});
