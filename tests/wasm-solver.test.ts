/**
 * 审计 P1-4：WASM 稀疏求解器此前零自动化测试（`sparse-solver.test.ts` 只覆盖
 * DenseSolver）。这里直接加载已入库的 `wasm/dist/*` 产物，验证 ABI 契约：
 *  - 3×3 线性系统残差、与 DenseSolver 结果一致
 *  - 奇异矩阵必须拒绝（不能返回垃圾解）
 *  - 1×1 复数方程（AC 路径）
 *  - 产物缺失时给出可执行的构建提示
 *  - WASM 不可用时 DenseSolver 回退路径带 warning
 */
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createWasmSolver, detectWasmSimd128, DenseSolver } from '../src/core/sim/sparse-solver.js';
import { loadNativeBackend } from '../src/core/native/backend.js';
import { simulate } from '../src/core/sim/execute.js';

const DIST = path.resolve(import.meta.dirname, '..', 'wasm', 'dist');
const ARTIFACTS = [path.join(DIST, 'sparse_solver.mjs'), path.join(DIST, 'sparse_solver.wasm')];
const artifactsPresent = ARTIFACTS.every((file) => existsSync(file));
const describeWasm = artifactsPresent ? describe : describe.skip;

interface Csc {
  indptr: Int32Array;
  indices: Int32Array;
  data: Float64Array;
}

/** Tridiagonal matrix: 2 on the diagonal, -1 off (SPD, well conditioned). */
function tridiagonal(n: number): Csc {
  const indptr = new Int32Array(n + 1);
  const indices: number[] = [];
  const data: number[] = [];
  let p = 0;
  for (let j = 0; j < n; j++) {
    indptr[j] = p;
    if (j > 0) { indices.push(j - 1); data.push(-1); p++; }
    indices.push(j); data.push(2); p++;
    if (j + 1 < n) { indices.push(j + 1); data.push(-1); p++; }
  }
  indptr[n] = p;
  return { indptr, indices: Int32Array.from(indices), data: Float64Array.from(data) };
}

/** max |A x − b| for the tridiagonal matrix above. */
function residual(n: number, x: Float64Array, b: Float64Array): number {
  let worst = 0;
  for (let i = 0; i < n; i++) {
    let s = 2 * x[i]!;
    if (i > 0) s -= x[i - 1]!;
    if (i + 1 < n) s -= x[i + 1]!;
    worst = Math.max(worst, Math.abs(s - b[i]!));
  }
  return worst;
}

describeWasm('WASM sparse solver (artifacts present)', () => {
  it('loads the committed Emscripten module', async () => {
    const solver = await createWasmSolver();
    expect(solver).toBeDefined();
    solver.dispose();
  });

  it('solves a 3x3 system with machine-precision residual', async () => {
    const n = 3;
    const m = tridiagonal(n);
    const b = Float64Array.from([1, 0, 0]);
    const solver = await createWasmSolver();
    try {
      solver.factorize(n, m.indptr, m.indices, m.data);
      const x = solver.solve(b);
      expect(residual(n, x, b)).toBeLessThan(1e-12);
      expect(x[0]).toBeCloseTo(0.75, 12);
      expect(x[1]).toBeCloseTo(0.5, 12);
      expect(x[2]).toBeCloseTo(0.25, 12);
    } finally {
      solver.dispose();
    }
  });

  it('agrees with the DenseSolver reference on a 20x20 system', async () => {
    const n = 20;
    const m = tridiagonal(n);
    const b = Float64Array.from({ length: n }, (_, i) => Math.sin(i + 1));
    const wasm = await createWasmSolver();
    const dense = new DenseSolver();
    try {
      wasm.factorize(n, m.indptr, m.indices, m.data);
      dense.factorize(n, m.indptr, m.indices, m.data);
      const xw = wasm.solve(b);
      const xd = dense.solve(b);
      let worst = 0;
      for (let i = 0; i < n; i++) worst = Math.max(worst, Math.abs(xw[i]! - xd[i]!));
      expect(worst).toBeLessThan(1e-12);
      expect(residual(n, xw, b)).toBeLessThan(1e-12);
    } finally {
      wasm.dispose();
      dense.dispose();
    }
  });

  it('rejects a singular matrix instead of returning a solution', async () => {
    // [[1,1],[1,1]] 的 CSC 表示
    const indptr = Int32Array.from([0, 2, 4]);
    const indices = Int32Array.from([0, 1, 0, 1]);
    const data = Float64Array.from([1, 1, 1, 1]);
    const solver = await createWasmSolver();
    try {
      expect(() => solver.factorize(2, indptr, indices, data)).toThrow(/singular|factorization failed/i);
    } finally {
      solver.dispose();
    }
  });

  it('solves a 1x1 complex system (AC ABI)', async () => {
    const solver = await createWasmSolver();
    try {
      // (1 + 2i) x = 3 + 4i → x = 11/5 − 2/5 i = 2.2 − 0.4i
      solver.factorizeComplex(1, Int32Array.from([0, 1]), Int32Array.from([0]), Float64Array.from([1]), Float64Array.from([2]));
      const x = solver.solveComplex(Float64Array.from([3]), Float64Array.from([4]));
      expect(x.re[0]).toBeCloseTo(2.2, 12);
      expect(x.im[0]).toBeCloseTo(-0.4, 12);
    } finally {
      solver.dispose();
    }
  });

  it('reuses one factorization across multiple right-hand sides', async () => {
    const n = 10;
    const m = tridiagonal(n);
    const solver = await createWasmSolver();
    try {
      solver.factorize(n, m.indptr, m.indices, m.data);
      for (let k = 0; k < 5; k++) {
        const b = Float64Array.from({ length: n }, (_, i) => (i === k ? 1 : 0));
        expect(residual(n, solver.solve(b), b)).toBeLessThan(1e-12);
      }
    } finally {
      solver.dispose();
    }
  });

  it('reports an actionable error when the artifact directory is wrong', async () => {
    await expect(createWasmSolver(path.join(DIST, '..', 'dist-does-not-exist'))).rejects.toThrow(/wasm\/build\.ps1/);
  });
});

