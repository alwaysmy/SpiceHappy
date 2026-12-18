/**
 * High-performance zero-allocation dense linear solvers and SPICE3-standard
 * nonlinear junction/MOSFET limiting routines for the native MNA engine.
 *
 * For small-to-medium circuits (N <= 64, which covers the vast majority of
 * analog, amplifier, and switching power converter topologies), in-place dense
 * LU with zero-skipping on flat Float64Arrays completely eliminates CSC
 * hashing/sorting, Map allocations, and JS<->WASM marshaling overhead.
 */

const SQRT2 = Math.SQRT2;

/**
 * SPICE3f5 `DEVpnjlim`: logarithmic junction voltage limiting.
 *
 * Dampens large positive excursions above `vcrit` (where exp(v/vt) overflows
 * or causes Newton overshoot), while allowing reverse-bias transitions to
 * jump directly in 1 iteration instead of crawling at 0.2 V/iter.
 */
export function pnjlim(vnew: number, vold: number, vt: number, vcrit: number): number {
  if (vnew > vcrit && Math.abs(vnew - vold) > 2 * vt) {
    const maxStep = 10 * vt;
    if (vold > 0) {
      const arg = 1 + (vnew - vold) / vt;
      if (arg > 0) {
        const dv = vt * Math.log(arg);
        return vold + (dv > maxStep ? maxStep : dv < -maxStep ? -maxStep : dv);
      }
      return vcrit > 0 ? vcrit : Math.min(maxStep, Math.max(vt, 0.5 * vnew));
    }
    const logV = vnew > vt ? vt * Math.log(vnew / vt) : 0.5 * vnew;
    const cap = vcrit > 0 ? Math.min(maxStep, vcrit * 0.65) : maxStep;
    const stepped = Math.min(cap, Math.max(logV, Math.min(vnew, 2 * vt)));
    return stepped > 0 ? stepped : Math.min(vnew, vt);
  }
  return vnew;
}

/** Compute SPICE critical voltage `vcrit = vt * ln(vt / (sqrt(2) * isat))`. */
export function diodeVcrit(nvt: number, isat: number): number {
  const ratio = nvt / (SQRT2 * Math.max(isat, 1e-30));
  return ratio > 1 ? nvt * Math.log(ratio) : 0;
}

/**
 * Diode junction voltage limiter supporting both forward Shockley exponential
 * and optional reverse Zener/avalanche breakdown (`bv > 0`).
 */
export function limitDiode(
  vnew: number,
  vold: number,
  nvt: number,
  vcrit: number,
  bv: number,
  vcritBv: number,
): number {
  let v = pnjlim(vnew, vold, nvt, vcrit);
  if (bv > 0 && (v < -bv || vold < -bv)) {
    const revNew = -(v + bv);
    const revOld = -(vold + bv);
    const revLim = pnjlim(revNew, revOld, nvt, vcritBv);
    v = -bv - revLim;
  }
  // Guard extreme non-finite/huge swings from singular intermediate steps.
  if (v > 50) v = 50;
  else if (v < -1e4) v = -1e4;
  return v;
}

/**
 * SPICE3f5 `DEVfetlim`: smooth MOSFET Vgs step limiting around threshold `vto`.
 */
export function fetlim(vnew: number, vold: number, vto: number): number {
  const vtsthi = Math.abs(2 * (vold - vto)) + 2;
  const vtstlo = vtsthi * 0.5 + 2;
  const vtox = vto + 3.5;
  const delv = vnew - vold;

  if (vold >= vto) {
    if (vold >= vtox) {
      if (delv <= 0) {
        if (vnew >= vtox) {
          if (-delv > vtstlo) return vold - vtstlo;
        } else {
          return Math.max(vnew, vto + 2);
        }
      } else if (delv >= vtsthi) {
        return vold + vtsthi;
      }
    } else if (delv <= 0) {
      return Math.max(vnew, vto - 0.5);
    } else {
      return Math.min(vnew, vto + 4);
    }
  } else if (delv <= 0) {
    if (-delv > vtsthi) return vold - vtsthi;
  } else {
    const vtemp = vto + 0.5;
    if (vnew > vtemp) return vtemp;
  }
  return vnew;
}

/** Gentle step cap for MOSFET Vds (avoids slow 0.2 V crawling across rail swings). */
export function limitVds(vnew: number, vold: number): number {
  const maxStep = Math.max(2.0, Math.abs(vold) * 0.5 + 2.0);
  const dv = vnew - vold;
  if (dv > maxStep) return vold + maxStep;
  if (dv < -maxStep) return vold - maxStep;
  return vnew;
}

/**
 * In-place dense LU factorization with partial pivoting on a row-major
 * `Float64Array` of size `n * n`.
 *
 * Returns `false` if the matrix is singular or produces non-finite pivots.
 */
let nzColsBuf = new Int32Array(256);

