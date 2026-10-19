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
