/**
 * Small-signal DC Transfer Function (`.tf`) and AC Noise Spectral Density
 * (`.noise`) solvers for NativeCircuit.
 *
 * - `.tf`: Assembles the exact real DC Jacobian at the DC operating point
 *   (including all nonlinear devices, switches, behavioral sources, inductors
 *   as DC shorts, and transmission lines) and solves two RHS excitations:
 *   unit input source excitation (transfer function & input impedance) and
 *   unit output test excitation (output impedance).
 * - `.noise`: Uses the exact adjoint-network method (solving Y(j*w)*x = e_in
 *   for transfer gain H(j*w) and unconjugated transpose Y(j*w)^T*z = e_out
 *   for adjoint sensitivities z). Every independent thermal/shot/flicker noise
 *   current source across (a, b) contributes |z_a - z_b|^2 * S_i(f) to the
 *   output voltage PSD, with zero allocations inside the frequency loop.
 */

import { acAssemblyPlan, acSmallSignalStamps, assembleAc, factorizeAndSolveComplex } from './ac-solver.js';
import { denseComplexSolveInPlace } from './dense-fast.js';
import {
  AC_COEF,
  AC_COEF_C,
  AC_COEF_L,
  acCoeff,
  emitAcEntry,
  evalBjtGummelPoon,
  evalJfetOrMesfet,
  evalMosLevel1,
  type AcEmitter,
} from './devices.js';
import type { NativeCircuit } from './circuit.js';

const K_BOLTZ = 1.380649e-23;
const Q_ELEC = 1.602176634e-19;

export type TfOutVar =
  | { kind: 'v'; pos: string; neg: string; label: string }
  | { kind: 'i'; source: string; label: string };

export interface TfResult {
  transferFunction: number;
  inputImpedance: number;
  outputImpedance: number;
  outVarLabel: string;
  inSrcLabel: string;
}

export interface NoiseResult {
  freqs: Float64Array;
  onoiseSpectrum: Float64Array;
  inoiseSpectrum: Float64Array;
  onoiseTotal: number;
  inoiseTotal: number;
  inSrcIsCurrent: boolean;
}

function evalDiodeNoiseCurrent(isat: number, nvt: number, bv: number, ibv: number, vd: number): number {
  const arg = vd / nvt;
  const ex = arg > 80 ? Math.exp(80) * (1 + arg - 80) : arg < -80 ? Math.exp(-80) : Math.exp(arg);
  let id = isat * (ex - 1);
  if (bv > 0) {
    const bvArg = -(vd + bv) / nvt;
    if (bvArg > 60) id -= ibv * Math.exp(60) * (1 + bvArg - 60);
    else if (bvArg >= -60) id -= ibv * Math.exp(bvArg);
  }
  return id;
}

/** Build frequency grid matching SPICE `.ac` / `.noise` `dec|oct|lin`. */
export function buildFrequencyGrid(
  fstart: number,
  fstop: number,
  pointsPerUnit: number,
  scale: 'dec' | 'oct' | 'lin',
): Float64Array {
  if (!(fstart > 0) || !(fstop >= fstart)) {
    throw new Error('frequency sweep needs 0 < fstart <= fstop');
  }
  if (fstop === fstart) return Float64Array.of(fstart);
  if (scale === 'lin') {
    if (pointsPerUnit <= 1) return Float64Array.of(fstart);
    const pts = Math.round(pointsPerUnit);
    const freqs = new Float64Array(pts);
    for (let i = 0; i < pts; i++) freqs[i] = fstart + ((fstop - fstart) * i) / (pts - 1);
    return freqs;
  }
  const base = scale === 'oct' ? 2 : 10;
  const ratio = scale === 'oct' ? Math.log2(fstop / fstart) : Math.log10(fstop / fstart);
  const steps = Math.max(0, Math.floor(pointsPerUnit * ratio + 1e-9));
  const freqs = new Float64Array(steps + 1);
  for (let i = 0; i <= steps; i++) freqs[i] = fstart * Math.pow(base, i / pointsPerUnit);
  // Clamp tiny floating-point overshoot on exact endpoint grids (e.g. dec 20 1 1meg).
  if (freqs[steps]! > fstop && (freqs[steps]! - fstop) / fstop < 1e-9) {
    freqs[steps] = fstop;
  }
  return freqs;
}

