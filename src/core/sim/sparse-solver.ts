/**
 * Sparse solver boundary for the native/WASM simulation backend.
 *
 * A is CSC (0-based): indptr[n+1], indices[nnz], data[nnz].
 * The solver is a leaf dependency: it knows nothing about netlists or devices.
 */
export interface SparseSolver {
  factorize(n: number, indptr: Int32Array, indices: Int32Array, data: Float64Array): void;
  solve(b: Float64Array): Float64Array;
  dispose(): void;
}

interface EmscriptenModule {
  _malloc(size: number): number;
  _free(ptr: number): void;
  _slu_factorize(n: number, nnz: number, indptr: number, indices: number, data: number): number;
  _slu_solve(b: number, x: number): number;
  _slu_dispose(): void;
  _slu_last_error(): number;
  HEAP32: Int32Array;
  HEAPF64: Float64Array;
}

function errName(code: number): string {
  if (code === 1) return 'singular or factorization failed';
  if (code === 2) return 'invalid arguments';
  if (code === 3) return 'out of memory';
  return `error ${code}`;
}

export class WasmSparseSolver implements SparseSolver {
  private n = 0;
  private disposed = false;

  constructor(private readonly mod: EmscriptenModule) {}

  factorize(n: number, indptr: Int32Array, indices: Int32Array, data: Float64Array): void {
    if (this.disposed) throw new Error('solver disposed');
    if (indptr.length !== n + 1) throw new Error(`indptr length ${indptr.length} != n+1 (${n + 1})`);
    if (indices.length !== data.length) throw new Error('indices/data length mismatch');

    const nnz = data.length;
    const pIndptr = this.mod._malloc((n + 1) * 4);
    const pIndices = this.mod._malloc(Math.max(1, nnz) * 4);
    const pData = this.mod._malloc(Math.max(1, nnz) * 8);
    try {
      this.mod.HEAP32.set(indptr, pIndptr >> 2);
      this.mod.HEAP32.set(indices, pIndices >> 2);
      this.mod.HEAPF64.set(data, pData >> 3);
      const rc = this.mod._slu_factorize(n, nnz, pIndptr, pIndices, pData);
      if (rc !== 0) throw new Error(`factorize failed: ${errName(rc)}`);
      this.n = n;
    } finally {
      this.mod._free(pIndptr);
      this.mod._free(pIndices);
      this.mod._free(pData);
    }
  }

  solve(b: Float64Array): Float64Array {
    if (this.disposed) throw new Error('solver disposed');
    if (b.length !== this.n) throw new Error(`rhs length ${b.length} != n (${this.n})`);
    const pb = this.mod._malloc(this.n * 8);
    const px = this.mod._malloc(this.n * 8);
    try {
      this.mod.HEAPF64.set(b, pb >> 3);
      const rc = this.mod._slu_solve(pb, px);
      if (rc !== 0) throw new Error(`solve failed: ${errName(rc)}`);
      const x = new Float64Array(this.n);
      x.set(this.mod.HEAPF64.subarray(px >> 3, (px >> 3) + this.n));
      return x;
    } finally {
      this.mod._free(pb);
      this.mod._free(px);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.mod._slu_dispose();
    this.disposed = true;
  }
}

/** Load the Emscripten ES6 module produced by wasm/build.ps1. */
export async function createWasmSolver(distDir?: string): Promise<WasmSparseSolver> {
  const path = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const root = distDir ?? path.resolve(import.meta.dirname, '..', '..', '..', 'wasm', 'dist');
  const modulePath = path.join(root, 'sparse_solver.mjs');
  try {
    const mod = await import(pathToFileURL(modulePath).href);
    const instance = await mod.default();
    return new WasmSparseSolver(instance as EmscriptenModule);
  } catch (err) {
    throw new Error(
      `WASM solver not available (${modulePath}): ${(err as Error).message}. ` +
        'Run `pwsh -File wasm/build.ps1` first.',
    );
  }
}

/**
 * Dense LU fallback (partial pivoting). For tiny circuits and unit tests only;
 * O(n^3) time / O(n^2) memory. Production paths should use the WASM solver.
 */
export class DenseSolver implements SparseSolver {
  private n = 0;
  private lu: Float64Array = new Float64Array(0);
  private piv: Int32Array = new Int32Array(0);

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
      if (best < 1e-14) throw new Error('matrix is singular');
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
  }
}