export function denseLuFactorInPlace(A: Float64Array, n: number, ipiv: Int32Array): boolean {
  if (n > nzColsBuf.length) nzColsBuf = new Int32Array(n);
  const nzCols = nzColsBuf;
  for (let k = 0; k < n; k++) {
    let pivRow = k;
    let pivAbs = Math.abs(A[k * n + k]!);
    for (let i = k + 1; i < n; i++) {
      const v = Math.abs(A[i * n + k]!);
      if (v > pivAbs) {
        pivAbs = v;
        pivRow = i;
      }
    }
    if (!(pivAbs > 1e-18) || !Number.isFinite(pivAbs)) return false;
    ipiv[k] = pivRow;

    const kOff = k * n;
    if (pivRow !== k) {
      const pOff = pivRow * n;
      for (let j = 0; j < n; j++) {
        const tmp = A[kOff + j]!;
        A[kOff + j] = A[pOff + j]!;
        A[pOff + j] = tmp;
      }
    }

    const invPiv = 1.0 / A[kOff + k]!;
    let nzLen = 0;
    for (let j = k + 1; j < n; j++) {
      if (A[kOff + j]! !== 0) nzCols[nzLen++] = j;
    }
    for (let i = k + 1; i < n; i++) {
      const iOff = i * n;
      const lik = A[iOff + k]!;
      if (lik === 0) continue; // Exploit MNA sparsity inside dense storage
      const factor = lik * invPiv;
      A[iOff + k] = factor;
      for (let p = 0; p < nzLen; p++) {
        const j = nzCols[p]!;
        A[iOff + j]! -= factor * A[kOff + j]!;
      }
    }
  }
  return true;
}

/**
 * In-place forward + backward substitution using the LU factors produced by
 * `denseLuFactorInPlace`. Overwrites `b` with the solution `x`.
 */
export function denseLuSolveInPlace(
  lu: Float64Array,
  n: number,
  ipiv: Int32Array,
  b: Float64Array,
): void {
  // Apply row permutations
  for (let k = 0; k < n; k++) {
    const p = ipiv[k]!;
    if (p !== k) {
      const tmp = b[k]!;
      b[k] = b[p]!;
      b[p] = tmp;
    }
  }
  // Forward substitution: L y = P b (unit diagonal on L)
  for (let i = 1; i < n; i++) {
    const iOff = i * n;
    let sum = b[i]!;
    for (let j = 0; j < i; j++) {
      const lij = lu[iOff + j]!;
      if (lij !== 0) sum -= lij * b[j]!;
    }
    b[i] = sum;
  }
  // Backward substitution: U x = y
  for (let i = n - 1; i >= 0; i--) {
    const iOff = i * n;
    let sum = b[i]!;
    for (let j = i + 1; j < n; j++) {
      const uij = lu[iOff + j]!;
      if (uij !== 0) sum -= uij * b[j]!;
    }
    b[i] = sum / lu[iOff + i]!;
  }
}

/**
 * One-shot in-place dense real solve (Gaussian elimination with partial
 * pivoting, overwriting `A` and writing solution into `b`).
 */
export function denseRealSolveInPlace(A: Float64Array, n: number, b: Float64Array): boolean {
  if (n > nzColsBuf.length) nzColsBuf = new Int32Array(n);
  const nzCols = nzColsBuf;
  for (let k = 0, kOff = 0; k < n; k++, kOff += n) {
    let pivRow = k;
    let pivAbs = Math.abs(A[kOff + k]!);
    for (let i = k + 1, idx = kOff + n + k; i < n; i++, idx += n) {
      const v = Math.abs(A[idx]!);
      if (v > pivAbs) {
        pivAbs = v;
        pivRow = i;
      }
    }
    if (!(pivAbs > 1e-18) || !Number.isFinite(pivAbs)) return false;

    if (pivRow !== k) {
      const pOff = pivRow * n;
      for (let j = k; j < n; j++) {
        const tmp = A[kOff + j]!;
        A[kOff + j] = A[pOff + j]!;
        A[pOff + j] = tmp;
      }
      const tb = b[k]!;
      b[k] = b[pivRow]!;
      b[pivRow] = tb;
    }

    const invPiv = 1.0 / A[kOff + k]!;
    const bk = b[k]!;
    let nzLen = 0;
    for (let j = k + 1; j < n; j++) {
      if (A[kOff + j]! !== 0) nzCols[nzLen++] = j;
    }
    if (nzLen === 0) {
      if (bk !== 0) {
        for (let i = k + 1, iOff = kOff + n; i < n; i++, iOff += n) {
          const aik = A[iOff + k]!;
          if (aik !== 0) b[i]! -= aik * invPiv * bk;
        }
      }
    } else if (nzLen === 1) {
      const j0 = nzCols[0]!;
      const ak0 = A[kOff + j0]!;
      for (let i = k + 1, iOff = kOff + n; i < n; i++, iOff += n) {
        const aik = A[iOff + k]!;
        if (aik === 0) continue;
        const factor = aik * invPiv;
        A[iOff + j0]! -= factor * ak0;
        b[i]! -= factor * bk;
      }
    } else {
      for (let i = k + 1, iOff = kOff + n; i < n; i++, iOff += n) {
        const aik = A[iOff + k]!;
        if (aik === 0) continue;
        const factor = aik * invPiv;
        for (let p = 0; p < nzLen; p++) {
          const j = nzCols[p]!;
          A[iOff + j]! -= factor * A[kOff + j]!;
        }
        b[i]! -= factor * bk;
      }
    }
  }

  for (let i = n - 1, iOff = (n - 1) * n; i >= 0; i--, iOff -= n) {
    let sum = b[i]!;
    for (let j = i + 1; j < n; j++) {
      const aij = A[iOff + j]!;
      if (aij !== 0) sum -= aij * b[j]!;
    }
    const xi = sum / A[iOff + i]!;
    if (!Number.isFinite(xi)) return false;
    b[i] = xi;
  }
  return true;
}