/** Unconjugated CSC transpose (Y -> Y^T) in O(n + nnz). */
function transposeComplexCsc(
  n: number,
  indptr: Int32Array,
  indices: Int32Array,
  re: Float64Array,
  im: Float64Array,
): { indptr: Int32Array; indices: Int32Array; re: Float64Array; im: Float64Array } {
  const nnz = indptr[n]!;
  const tIndptr = new Int32Array(n + 1);
  for (let k = 0; k < nnz; k++) tIndptr[indices[k]! + 1]! += 1;
  for (let i = 0; i < n; i++) tIndptr[i + 1]! += tIndptr[i]!;
  const cursor = tIndptr.slice(0, n);
  const tIndices = new Int32Array(nnz);
  const tRe = new Float64Array(nnz);
  const tIm = new Float64Array(nnz);
  for (let col = 0; col < n; col++) {
    const start = indptr[col]!;
    const end = indptr[col + 1]!;
    for (let k = start; k < end; k++) {
      const row = indices[k]!;
      const dst = cursor[row]!;
      cursor[row] = dst + 1;
      tIndices[dst] = col;
      tRe[dst] = re[k]!;
      tIm[dst] = im[k]!;
    }
  }
  return { indptr: tIndptr, indices: tIndices, re: tRe, im: tIm };
}

/**
 * Compute DC small-signal transfer function, input impedance, and output
 * impedance around the converged DC operating point (`.tf <outvar> <insrc>`).
 */
