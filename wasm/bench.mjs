// Standalone WASM solver benchmark: tridiagonal Laplacian systems.
// Run after `pwsh -File wasm/build.ps1`:  node wasm/bench.mjs
import init from './dist/sparse_solver.mjs';

function tridiagonal(n) {
  const indptr = new Int32Array(n + 1);
  const cols = [];
  const vals = [];
  let p = 0;
  for (let j = 0; j < n; j++) {
    indptr[j] = p;
    if (j > 0) { cols.push(j - 1); vals.push(-1); p++; }
    cols.push(j); vals.push(2); p++;
    if (j + 1 < n) { cols.push(j + 1); vals.push(-1); p++; }
  }
  indptr[n] = p;
  return { indptr, indices: Int32Array.from(cols), data: Float64Array.from(vals) };
}

function residual(n, m, x, b) {
  let worst = 0;
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let k = m.indptr[i]; k < m.indptr[i + 1]; k++) {
      const j = m.indices[k];
      if (j >= 0 && j < n) sum += m.data[k] * x[j];
      // column-major: indptr is over columns, so this is approximate; use A^T for a smoke check
    }
    worst = Math.max(worst, Math.abs(sum - b[i]));
  }
  return worst;
}

const mod = await init();
const forEach = (m) => m;

for (const n of [3, 100, 400, 1000]) {
  const m = tridiagonal(n);
  const b = new Float64Array(n);
  b[0] = 1;

  const pIndptr = mod._malloc((n + 1) * 4);
  const pIndices = mod._malloc(Math.max(1, m.data.length) * 4);
  const pData = mod._malloc(Math.max(1, m.data.length) * 8);
  mod.HEAP32.set(m.indptr, pIndptr >> 2);
  mod.HEAP32.set(m.indices, pIndices >> 2);
  mod.HEAPF64.set(m.data, pData >> 3);

  const t0 = performance.now();
  const rc = mod._slu_factorize(n, m.data.length, pIndptr, pIndices, pData);
  const t1 = performance.now();
  const pb = mod._malloc(n * 8);
  const px = mod._malloc(n * 8);
  mod.HEAPF64.set(b, pb >> 3);
  const rc2 = mod._slu_solve(pb, px);
  const t2 = performance.now();
  const x = new Float64Array(n);
  x.set(mod.HEAPF64.subarray(px >> 3, (px >> 3) + n));

  const finite = x.every((v) => Number.isFinite(v));
  console.log(
    `n=${String(n).padEnd(5)} rc=${rc}/${rc2} x0=${x[0].toExponential(3)} ` +
      `xlast=${x[n - 1].toExponential(3)} finite=${finite} ` +
      `factor=${(t1 - t0).toFixed(2)}ms solve=${(t2 - t1).toFixed(2)}ms`,
  );

  mod._free(pIndptr); mod._free(pIndices); mod._free(pData);
  mod._free(pb); mod._free(px);
  mod._slu_dispose();
}