/**
 * One-shot in-place dense complex solve (Gaussian elimination with partial
 * pivoting on split real/imag `Float64Array`s). Overwrites `re`/`im` and
 * writes the solution into `zRe`/`zIm`.
 */
export function denseComplexSolveInPlace(
  re: Float64Array,
  im: Float64Array,
  n: number,
  zRe: Float64Array,
  zIm: Float64Array,
): boolean {
  for (let k = 0; k < n; k++) {
    let pivRow = k;
    let pivNorm = re[k * n + k]! * re[k * n + k]! + im[k * n + k]! * im[k * n + k]!;
    for (let i = k + 1; i < n; i++) {
      const r = re[i * n + k]!;
      const m = im[i * n + k]!;
      const norm = r * r + m * m;
      if (norm > pivNorm) {
        pivNorm = norm;
        pivRow = i;
      }
    }
    if (!(pivNorm > 1e-36) || !Number.isFinite(pivNorm)) return false;

    const kOff = k * n;
    if (pivRow !== k) {
      const pOff = pivRow * n;
      for (let j = k; j < n; j++) {
        const tr = re[kOff + j]!;
        const ti = im[kOff + j]!;
        re[kOff + j] = re[pOff + j]!;
        im[kOff + j] = im[pOff + j]!;
        re[pOff + j] = tr;
        im[pOff + j] = ti;
      }
      const btr = zRe[k]!;
      const bti = zIm[k]!;
      zRe[k] = zRe[pivRow]!;
      zIm[k] = zIm[pivRow]!;
      zRe[pivRow] = btr;
      zIm[pivRow] = bti;
    }

    const pr = re[kOff + k]!;
    const pi = im[kOff + k]!;
    const invNorm = 1.0 / pivNorm;
    const invPr = pr * invNorm;
    const invPi = -pi * invNorm;
    const bkr = zRe[k]!;
    const bki = zIm[k]!;

    for (let i = k + 1; i < n; i++) {
      const iOff = i * n;
      const ar = re[iOff + k]!;
      const ai = im[iOff + k]!;
      if (ar === 0 && ai === 0) continue;
      // factor = a_ik / a_kk
      const fr = ar * invPr - ai * invPi;
      const fi = ar * invPi + ai * invPr;
      for (let j = k + 1; j < n; j++) {
        const kr = re[kOff + j]!;
        const ki = im[kOff + j]!;
        if (kr === 0 && ki === 0) continue;
        re[iOff + j]! -= fr * kr - fi * ki;
        im[iOff + j]! -= fr * ki + fi * kr;
      }
      zRe[i]! -= fr * bkr - fi * bki;
      zIm[i]! -= fr * bki + fi * bkr;
    }
  }

  for (let i = n - 1; i >= 0; i--) {
    const iOff = i * n;
    let sr = zRe[i]!;
    let si = zIm[i]!;
    for (let j = i + 1; j < n; j++) {
      const ar = re[iOff + j]!;
      const ai = im[iOff + j]!;
      if (ar === 0 && ai === 0) continue;
      const xr = zRe[j]!;
      const xi = zIm[j]!;
      sr -= ar * xr - ai * xi;
      si -= ar * xi + ai * xr;
    }
    const dr = re[iOff + i]!;
    const di = im[iOff + i]!;
    const dNorm = dr * dr + di * di;
    if (!(dNorm > 1e-36) || !Number.isFinite(dNorm)) return false;
    const invD = 1.0 / dNorm;
    const xr = (sr * dr + si * di) * invD;
    const xi = (si * dr - sr * di) * invD;
    if (!Number.isFinite(xr) || !Number.isFinite(xi)) return false;
    zRe[i] = xr;
    zIm[i] = xi;
  }
  return true;
}