export function solveTf(this: NativeCircuit, outVar: TfOutVar, inSrcName: string): TfResult {
  const srcKey = inSrcName.toUpperCase();
  const inSrc = this.elements.find((e) => (e.kind === 'V' || e.kind === 'I') && e.name === srcKey);
  if (!inSrc) {
    throw new Error(`.tf input source '${inSrcName}' not found (must be an independent V or I source)`);
  }

  const resolveNode = (name: string): number => {
    if (name === '' || name === '0' || name === 'gnd') return -1;
    const idx = this.index.get(name);
    if (idx === undefined) throw new Error(`.tf output node '${name}' not found in circuit`);
    return idx;
  };

  const branches = this.branchList('dc');
  const bidx = this.branchIdxMap('dc');
  const n = this.nodes.length;
  const size = n + branches.length;

  let outPos = -1;
  let outNeg = -1;
  let outBranch = -1;
  if (outVar.kind === 'v') {
    outPos = resolveNode(outVar.pos);
    outNeg = resolveNode(outVar.neg);
  } else {
    const outSrcKey = outVar.source.toUpperCase();
    const k = bidx.get(outSrcKey);
    if (k === undefined) {
      throw new Error(`.tf output current source '${outVar.source}' has no DC branch row`);
    }
    outBranch = k;
  }

  const op = this.solveOperatingPoint('dc');
  const vOf = (name: string): number => (name === '' ? 0 : (op.voltages[name] ?? 0));

  // Extract operating-point device voltages for exact DC Jacobian assembly.
  const vd = new Float64Array(this.diodes.length);
  for (let d = 0; d < this.diodes.length; d++) {
    const [a, c] = this.diodes[d]!.nodes as [string, string];
    vd[d] = vOf(a) - vOf(c);
  }
  const vb = new Float64Array(this.bjts.length * 2);
  for (let q = 0; q < this.bjts.length; q++) {
    const [c, b, em] = this.bjts[q]!.nodes as [string, string, string];
    const pol = this.compiledBjts[q]!.pol;
    vb[2 * q] = pol * (vOf(b) - vOf(em));
    vb[2 * q + 1] = pol * (vOf(b) - vOf(c));
  }
  const vm = new Float64Array(this.mosfets.length * 5);
  for (let m = 0; m < this.mosfets.length; m++) {
    const [d, g, s, b] = this.mosfets[m]!.nodes as [string, string, string, string];
    const pol = this.compiledMos[m]!.pol;
    vm[5 * m] = pol * (vOf(g) - vOf(s));
    vm[5 * m + 1] = pol * (vOf(d) - vOf(s));
    vm[5 * m + 2] = pol * (vOf(s) - vOf(b));
    vm[5 * m + 3] = pol * (vOf(b) - vOf(d));
    vm[5 * m + 4] = pol * (vOf(b) - vOf(s));
  }
  const vj = new Float64Array(this.compiledJfets.length * 2);
  if (this.compiledJfets.length > 0) {
    const jfetEls = this.elements.filter((e) => e.kind === 'J' || e.kind === 'Z');
    for (let ji = 0; ji < this.compiledJfets.length; ji++) {
      const [d, g, s] = jfetEls[ji]!.nodes as [string, string, string];
      const pol = this.compiledJfets[ji]!.pol;
      vj[2 * ji] = pol * (vOf(g) - vOf(s));
      vj[2 * ji + 1] = pol * (vOf(g) - vOf(d));
    }
  }
  const curX = new Float64Array(size);
  for (let i = 0; i < n; i++) curX[i] = op.voltages[this.nodes[i]!] ?? 0;
  for (let b = 0; b < branches.length; b++) curX[n + b] = op.branchCurrents[branches[b]!.name] ?? 0;

  const { A } = this.assembleReal('dc', { vd, vb, vm, vj, curX });
  const csc = A.build();

  // 1) Unit input excitation -> transfer_function & input_impedance
  const eIn = new Float64Array(size);
  let inBranch = -1;
  let inPos = -1;
  let inNeg = -1;
  if (inSrc.kind === 'V') {
    inBranch = bidx.get(inSrc.name)!;
    eIn[inBranch] = 1;
  } else {
    inPos = this.nodeIndex(inSrc.nodes[0]!) ?? -1;
    inNeg = this.nodeIndex(inSrc.nodes[1]!) ?? -1;
    if (inPos >= 0) eIn[inPos] = eIn[inPos]! - 1;
    if (inNeg >= 0) eIn[inNeg] = eIn[inNeg]! + 1;
  }

  const xIn = this.solveRealCsc(csc, eIn, false, false);
  const transferFunction =
    outVar.kind === 'v'
      ? (outPos >= 0 ? xIn[outPos]! : 0) - (outNeg >= 0 ? xIn[outNeg]! : 0)
      : xIn[outBranch]!;

  let inputImpedance: number;
  if (inSrc.kind === 'V') {
    const iIn = xIn[inBranch]!;
    inputImpedance = Math.abs(iIn) > 1e-30 ? -1 / iIn : Infinity;
  } else {
    inputImpedance = (inNeg >= 0 ? xIn[inNeg]! : 0) - (inPos >= 0 ? xIn[inPos]! : 0);
  }

  // 2) Unit output test excitation (with independent sources zeroed) -> output_impedance
  const eOut = new Float64Array(size);
  if (outVar.kind === 'v') {
    if (outPos >= 0) eOut[outPos] = eOut[outPos]! + 1;
    if (outNeg >= 0) eOut[outNeg] = eOut[outNeg]! - 1;
  } else {
    eOut[outBranch] = 1;
  }
  const xOut = this.solveRealCsc(csc, eOut, false, true);
  let outputImpedance: number;
  if (outVar.kind === 'v') {
    outputImpedance = (outPos >= 0 ? xOut[outPos]! : 0) - (outNeg >= 0 ? xOut[outNeg]! : 0);
  } else {
    const iOut = xOut[outBranch]!;
    outputImpedance = Math.abs(iOut) > 1e-30 ? -1 / iOut : Infinity;
  }

  return {
    transferFunction,
    inputImpedance,
    outputImpedance,
    outVarLabel: outVar.label,
    inSrcLabel: srcKey.toLowerCase(),
  };
}

interface CompiledNoiseSource {
  a: number;
  b: number;
  whitePsd: number;
  flickerCoeff: number;
  /** Frequency exponent for flicker noise (1 for D/Q/J; AF for MOSFET NLEV=2). */
  flickerFreqExp: number;
}

/**
 * Compute AC small-signal output & input-referred noise spectral density and
 * integrated RMS noise (`.noise v(out[,ref]) <insrc> <dec|oct|lin> <pts> <fstart> <fstop>`).
 */
