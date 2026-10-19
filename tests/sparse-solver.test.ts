import { describe, expect, it } from 'vitest';
import { DenseSolver } from '../src/core/sim/sparse-solver.js';

/** Build CSC for a tridiagonal matrix with 2 on the diagonal and -1 off. */
function tridiagonal(n: number) {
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

function residual(n: number, m: ReturnType<typeof tridiagonal>, x: Float64Array, b: Float64Array): number {
  let worst = 0;
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < n; j++) {
      // dense A from the tridiagonal pattern
      const v = i === j ? 2 : Math.abs(i - j) === 1 ? -1 : 0;
      s += v * x[j]!;
    }
    worst = Math.max(worst, Math.abs(s - b[i]!));
  }
  return worst;
}

describe('DenseSolver fallback', () => {
  it('solves a 3x3 system', () => {
    const n = 3;
    const m = tridiagonal(n);
    const b = Float64Array.from([1, 0, 0]);
    const s = new DenseSolver();
    s.factorize(n, m.indptr, m.indices, m.data);
    const x = s.solve(b);
    expect(residual(n, m, x, b)).toBeLessThan(1e-12);
    expect(x[0]).toBeCloseTo(0.75, 12);
    expect(x[1]).toBeCloseTo(0.5, 12);
    expect(x[2]).toBeCloseTo(0.25, 12);
  });

  it('reuses the factorization across RHS vectors', () => {
    const n = 20;
    const m = tridiagonal(n);
    const s = new DenseSolver();
    s.factorize(n, m.indptr, m.indices, m.data);
    for (const b of [Float64Array.from({ length: n }, (_, i) => (i === 0 ? 1 : 0)),
                     Float64Array.from({ length: n }, (_, i) => (i === n - 1 ? 1 : 0))]) {
      const x = s.solve(b);
      expect(residual(n, m, x, b)).toBeLessThan(1e-12);
    }
  });
});