describeWasm('WASM artifacts sanity', () => {
  it('keeps the compiled wasm artifact non-trivially sized', () => {
    // CI 侧另按 sha256 校验（.github/workflows/ci.yml）；这里只防止空文件/占位。
    const wasm = statSync(path.join(DIST, 'sparse_solver.wasm'));
    const glue = statSync(path.join(DIST, 'sparse_solver.mjs'));
    expect(wasm.size).toBeGreaterThan(100_000);
    expect(glue.size).toBeGreaterThan(5_000);
  });
});

describe('WASM unavailable → dense fallback', () => {
  it('SPICEHAPPY_DISABLE_WASM=1 makes loadNativeBackend warn', async () => {
    const previous = process.env['SPICEHAPPY_DISABLE_WASM'];
    process.env['SPICEHAPPY_DISABLE_WASM'] = '1';
    try {
      const backend = await loadNativeBackend();
      expect(backend.warning).toMatch(/dense fallback/);
      expect(backend.warning).toMatch(/SPICEHAPPY_DISABLE_WASM/);
      backend.dispose();
    } finally {
      if (previous === undefined) delete process.env['SPICEHAPPY_DISABLE_WASM'];
      else process.env['SPICEHAPPY_DISABLE_WASM'] = previous;
    }
  });

  it('simulate surfaces the fallback warning on the native run path', async () => {
    const previous = process.env['SPICEHAPPY_DISABLE_WASM'];
    process.env['SPICEHAPPY_DISABLE_WASM'] = '1';
    try {
      const result = await simulate({
        circuit: { kind: 'netlist-text', name: 'rc.cir', text: 'V1 in 0 5\nR1 in out 1k\nC1 out 0 1u\n.op\n.end\n' },
        solvers: ['native'],
      });
      expect(result.status).toBe('ok');
      expect(result.warnings.some((w) => /dense fallback/.test(w))).toBe(true);
    } finally {
      if (previous === undefined) delete process.env['SPICEHAPPY_DISABLE_WASM'];
      else process.env['SPICEHAPPY_DISABLE_WASM'] = previous;
    }
  });

  it('uses SuiteSparse KLU backend and supports SIMD128 -> Scalar WASM fallback with bit-exact parity', async () => {
    expect(detectWasmSimd128()).toBe(true);
    const simdSolver = await createWasmSolver();
    expect(simdSolver.backendName).toBe('klu');
    expect(simdSolver.hasSimd128).toBe(true);
    expect(simdSolver.tier).toBe('klu-simd');

    const prev = process.env['SPICEHAPPY_WASM_FORCE_SCALAR'];
    process.env['SPICEHAPPY_WASM_FORCE_SCALAR'] = '1';
    let scalarSolver;
    try {
      scalarSolver = await createWasmSolver();
      expect(scalarSolver.backendName).toBe('klu');
      expect(scalarSolver.hasSimd128).toBe(false);
      expect(scalarSolver.tier).toBe('klu-scalar');

      const n = 4;
      const indptr = Int32Array.from([0, 3, 5, 7, 8]);
      const indices = Int32Array.from([0, 1, 3, 0, 1, 1, 2, 0]);
      const data = Float64Array.from([2.0, -1.0, 1.0, -1.0, 3.0, -0.5, 4.0, 1.0]);
      const b = Float64Array.from([1.0, 2.0, 3.0, 5.0]);

      simdSolver.analyzePattern(n, indptr, indices, data);
      scalarSolver.analyzePattern(n, indptr, indices, data);
      const xSimd = simdSolver.solve(b);
      const xScalar = scalarSolver.solve(b);
      for (let i = 0; i < n; i++) expect(xScalar[i]).toBe(xSimd[i]);

      const data2 = Float64Array.from([2.5, -1.0, 1.0, -1.0, 3.5, -0.5, 4.2, 1.0]);
      expect(simdSolver.factorizeNumeric(data2)).toBe(true);
      expect(scalarSolver.factorizeNumeric(data2)).toBe(true);
      const xSimd2 = simdSolver.solve(b);
      const xScalar2 = scalarSolver.solve(b);
      for (let i = 0; i < n; i++) expect(xScalar2[i]).toBe(xSimd2[i]);
    } finally {
      if (prev === undefined) delete process.env['SPICEHAPPY_WASM_FORCE_SCALAR'];
      else process.env['SPICEHAPPY_WASM_FORCE_SCALAR'] = prev;
      scalarSolver?.dispose();
      simdSolver.dispose();
    }
  });
});