export function solveNoise(
  this: NativeCircuit,
  outPosName: string,
  outNegName: string,
  inSrcName: string,
  freqs: Float64Array,
): NoiseResult {
  const srcKey = inSrcName.toUpperCase();
  const inSrc = this.elements.find((e) => (e.kind === 'V' || e.kind === 'I') && e.name === srcKey);
  if (!inSrc) {
    throw new Error(`.noise input source '${inSrcName}' not found (must be an independent V or I source)`);
  }

  const resolveNode = (name: string): number => {
    if (name === '' || name === '0' || name === 'gnd') return -1;
    const idx = this.index.get(name);
    if (idx === undefined) throw new Error(`.noise output node '${name}' not found in circuit`);
    return idx;
  };
  const outPos = resolveNode(outPosName);
  const outNeg = resolveNode(outNegName);

  const op = this.hasAnyNonlinear ? this.solveOperatingPoint('dc') : undefined;
  const small = op ? acSmallSignalStamps.call(this, op) : undefined;
  const { branches, entries } = acAssemblyPlan.call(this);
  this.lastBranches = branches;
  const n = this.nodes.length;
  const size = n + branches.length;
  const acBidx = this.branchIdxMap('ac');

  // Unit input excitation vector (independent of any AC= value on the source card)
  const eInRe = new Float64Array(size);
  const eInIm = new Float64Array(size);
  if (inSrc.kind === 'V') {
    const k = acBidx.get(inSrc.name);
    if (k === undefined) throw new Error(`.noise voltage source '${inSrcName}' has no AC branch row`);
    eInRe[k] = 1;
  } else {
    const p = this.nodeIndex(inSrc.nodes[0]!) ?? -1;
    const m = this.nodeIndex(inSrc.nodes[1]!) ?? -1;
    if (p >= 0) eInRe[p] = eInRe[p]! - 1;
    if (m >= 0) eInRe[m] = eInRe[m]! + 1;
  }

  // Adjoint output observation vector: V_out = e_out^T * x
  const eOutRe = new Float64Array(size);
  const eOutIm = new Float64Array(size);
  if (outPos >= 0) eOutRe[outPos] = eOutRe[outPos]! + 1;
  if (outNeg >= 0) eOutRe[outNeg] = eOutRe[outNeg]! - 1;

  // Collect all independent noise current sources once at the DC operating point.
  const noiseSources: CompiledNoiseSource[] = [];
  const tempK = this.temperatureC + 273.15;
  const vOf = (name: string): number => (name === '' ? 0 : (op?.voltages[name] ?? 0));

  // 1) Resistors (including expanded parasitic series resistors Rs/Rb/Rc/Re/Rd)
  for (const e of this.elements) {
    if (e.kind !== 'R') continue;
    const mParams = e.model !== undefined ? this.models.get(e.model)?.params : undefined;
    const noiselessVal = e.params['noiseless'] ?? mParams?.['noiseless'] ?? 0;
    if (noiselessVal !== 0) continue;
    if (!(e.value > 0) || !Number.isFinite(e.value)) continue;
    const tR = (e.params['t_abs'] ?? mParams?.['t_abs'] ?? this.temperatureC) + 273.15;
    if (!(tR > 0)) continue;
    const a = this.nodeIndex(e.nodes[0]!) ?? -1;
    const b = this.nodeIndex(e.nodes[1]!) ?? -1;
    if (a === b) continue;
    noiseSources.push({ a, b, whitePsd: (4 * K_BOLTZ * tR) / e.value, flickerCoeff: 0, flickerFreqExp: 1 });
  }

  // 2) Diodes: shot + flicker across intrinsic (a, c)
  for (let di = 0; di < this.diodes.length; di++) {
    const e = this.diodes[di]!;
    const dev = this.compiledDiodes[di]!;
    const [aName, cName] = e.nodes as [string, string];
    const vd = vOf(aName) - vOf(cName);
    const idAbs = Math.abs(evalDiodeNoiseCurrent(dev.isat, dev.nvt, dev.bv, dev.ibv, vd));
    const whitePsd = 2 * Q_ELEC * idAbs;
    const flickerCoeff = dev.kf > 0 && idAbs > 0 ? dev.kf * Math.pow(idAbs, dev.af) : 0;
    if (whitePsd > 0 || flickerCoeff > 0) {
      noiseSources.push({ a: dev.a, b: dev.c, whitePsd, flickerCoeff, flickerFreqExp: 1 });
    }
  }

  // 3) BJTs: collector shot across (c, e) + base shot & flicker across (b, e)
  for (let qi = 0; qi < this.bjts.length; qi++) {
    const e = this.bjts[qi]!;
    const dev = this.compiledBjts[qi]!;
    const [cName, bName, eName] = e.nodes as [string, string, string];
    const vbe = dev.pol * (vOf(bName) - vOf(eName));
    const vbc = dev.pol * (vOf(bName) - vOf(cName));
    const gp = evalBjtGummelPoon(dev, vbe, vbc);
    // Strip numerical 1e-12*v gmin stabilization leakage from noise currents
    const ibePhys = gp.ibe - 1e-12 * vbe;
    const ibcPhys = gp.ibc - 1e-12 * vbc;
    const icAbs = Math.abs(gp.iCe - ibcPhys);
    const ibAbs = Math.abs(ibePhys + ibcPhys);
    if (icAbs > 0) {
      noiseSources.push({ a: dev.c, b: dev.e, whitePsd: 2 * Q_ELEC * icAbs, flickerCoeff: 0, flickerFreqExp: 1 });
    }
    const baseWhite = 2 * Q_ELEC * ibAbs;
    const baseFlicker = dev.kf > 0 && ibAbs > 0 ? dev.kf * Math.pow(ibAbs, dev.af) : 0;
    if (baseWhite > 0 || baseFlicker > 0) {
      noiseSources.push({ a: dev.b, b: dev.e, whitePsd: baseWhite, flickerCoeff: baseFlicker, flickerFreqExp: 1 });
    }
  }

  // 4) MOSFETs (Level-1 & VDMOS): channel thermal (8/3 k T gm) + NLEV=2 flicker (KF * gm^2 / (Cox * W * Leff * f^AF))
  for (let mi = 0; mi < this.mosfets.length; mi++) {
    const e = this.mosfets[mi]!;
    const dev = this.compiledMos[mi]!;
    const [dName, gName, sName, bName] = e.nodes as [string, string, string, string];
    const vgs = dev.pol * (vOf(gName) - vOf(sName));
    const vds = dev.pol * (vOf(dName) - vOf(sName));
    const vsb = dev.pol * (vOf(sName) - vOf(bName));
    const ev = evalMosLevel1(dev, vgs, vds, vsb);
    const whitePsd = (8 / 3) * K_BOLTZ * tempK * Math.abs(ev.gm);
    const flickerCoeff =
      dev.kf > 0 && ev.gm !== 0 && dev.noiseOxideCap > 0
        ? (dev.kf * ev.gm * ev.gm) / dev.noiseOxideCap
        : 0;
    if (whitePsd > 0 || flickerCoeff > 0) {
      noiseSources.push({ a: dev.d, b: dev.s, whitePsd, flickerCoeff, flickerFreqExp: dev.af });
    }
  }

  // 5) JFETs / MESFETs: channel thermal + flicker across (d, s), gate shot across (g, s) & (g, d)
  if (this.compiledJfets.length > 0) {
    const jfetEls = this.elements.filter((e) => e.kind === 'J' || e.kind === 'Z');
    for (let ji = 0; ji < this.compiledJfets.length; ji++) {
      const e = jfetEls[ji]!;
      const dev = this.compiledJfets[ji]!;
      const [dName, gName, sName] = e.nodes as [string, string, string];
      const vgsJ = vOf(gName) - vOf(sName);
      const vdsJ = vOf(dName) - vOf(sName);
      const ev = evalJfetOrMesfet(dev, vgsJ, vdsJ);
      const whitePsd = (8 / 3) * K_BOLTZ * tempK * Math.abs(ev.gm);
      const idAbs = Math.abs(ev.id);
      const flickerCoeff = dev.kf > 0 && idAbs > 0 ? dev.kf * Math.pow(idAbs, dev.af) : 0;
      if (whitePsd > 0 || flickerCoeff > 0) {
        noiseSources.push({ a: dev.d, b: dev.s, whitePsd, flickerCoeff, flickerFreqExp: 1 });
      }
      // Strip numerical 1e-12*v gmin stabilization leakage from gate junction shot noise
      const igsPhys = ev.igs - 1e-12 * (dev.pol * vgsJ);
      const igdPhys = ev.igd - 1e-12 * (dev.pol * (vgsJ - vdsJ));
      const igsWhite = 2 * Q_ELEC * Math.abs(igsPhys);
      if (igsWhite > 0) noiseSources.push({ a: dev.g, b: dev.s, whitePsd: igsWhite, flickerCoeff: 0, flickerFreqExp: 1 });
      const igdWhite = 2 * Q_ELEC * Math.abs(igdPhys);
      if (igdWhite > 0) noiseSources.push({ a: dev.g, b: dev.d, whitePsd: igdWhite, flickerCoeff: 0, flickerFreqExp: 1 });
    }
  }

  const nf = freqs.length;
  const onoiseSpectrum = new Float64Array(nf);
  const inoiseSpectrum = new Float64Array(nf);
  const useDense =
    size > 0 &&
    size <= this.denseFastThreshold &&
    !this.needsAcInductorBranches &&
    this.compiledTlines.length === 0;

  if (useDense) {
    const baseRe = new Float64Array(size * size);
    const baseIm = new Float64Array(size * size);
    const varyingC: Array<{ ii: number; jj: number; val: number }> = [];
    const varyingL: Array<{ ii: number; jj: number; val: number }> = [];

    const emitDense: AcEmitter = {
      pair: (e, i, j, code, sign) => {
        if (code === AC_COEF_C || code === AC_COEF_L) return;
        acCoeff(code, e, 0, 1);
        baseRe[i * size + j]! += sign * AC_COEF[0]!;
        baseIm[i * size + j]! += sign * AC_COEF[1]!;
      },
      rhs: () => {},
    };
    for (const entry of entries) {
      if (entry.e.kind === 'C') varyingC.push({ ii: entry.ii, jj: entry.jj, val: entry.e.value });
      else if (entry.e.kind === 'L') varyingL.push({ ii: entry.ii, jj: entry.jj, val: entry.e.value });
      else emitAcEntry(entry, emitDense);
    }
    if (small) {
      const addG = (i: number, j: number, g: number): void => {
        if (i >= 0) baseRe[i * size + i]! += g;
        if (j >= 0) baseRe[j * size + j]! += g;
        if (i >= 0 && j >= 0) {
          baseRe[i * size + j]! -= g;
          baseRe[j * size + i]! -= g;
        }
      };
      const addVccs = (r1: number, r2: number, c1: number, c2: number, g: number): void => {
        if (r1 >= 0 && c1 >= 0) baseRe[r1 * size + c1]! += g;
        if (r1 >= 0 && c2 >= 0) baseRe[r1 * size + c2]! -= g;
        if (r2 >= 0 && c1 >= 0) baseRe[r2 * size + c1]! -= g;
        if (r2 >= 0 && c2 >= 0) baseRe[r2 * size + c2]! += g;
      };
      for (const d of small.diodes) {
        addG(d.a, d.c, d.gd);
        if (d.cd > 0) varyingC.push({ ii: d.a, jj: d.c, val: d.cd });
      }
      for (const q of small.bjts) {
        addG(q.b, q.e, q.gbe);
        addG(q.b, q.c, q.gbc);
        addVccs(q.c, q.e, q.b, q.e, q.gm);
        addVccs(q.c, q.e, q.b, q.c, -q.gmr);
        if (q.cbe > 0) varyingC.push({ ii: q.b, jj: q.e, val: q.cbe });
        if (q.cbc > 0) varyingC.push({ ii: q.b, jj: q.c, val: q.cbc });
      }
      for (const m of small.mosfets) {
        addVccs(m.d, m.s, m.g, m.s, m.gm);
        addVccs(m.d, m.s, m.d, m.s, m.gds);
        if (m.gmb !== 0) addVccs(m.d, m.s, m.b, m.s, m.gmb);
        if (m.gbd > 0) addG(m.b, m.d, m.gbd);
        if (m.gbs > 0) addG(m.b, m.s, m.gbs);
        if (m.cgs > 0) varyingC.push({ ii: m.g, jj: m.s, val: m.cgs });
        if (m.cgd > 0) varyingC.push({ ii: m.g, jj: m.d, val: m.cgd });
        if (m.cgb > 0) varyingC.push({ ii: m.g, jj: m.b, val: m.cgb });
        if (m.cbd > 0) varyingC.push({ ii: m.b, jj: m.d, val: m.cbd });
        if (m.cbs > 0) varyingC.push({ ii: m.b, jj: m.s, val: m.cbs });
      }
      for (const j of small.jfetCaps) {
        if (j.cgs > 0) varyingC.push({ ii: j.g, jj: j.s, val: j.cgs });
        if (j.cgd > 0) varyingC.push({ ii: j.g, jj: j.d, val: j.cgd });
      }
      for (const t of small.triplets) {
        baseRe[t.r * size + t.c]! += t.g;
      }
    }

    const workRe = new Float64Array(size * size);
    const workIm = new Float64Array(size * size);
    const workReT = new Float64Array(size * size);
    const workImT = new Float64Array(size * size);
    const xRe = new Float64Array(size);
    const xIm = new Float64Array(size);
    const zRe = new Float64Array(size);
    const zIm = new Float64Array(size);

    for (let f = 0; f < nf; f++) {
      const freq = freqs[f]!;
      const w = 2 * Math.PI * freq;
      workRe.set(baseRe);
      workIm.set(baseIm);
      for (let k = 0; k < varyingC.length; k++) {
        const item = varyingC[k]!;
        const yIm = w * item.val;
        const ii = item.ii;
        const jj = item.jj;
        if (ii >= 0) workIm[ii * size + ii]! += yIm;
        if (jj >= 0) workIm[jj * size + jj]! += yIm;
        if (ii >= 0 && jj >= 0) {
          workIm[ii * size + jj]! -= yIm;
          workIm[jj * size + ii]! -= yIm;
        }
      }
      for (let k = 0; k < varyingL.length; k++) {
        const item = varyingL[k]!;
        const yIm = -1 / (w * item.val);
        const ii = item.ii;
        const jj = item.jj;
        if (ii >= 0) workIm[ii * size + ii]! += yIm;
        if (jj >= 0) workIm[jj * size + jj]! += yIm;
        if (ii >= 0 && jj >= 0) {
          workIm[ii * size + jj]! -= yIm;
          workIm[jj * size + ii]! -= yIm;
        }
      }

      // Unconjugated transpose Y^T for adjoint solve before workRe/workIm are overwritten
      for (let i = 0; i < size; i++) {
        const iOff = i * size;
        for (let j = 0; j < size; j++) {
          workReT[j * size + i] = workRe[iOff + j]!;
          workImT[j * size + i] = workIm[iOff + j]!;
        }
      }

      xRe.set(eInRe);
      xIm.set(eInIm);
      if (!denseComplexSolveInPlace(workRe, workIm, size, xRe, xIm)) {
        throw new Error('noise analysis failed: singular complex MNA matrix');
      }
      zRe.set(eOutRe);
      zIm.set(eOutIm);
      if (!denseComplexSolveInPlace(workReT, workImT, size, zRe, zIm)) {
        throw new Error('noise analysis failed: singular adjoint complex MNA matrix');
      }

      const hRe = (outPos >= 0 ? xRe[outPos]! : 0) - (outNeg >= 0 ? xRe[outNeg]! : 0);
      const hIm = (outPos >= 0 ? xIm[outPos]! : 0) - (outNeg >= 0 ? xIm[outNeg]! : 0);
      const gainMag = Math.hypot(hRe, hIm);

      let sumPsd = 0;
      for (let k = 0; k < noiseSources.length; k++) {
        const ns = noiseSources[k]!;
        const dzRe = (ns.a >= 0 ? zRe[ns.a]! : 0) - (ns.b >= 0 ? zRe[ns.b]! : 0);
        const dzIm = (ns.a >= 0 ? zIm[ns.a]! : 0) - (ns.b >= 0 ? zIm[ns.b]! : 0);
        const sensSq = dzRe * dzRe + dzIm * dzIm;
        const flicker = ns.flickerCoeff > 0
          ? (ns.flickerFreqExp === 1 ? ns.flickerCoeff / freq : ns.flickerCoeff / Math.pow(freq, ns.flickerFreqExp))
          : 0;
        const iPsd = ns.whitePsd + flicker;
        sumPsd += sensSq * iPsd;
      }
      const onoise = Math.sqrt(Math.max(0, sumPsd));
      onoiseSpectrum[f] = onoise;
      inoiseSpectrum[f] = gainMag > 1e-30 ? onoise / gainMag : (onoise > 0 ? Infinity : 0);
    }
  } else {
    for (let f = 0; f < nf; f++) {
      const freq = freqs[f]!;
      const w = 2 * Math.PI * freq;
      const { A } = assembleAc.call(this, { re: 0, im: w }, small);
      const csc = A.build();
      const x = factorizeAndSolveComplex.call(this, size, csc.indptr, csc.indices, csc.re, csc.im, eInRe, eInIm);
      const cscT = transposeComplexCsc(size, csc.indptr, csc.indices, csc.re, csc.im);
      const z = factorizeAndSolveComplex.call(this, size, cscT.indptr, cscT.indices, cscT.re, cscT.im, eOutRe, eOutIm);

      const hRe = (outPos >= 0 ? x.re[outPos]! : 0) - (outNeg >= 0 ? x.re[outNeg]! : 0);
      const hIm = (outPos >= 0 ? x.im[outPos]! : 0) - (outNeg >= 0 ? x.im[outNeg]! : 0);
      const gainMag = Math.hypot(hRe, hIm);

      let sumPsd = 0;
      for (let k = 0; k < noiseSources.length; k++) {
        const ns = noiseSources[k]!;
        const dzRe = (ns.a >= 0 ? z.re[ns.a]! : 0) - (ns.b >= 0 ? z.re[ns.b]! : 0);
        const dzIm = (ns.a >= 0 ? z.im[ns.a]! : 0) - (ns.b >= 0 ? z.im[ns.b]! : 0);
        const sensSq = dzRe * dzRe + dzIm * dzIm;
        const flicker = ns.flickerCoeff > 0
          ? (ns.flickerFreqExp === 1 ? ns.flickerCoeff / freq : ns.flickerCoeff / Math.pow(freq, ns.flickerFreqExp))
          : 0;
        const iPsd = ns.whitePsd + flicker;
        sumPsd += sensSq * iPsd;
      }
      const onoise = Math.sqrt(Math.max(0, sumPsd));
      onoiseSpectrum[f] = onoise;
      inoiseSpectrum[f] = gainMag > 1e-30 ? onoise / gainMag : (onoise > 0 ? Infinity : 0);
    }
  }

  // SPICE3/ngspice log-log power-law integration (Nintegrate) of PSD (V^2/Hz) over frequency -> integrated RMS
  const integratePsdSegment = (f0: number, f1: number, p0: number, p1: number): number => {
    const df = f1 - f0;
    if (!(df > 0)) return 0;
    if (!Number.isFinite(p0) || !Number.isFinite(p1)) return Infinity;
    if (p0 > 0 && p1 > 0 && f0 > 0) {
      const logFreqRatio = Math.log(f1 / f0);
      if (logFreqRatio > 0) {
        const slope = Math.log(p1 / p0) / logFreqRatio;
        if (Math.abs(slope + 1) < 1e-6) {
          return Math.sqrt(p0 * f0 * p1 * f1) * logFreqRatio;
        }
        return (p1 * f1 - p0 * f0) / (slope + 1);
      }
    }
    return 0.5 * (p0 + p1) * df;
  };

  let outVarSum = 0;
  let inVarSum = 0;
  for (let f = 0; f < nf - 1; f++) {
    const f0 = freqs[f]!;
    const f1 = freqs[f + 1]!;
    const o0 = onoiseSpectrum[f]!;
    const o1 = onoiseSpectrum[f + 1]!;
    outVarSum += integratePsdSegment(f0, f1, o0 * o0, o1 * o1);
    const i0 = inoiseSpectrum[f]!;
    const i1 = inoiseSpectrum[f + 1]!;
    inVarSum += integratePsdSegment(f0, f1, i0 * i0, i1 * i1);
  }

  return {
    freqs,
    onoiseSpectrum,
    inoiseSpectrum,
    onoiseTotal: Math.sqrt(Math.max(0, outVarSum)),
    inoiseTotal: Math.sqrt(Math.max(0, inVarSum)),
    inSrcIsCurrent: inSrc.kind === 'I',
  };
}
