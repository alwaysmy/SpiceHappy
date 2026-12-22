/**
 * Small-signal AC analysis engine for NativeCircuit (complex MNA + fast
 * frequency-sweep position-table reuse + complex WASM SparseLU).
 */

import { denseComplexSolveInPlace } from './dense-fast.js';
import type { NativeElement } from './netlist.js';
import {
  AC_COEF,
  AC_COEF_C,
  AC_COEF_L,
  ComplexCscBuilder,
  acCoeff,
  bjtChargeAndCap,
  diodeChargeAndCap,
  emitAcEntry,
  evalBehavioralMna,
  evalBjtGummelPoon,
  evalJfetCaps,
  evalJfetOrMesfet,
  evalMosCaps,
  evalMosLevel1,
  evalSmoothSwitch,
  type AcEmitter,
  type AcFastPattern,
  type AcPlanEntry,
  type AcSmallSignal,
  type AcVaryingElement,
} from './devices.js';
import type { AcResult, DcResult } from './devices.js';
import type { NativeCircuit } from './circuit.js';

// ---- complex assembly (AC) ---------------------------------------------

/**
 * Resolve the AC assembly pattern once: node rows, branch rows and control
 * rows. The pattern is invariant for a given circuit — only element values
 * change with frequency — so the per-frequency loop no longer does a Map
 * lookup per element (and no longer rebuilds the branch index map).
 */
export function acAssemblyPlan(this: NativeCircuit): { branches: NativeElement[]; entries: AcPlanEntry[] } {
  if (this.acPlan) return this.acPlan;
  const branches = this.branchList('ac');
  const bidx = new Map<string, number>();
  branches.forEach((e, i) => bidx.set(e.name, this.nodes.length + i));
  const resolve = (name: string): number => {
    if (name === '') return -1;
    const i = this.index.get(name);
    return i === undefined ? -1 : i;
  };
  const entries: AcPlanEntry[] = [];
  for (const e of this.elements) {
    // Nonlinear devices are stamped from their linearized operating point in
    // assembleAc(); they have no frequency-dependent (charge) terms yet.
    if (e.kind === 'D' || e.kind === 'Q' || e.kind === 'M' || e.kind === 'S' || e.kind === 'W' || e.kind === 'B' || e.kind === 'J' || e.kind === 'Z' || e.kind === 'K' || e.kind === 'T' || (e.kind === 'L' && this.needsAcInductorBranches) || e.behavioral !== undefined) continue;
    const entry: AcPlanEntry = { e, ii: resolve(e.nodes[0]!), jj: resolve(e.nodes[1]!), ci: -1, cmi: -1, k: -1, kv: -1 };
    if (e.kind === 'E' || e.kind === 'G') {
      const [cp, cm] = e.ctrlNodes!;
      entry.ci = resolve(cp);
      entry.cmi = resolve(cm);
    }
    if (e.kind === 'V' || e.kind === 'E' || e.kind === 'H') entry.k = bidx.get(e.name)!;
    if (e.kind === 'F' || e.kind === 'H') {
      const kv = bidx.get(e.ctrlSrc!);
      if (kv === undefined) throw new Error(`${e.kind} source ${e.name} references ${e.ctrlSrc}, which has no branch row`);
      entry.kv = kv;
    }
    entries.push(entry);
  }
  this.acPlan = { branches, entries };
  return this.acPlan;
}

/**
 * Linearize D/Q/M/J/Z/S/W/B at the DC operating point for AC analysis,
 * including real conductances/transconductances and frequency-dependent
 * junction/diffusion/Meyer capacitances (j*omega*C).
 */
export function acSmallSignalStamps(this: NativeCircuit, precomputedOp?: DcResult): AcSmallSignal | undefined {
  if (!this.hasAnyNonlinear) return undefined;
  const op = precomputedOp ?? this.solveOperatingPoint('dc');
  const v = (name: string): number => (name === '' ? 0 : (op.voltages[name] ?? 0));
  const idx = (name: string): number => (name === '' ? -1 : (this.index.get(name) ?? -1));
  const diodes: AcSmallSignal['diodes'] = [];
  for (let di = 0; di < this.diodes.length; di++) {
    const e = this.diodes[di]!;
    const dev = this.compiledDiodes[di]!;
    const [a, c] = e.nodes as [string, string];
    const vd = v(a) - v(c);
    const arg = Math.max(Math.min(vd / dev.nvt, 80), -80);
    const ex = Math.exp(arg);
    const gdFwd = (dev.isat / dev.nvt) * ex;
    let gd = gdFwd + 1e-12;
    if (dev.bv > 0) {
      const ib = dev.ibv * Math.exp(Math.max(Math.min(-(vd + dev.bv) / dev.nvt, 60), -60));
      gd += ib / dev.nvt;
    }
    const cd = dev.hasCap ? diodeChargeAndCap(dev, vd, dev.isat * (ex - 1), gdFwd).cap : 0;
    diodes.push({ a: idx(a), c: idx(c), gd, cd });
  }
  const bjts: AcSmallSignal['bjts'] = [];
  for (let qi = 0; qi < this.bjts.length; qi++) {
    const e = this.bjts[qi]!;
    const dev = this.compiledBjts[qi]!;
    const [c, b, em] = e.nodes as [string, string, string];
    const vbe = dev.pol * (v(b) - v(em));
    const vbc = dev.pol * (v(b) - v(c));
    const gp = evalBjtGummelPoon(dev, vbe, vbc);
    let cbe = 0;
    let cbc = 0;
    if (dev.hasCap) {
      const qc = bjtChargeAndCap(
        dev,
        vbe,
        vbc,
        gp.ifwd,
        gp.irev,
        gp.gmfRaw,
        gp.gmrRaw,
      );
      cbe = qc.cbe;
      cbc = qc.cbc;
    }
    bjts.push({
      c: idx(c),
      b: idx(b),
      e: idx(em),
      gbe: gp.gbe,
      gbc: gp.gbc,
      gm: gp.gm,
      gmr: gp.gmr,
      cbe,
      cbc,
    });
  }
  const mosfets: AcSmallSignal['mosfets'] = [];
  for (let mi = 0; mi < this.mosfets.length; mi++) {
    const e = this.mosfets[mi]!;
    const dev = this.compiledMos[mi]!;
    const [d, gate, s, bulk] = e.nodes as [string, string, string, string];
    const vgs = dev.pol * (v(gate) - v(s));
    const vds = dev.pol * (v(d) - v(s));
    const vsb = dev.pol * (v(s) - v(bulk));
    const vbd = dev.pol * (v(bulk) - v(d));
    const vbs = dev.pol * (v(bulk) - v(s));
    const { gm, gds, gmb } = evalMosLevel1(dev, vgs, vds, vsb);
    let gbd = 0;
    let gbs = 0;
    if (dev.isat > 0) {
      if (dev.b !== dev.d) {
        const argBd = Math.max(Math.min(vbd / dev.vt, 80), -80);
        gbd = (dev.isat / dev.vt) * Math.exp(argBd) + 1e-12;
      }
      if (dev.b !== dev.s) {
        const argBs = Math.max(Math.min(vbs / dev.vt, 80), -80);
        gbs = (dev.isat / dev.vt) * Math.exp(argBs) + 1e-12;
      }
    }
    const caps = dev.hasCap
      ? evalMosCaps(dev, vgs, vds, vsb, vbd, vbs)
      : { cgs: 0, cgd: 0, cgb: 0, cbd: 0, cbs: 0, qbd: 0, qbs: 0 };
    mosfets.push({
      d: idx(d),
      g: idx(gate),
      s: idx(s),
      b: idx(bulk),
      gm,
      gds,
      gmb,
      gbd,
      gbs,
      cgs: caps.cgs,
      cgd: caps.cgd,
      cgb: caps.cgb,
      cbd: caps.cbd,
      cbs: caps.cbs,
    });
  }
  const jfetCaps: AcSmallSignal['jfetCaps'] = [];
  const triplets: AcSmallSignal['triplets'] = [];
  if (this.hasBehavioralOrSwitch || this.compiledJfets.length > 0) {
    const nNodes = this.nodes.length;
    const dcBranches = this.branchList('dc');
    const dcBidx = this.branchIdxMap('dc');
    const acBidx = this.branchIdxMap('ac');
    const dcX = new Float64Array(nNodes + dcBranches.length);
    for (let i = 0; i < nNodes; i++) dcX[i] = op.voltages[this.nodes[i]!] ?? 0;
    for (let i = 0; i < dcBranches.length; i++) dcX[nNodes + i] = op.branchCurrents[dcBranches[i]!.name] ?? 0;
    const mapColToAc = (col: number): number => {
      if (col < nNodes) return col;
      const br = dcBranches[col - nNodes];
      return br ? (acBidx.get(br.name) ?? -1) : -1;
    };
    for (const dev of this.compiledJfets) {
      const vdVal = dev.d >= 0 ? dcX[dev.d]! : 0;
      const vgVal = dev.g >= 0 ? dcX[dev.g]! : 0;
      const vsVal = dev.s >= 0 ? dcX[dev.s]! : 0;
      const { gm, gds, ggs, ggd } = evalJfetOrMesfet(dev, vgVal - vsVal, vdVal - vsVal);
      const { d, g, s } = dev;
      if (dev.hasCap) {
        const { cgs, cgd } = evalJfetCaps(dev, vgVal - vsVal, vdVal - vsVal);
        if (cgs > 0 || cgd > 0) jfetCaps.push({ g, s, d, cgs, cgd });
      }
      if (d >= 0 && g >= 0) triplets.push({ r: d, c: g, g: gm });
      if (d >= 0 && s >= 0) triplets.push({ r: d, c: s, g: -(gm + gds) });
      if (d >= 0) triplets.push({ r: d, c: d, g: gds });
      if (s >= 0 && g >= 0) triplets.push({ r: s, c: g, g: -gm });
      if (s >= 0 && d >= 0) triplets.push({ r: s, c: d, g: -gds });
      if (s >= 0) triplets.push({ r: s, c: s, g: gm + gds });
      if (g >= 0) triplets.push({ r: g, c: g, g: ggs + ggd });
      if (s >= 0) triplets.push({ r: s, c: s, g: ggs });
      if (d >= 0) triplets.push({ r: d, c: d, g: ggd });
      if (g >= 0 && s >= 0) { triplets.push({ r: g, c: s, g: -ggs }); triplets.push({ r: s, c: g, g: -ggs }); }
      if (g >= 0 && d >= 0) { triplets.push({ r: g, c: d, g: -ggd }); triplets.push({ r: d, c: g, g: -ggd }); }
    }
    for (const sw of this.compiledSwitches) {
      let ctrl = 0;
      let ctrlAcCol = -1;
      if (sw.kind === 'S') {
        ctrl = (sw.ca >= 0 ? dcX[sw.ca]! : 0) - (sw.cb >= 0 ? dcX[sw.cb]! : 0);
      } else if (sw.ctrlSrc) {
        const dcCol = dcBidx.get(sw.ctrlSrc) ?? -1;
        ctrl = dcCol >= 0 ? dcX[dcCol]! : 0;
        ctrlAcCol = acBidx.get(sw.ctrlSrc) ?? -1;
      }
      const { g: gsw, dg } = evalSmoothSwitch(sw, ctrl);
      const vab = (sw.a >= 0 ? dcX[sw.a]! : 0) - (sw.b >= 0 ? dcX[sw.b]! : 0);
      const gm = dg * vab;
      if (sw.a >= 0) triplets.push({ r: sw.a, c: sw.a, g: gsw });
      if (sw.b >= 0) triplets.push({ r: sw.b, c: sw.b, g: gsw });
      if (sw.a >= 0 && sw.b >= 0) {
        triplets.push({ r: sw.a, c: sw.b, g: -gsw });
        triplets.push({ r: sw.b, c: sw.a, g: -gsw });
      }
      if (gm !== 0) {
        if (sw.kind === 'S') {
          if (sw.a >= 0 && sw.ca >= 0) triplets.push({ r: sw.a, c: sw.ca, g: gm });
          if (sw.a >= 0 && sw.cb >= 0) triplets.push({ r: sw.a, c: sw.cb, g: -gm });
          if (sw.b >= 0 && sw.ca >= 0) triplets.push({ r: sw.b, c: sw.ca, g: -gm });
          if (sw.b >= 0 && sw.cb >= 0) triplets.push({ r: sw.b, c: sw.cb, g: gm });
        } else if (ctrlAcCol >= 0) {
          if (sw.a >= 0) triplets.push({ r: sw.a, c: ctrlAcCol, g: gm });
          if (sw.b >= 0) triplets.push({ r: sw.b, c: ctrlAcCol, g: -gm });
        }
      }
    }
    if (this.totalBehDdt > 0 || this.totalBehIdt > 0) {
      throw new Error(
        'behavioral ddt()/idt()/sdt() are time-domain operators and are not supported in .ac/.noise analysis',
      );
    }
    for (const beh of this.compiledBehaviorals) {
      const { partials } = evalBehavioralMna(beh, dcX, this.index, dcBidx);
      if (beh.kind === 'i') {
        for (const [col, deriv] of partials) {
          const acCol = mapColToAc(col);
          if (acCol < 0) continue;
          if (beh.a >= 0) triplets.push({ r: beh.a, c: acCol, g: deriv });
          if (beh.b >= 0) triplets.push({ r: beh.b, c: acCol, g: -deriv });
        }
      } else {
        const k = acBidx.get(beh.e.name)!;
        if (beh.a >= 0) {
          triplets.push({ r: beh.a, c: k, g: 1 });
          triplets.push({ r: k, c: beh.a, g: 1 });
        }
        if (beh.b >= 0) {
          triplets.push({ r: beh.b, c: k, g: -1 });
          triplets.push({ r: k, c: beh.b, g: -1 });
        }
        for (const [col, deriv] of partials) {
          const acCol = mapColToAc(col);
          if (acCol >= 0) triplets.push({ r: k, c: acCol, g: -deriv });
        }
      }
    }
  }
  return { diodes, bjts, mosfets, jfetCaps, triplets };
}

export function assembleAc(this: NativeCircuit, s: { re: number; im: number }, small?: AcSmallSignal): {
  A: ComplexCscBuilder;
  zRe: Float64Array;
  zIm: Float64Array;
} {
  const { branches, entries } = acAssemblyPlan.call(this);
  this.lastBranches = branches;
  const size = this.nodes.length + branches.length;
  const A = new ComplexCscBuilder(size);
  const zRe = new Float64Array(size);
  const zIm = new Float64Array(size);
  const emit: AcEmitter = {
    pair: (e, i, j, code, sign) => {
      acCoeff(code, e, s.re, s.im);
      A.add(i, j, sign * AC_COEF[0]!, sign * AC_COEF[1]!);
    },
    rhs: (e, i, code, sign) => {
      acCoeff(code, e, s.re, s.im);
      zRe[i]! += sign * AC_COEF[0]!;
      zIm[i]! += sign * AC_COEF[1]!;
    },
  };
  for (const entry of entries) emitAcEntry(entry, emit);
  if (small) {
    // Small-signal stamps at the DC operating point: real conductances/transconductances
    // plus frequency-dependent junction/diffusion/Meyer capacitances (j*omega*C).
    const addG = (i: number, j: number, g: number): void => {
      if (i >= 0) A.add(i, i, g, 0);
      if (j >= 0) A.add(j, j, g, 0);
      if (i >= 0 && j >= 0) {
        A.add(i, j, -g, 0);
        A.add(j, i, -g, 0);
      }
    };
    const addVccs = (r1: number, r2: number, c1: number, c2: number, g: number): void => {
      if (r1 >= 0 && c1 >= 0) A.add(r1, c1, g, 0);
      if (r1 >= 0 && c2 >= 0) A.add(r1, c2, -g, 0);
      if (r2 >= 0 && c1 >= 0) A.add(r2, c1, -g, 0);
      if (r2 >= 0 && c2 >= 0) A.add(r2, c2, g, 0);
    };
    const addCap = (i: number, j: number, cap: number): void => {
      if (cap <= 0) return;
      const yRe = s.re * cap;
      const yIm = s.im * cap;
      if (i >= 0) A.add(i, i, yRe, yIm);
      if (j >= 0) A.add(j, j, yRe, yIm);
      if (i >= 0 && j >= 0) {
        A.add(i, j, -yRe, -yIm);
        A.add(j, i, -yRe, -yIm);
      }
    };
    for (const d of small.diodes) {
      addG(d.a, d.c, d.gd);
      addCap(d.a, d.c, d.cd);
    }
    for (const q of small.bjts) {
      addG(q.b, q.e, q.gbe);
      addG(q.b, q.c, q.gbc);
      addVccs(q.c, q.e, q.b, q.e, q.gm);
      addVccs(q.c, q.e, q.b, q.c, -q.gmr);
      addCap(q.b, q.e, q.cbe);
      addCap(q.b, q.c, q.cbc);
    }
    for (const m of small.mosfets) {
      addVccs(m.d, m.s, m.g, m.s, m.gm);
      addVccs(m.d, m.s, m.d, m.s, m.gds);
      if (m.gmb !== 0) addVccs(m.d, m.s, m.b, m.s, m.gmb);
      if (m.gbd > 0) addG(m.b, m.d, m.gbd);
      if (m.gbs > 0) addG(m.b, m.s, m.gbs);
      addCap(m.g, m.s, m.cgs);
      addCap(m.g, m.d, m.cgd);
      addCap(m.g, m.b, m.cgb);
      addCap(m.b, m.d, m.cbd);
      addCap(m.b, m.s, m.cbs);
    }
    for (const j of small.jfetCaps) {
      addCap(j.g, j.s, j.cgs);
      addCap(j.g, j.d, j.cgd);
    }
    for (const t of small.triplets) {
      A.add(t.r, t.c, t.g, 0);
    }
  }
  if (this.needsAcInductorBranches) {
    const bidxAc = this.branchIdxMap('ac');
    for (const l of this.inds) {
      const k = bidxAc.get(l.name);
      if (k === undefined) continue;
      const i = this.nodeIndex(l.nodes[0]!);
      const j = this.nodeIndex(l.nodes[1]!);
      if (i !== null) { A.add(i, k, 1, 0); A.add(k, i, 1, 0); }
      if (j !== null) { A.add(j, k, -1, 0); A.add(k, j, -1, 0); }
      A.add(k, k, -s.re * l.value, -s.im * l.value);
    }
    for (const cp of this.compiledCouplings) {
      const k1 = bidxAc.get(cp.l1Name);
      const k2 = bidxAc.get(cp.l2Name);
      if (k1 === undefined || k2 === undefined) continue;
      A.add(k1, k2, -s.re * cp.m, -s.im * cp.m);
      A.add(k2, k1, -s.re * cp.m, -s.im * cp.m);
    }
  }
  if (this.compiledTlines.length > 0) {
    const bidxAc = this.branchIdxMap('ac');
    for (const tl of this.compiledTlines) {
      const k1 = bidxAc.get(tl.b1Name);
      const k2 = bidxAc.get(tl.b2Name);
      if (k1 === undefined || k2 === undefined) continue;
      if (tl.n1p >= 0) A.add(tl.n1p, k1, 1, 0);
      if (tl.n1m >= 0) A.add(tl.n1m, k1, -1, 0);
      if (tl.n2p >= 0) A.add(tl.n2p, k2, 1, 0);
      if (tl.n2m >= 0) A.add(tl.n2m, k2, -1, 0);
      const att = Math.exp(-s.re * tl.td);
      const er = att * Math.cos(s.im * tl.td);
      const ei = -att * Math.sin(s.im * tl.td);
      if (tl.n1p >= 0) A.add(k1, tl.n1p, 1, 0);
      if (tl.n1m >= 0) A.add(k1, tl.n1m, -1, 0);
      A.add(k1, k1, -tl.z0, 0);
      if (tl.n2p >= 0) A.add(k1, tl.n2p, -er, -ei);
      if (tl.n2m >= 0) A.add(k1, tl.n2m, er, ei);
      A.add(k1, k2, -er * tl.z0, -ei * tl.z0);
      if (tl.n2p >= 0) A.add(k2, tl.n2p, 1, 0);
      if (tl.n2m >= 0) A.add(k2, tl.n2m, -1, 0);
      A.add(k2, k2, -tl.z0, 0);
      if (tl.n1p >= 0) A.add(k2, tl.n1p, -er, -ei);
      if (tl.n1m >= 0) A.add(k2, tl.n1m, er, ei);
      A.add(k2, k1, -er * tl.z0, -ei * tl.z0);
    }
  }
  return { A, zRe, zIm };
}

export function factorizeAndSolveComplex(
  this: NativeCircuit,
  n: number,
  indptr: Int32Array,
  indices: Int32Array,
  re: Float64Array,
  im: Float64Array,
  zRe: Float64Array,
  zIm: Float64Array,
): { re: Float64Array; im: Float64Array } {
  if (!this.complexCache) this.complexCache = this.complexFactory();
  this.complexSymbolic = undefined;
  try {
    this.complexCache.factorizeComplex(n, indptr, indices, re, im);
    return this.complexCache.solveComplex(zRe, zIm);
  } catch (err) {
    throw new Error(`complex matrix factorization failed: ${(err as Error).message}`);
  }
}

function checkComplexResidual(
  n: number,
  indptr: Int32Array,
  indices: Int32Array,
  re: Float64Array,
  im: Float64Array,
  zRe: Float64Array,
  zIm: Float64Array,
  x: { re: Float64Array; im: Float64Array },
): void {
  const accRe = new Float64Array(n);
  const accIm = new Float64Array(n);
  for (let j = 0; j < n; j++) {
    const xr = x.re[j]!;
    const xi = x.im[j]!;
    if (!Number.isFinite(xr) || !Number.isFinite(xi)) {
      throw new Error('complex solve produced non-finite value');
    }
    for (let k = indptr[j]!; k < indptr[j + 1]!; k++) {
      const row = indices[k]!;
      const ar = re[k]!;
      const ai = im[k]!;
      accRe[row]! += ar * xr - ai * xi;
      accIm[row]! += ar * xi + ai * xr;
    }
  }
  let residual = 0;
  let scale = 1;
  for (let i = 0; i < n; i++) {
    const dr = accRe[i]! - zRe[i]!;
    const di = accIm[i]! - zIm[i]!;
    const r = Math.hypot(dr, di);
    if (!Number.isFinite(r)) throw new Error('complex residual non-finite');
    if (r > residual) residual = r;
    const sz = Math.hypot(zRe[i]!, zIm[i]!);
    if (sz > scale) scale = sz;
  }
  if (residual > 1e-7 * scale) {
    throw new Error(`complex solve residual too large: ${residual.toExponential(3)}`);
  }
}

/**
 * Fast-path complex solve with symbolic reuse (AC sweep, fixed CSC pattern).
 *
 * The WASM solver re-runs symbolic analysis inside every `factorizeComplex()`
 * call. When the loaded artifact exports the symbolic-reuse ABI, the pattern
 * is analyzed once and later frequencies only run numeric factorization.
 *
 * Safety: any ABI error or residual excursion falls back to one full
 * factorization, so a stale symbolic state or refactor pivot drift can never
 * turn a valid run into a wrong answer.
 */
function factorizeFastAc(this: NativeCircuit, pattern: AcFastPattern): { re: Float64Array; im: Float64Array } {
  const solver = (this.complexCache ??= this.complexFactory());
  const analyze = solver.analyzePatternComplex;
  const numeric = solver.factorizeNumericComplex;
  if (!this.complexSymbolicBroken && solver.supportsSymbolicReuse === true && analyze !== undefined && numeric !== undefined) {
    const nnz = pattern.indptr[pattern.size] ?? 0;
    const symbolic = this.complexSymbolic;
    try {
      const needAnalyze =
        symbolic === undefined ||
        symbolic.n !== pattern.size ||
        symbolic.nnz !== nnz ||
        (solver.complexPatternToken !== undefined && symbolic.token !== solver.complexPatternToken);
      if (needAnalyze) {
        analyze.call(solver, pattern.size, pattern.indptr, pattern.indices, pattern.re, pattern.im);
        this.complexSymbolic = { n: pattern.size, nnz, token: solver.complexPatternToken ?? 0 };
        if (solver.analyzeFactorizes !== true) {
          numeric.call(solver, pattern.re, pattern.im);
        }
      } else {
        numeric.call(solver, pattern.re, pattern.im);
      }
      const sol = solver.solveComplex(pattern.zRe, pattern.zIm);
      checkComplexResidual(pattern.size, pattern.indptr, pattern.indices, pattern.re, pattern.im, pattern.zRe, pattern.zIm, sol);
      return sol;
    } catch {
      // The ABI failed or refactor lost accuracy; stay on the safe path for the
      // rest of this circuit instead of throwing once per frequency.
      this.complexSymbolicBroken = true;
      this.complexSymbolic = undefined;
      try {
        solver.factorizeComplex(pattern.size, pattern.indptr, pattern.indices, pattern.re, pattern.im);
        const sol = solver.solveComplex(pattern.zRe, pattern.zIm);
        checkComplexResidual(pattern.size, pattern.indptr, pattern.indices, pattern.re, pattern.im, pattern.zRe, pattern.zIm, sol);
        return sol;
      } catch (err) {
        throw new Error(`complex matrix factorization failed: ${(err as Error).message}`);
      }
    }
  }
  return factorizeAndSolveComplex.call(this, 
    pattern.size,
    pattern.indptr,
    pattern.indices,
    pattern.re,
    pattern.im,
    pattern.zRe,
    pattern.zIm,
  );
}

/** Apply the cached C/L writes for one frequency (base already copied into re/im). */
function applyAcVarying(
  this: NativeCircuit,
  varying: readonly AcVaryingElement[],
  sIm: number,
  re: Float64Array,
  im: Float64Array,
  smallCaps?: ReadonlyArray<{ pos: number; cap: number }>,
): void {
  for (const element of varying) {
    acCoeff(element.code, element.e, 0, sIm);
    const coefRe = AC_COEF[0]!;
    const coefIm = AC_COEF[1]!;
    for (const write of element.writes) {
      if (write.comp === 0) re[write.pos]! += write.sign * coefRe;
      else im[write.pos]! += write.sign * coefIm;
    }
  }
  if (smallCaps) {
    for (let k = 0; k < smallCaps.length; k++) {
      const sc = smallCaps[k]!;
      im[sc.pos]! += sIm * sc.cap;
    }
  }
}

/**
 * Build the position-table fast path from the first frequency's CSC.
 *
 * Returns undefined (caller keeps the builder path) when it cannot reproduce
 * that matrix exactly: a stamp position missing from the CSC (the pattern would
 * not be stable over the sweep) or a value mismatch (constant/varying stamp
 * classification would be wrong). This guard keeps the optimization from
 * changing results on unusual circuits.
 */
function buildAcFast(
  this: NativeCircuit,
  csc: { indptr: Int32Array; indices: Int32Array; re: Float64Array; im: Float64Array },
  sFirst: { re: number; im: number },
  entries: readonly AcPlanEntry[],
  size: number,
  small?: AcSmallSignal,
): AcFastPattern | undefined {
  if (this.needsAcInductorBranches || this.compiledTlines.length > 0) return undefined;
  const { indptr, indices, re: cscRe, im: cscIm } = csc;
  const nnz = indptr[size] ?? 0;
  if (nnz === 0) return undefined;
  const positions = new Map<number, number>();
  for (let j = 0; j < size; j++) {
    const start = indptr[j]!;
    const end = indptr[j + 1]!;
    for (let k = start; k < end; k++) positions.set(indices[k]! * size + j, k);
  }
  const baseRe = new Float64Array(nnz);
  const baseIm = new Float64Array(nnz);
  const zRe = new Float64Array(size);
  const zIm = new Float64Array(size);
  const varying: AcVaryingElement[] = [];
  let mismatch = false;
  let bucket: AcVaryingElement | undefined;
  const emit: AcEmitter = {
    pair: (e, i, j, code, sign) => {
      const pos = positions.get(i * size + j);
      if (code === AC_COEF_C || code === AC_COEF_L) {
        if (bucket === undefined) {
          mismatch = true;
          return;
        }
        if (pos === undefined) {
          // Zero at the first frequency: a non-zero coefficient here would mean
          // the CSC pattern is not stable over the sweep → fall back.
          acCoeff(code, e, sFirst.re, sFirst.im);
          if (AC_COEF[0] !== 0 || AC_COEF[1] !== 0) mismatch = true;
          return;
        }
        bucket.writes.push({ pos, comp: 0, sign }, { pos, comp: 1, sign });
        return;
      }
      acCoeff(code, e, sFirst.re, sFirst.im);
      const re = sign * AC_COEF[0]!;
      const im = sign * AC_COEF[1]!;
      if (pos === undefined) {
        if (re !== 0 || im !== 0) mismatch = true;
        return;
      }
      baseRe[pos]! += re;
      baseIm[pos]! += im;
    },
    rhs: (e, i, code, sign) => {
      acCoeff(code, e, sFirst.re, sFirst.im);
      zRe[i]! += sign * AC_COEF[0]!;
      zIm[i]! += sign * AC_COEF[1]!;
    },
  };
  for (const entry of entries) {
    bucket = { e: entry.e, code: entry.e.kind === 'L' ? AC_COEF_L : AC_COEF_C, writes: [] };
    emitAcEntry(entry, emit);
    if (bucket.writes.length > 0) varying.push(bucket);
  }
  const smallCapMap = new Map<number, number>();
  if (small) {
    const addBase = (r: number, c: number, g: number): void => {
      if (r < 0 || c < 0 || g === 0) return;
      const pos = positions.get(r * size + c);
      if (pos === undefined) {
        mismatch = true;
        return;
      }
      baseRe[pos]! += g;
    };
    const addG = (i: number, j: number, g: number): void => {
      addBase(i, i, g);
      addBase(j, j, g);
      addBase(i, j, -g);
      addBase(j, i, -g);
    };
    const addVccs = (r1: number, r2: number, c1: number, c2: number, g: number): void => {
      addBase(r1, c1, g);
      addBase(r1, c2, -g);
      addBase(r2, c1, -g);
      addBase(r2, c2, g);
    };
    const addCapPos = (r: number, c: number, cap: number): void => {
      if (r < 0 || c < 0 || cap === 0) return;
      const pos = positions.get(r * size + c);
      if (pos === undefined) {
        mismatch = true;
        return;
      }
      smallCapMap.set(pos, (smallCapMap.get(pos) ?? 0) + cap);
    };
    const addCap = (i: number, j: number, cap: number): void => {
      if (cap <= 0) return;
      addCapPos(i, i, cap);
      addCapPos(j, j, cap);
      addCapPos(i, j, -cap);
      addCapPos(j, i, -cap);
    };
    for (const d of small.diodes) {
      addG(d.a, d.c, d.gd);
      addCap(d.a, d.c, d.cd);
    }
    for (const q of small.bjts) {
      addG(q.b, q.e, q.gbe);
      addG(q.b, q.c, q.gbc);
      addVccs(q.c, q.e, q.b, q.e, q.gm);
      addVccs(q.c, q.e, q.b, q.c, -q.gmr);
      addCap(q.b, q.e, q.cbe);
      addCap(q.b, q.c, q.cbc);
    }
    for (const m of small.mosfets) {
      addVccs(m.d, m.s, m.g, m.s, m.gm);
      addVccs(m.d, m.s, m.d, m.s, m.gds);
      if (m.gmb !== 0) addVccs(m.d, m.s, m.b, m.s, m.gmb);
      if (m.gbd > 0) addG(m.b, m.d, m.gbd);
      if (m.gbs > 0) addG(m.b, m.s, m.gbs);
      addCap(m.g, m.s, m.cgs);
      addCap(m.g, m.d, m.cgd);
      addCap(m.g, m.b, m.cgb);
      addCap(m.b, m.d, m.cbd);
      addCap(m.b, m.s, m.cbs);
    }
    for (const j of small.jfetCaps) {
      addCap(j.g, j.s, j.cgs);
      addCap(j.g, j.d, j.cgd);
    }
    for (const t of small.triplets) {
      addBase(t.r, t.c, t.g);
    }
  }
  if (mismatch) return undefined;
  const smallCaps: Array<{ pos: number; cap: number }> | undefined =
    smallCapMap.size > 0
      ? Array.from(smallCapMap.entries(), ([pos, cap]) => ({ pos, cap }))
      : undefined;
  const re = baseRe.slice();
  const im = baseIm.slice();
  applyAcVarying.call(this, varying, sFirst.im, re, im, smallCaps);
  let scale = 1;
  for (let k = 0; k < nnz; k++) {
    const ar = Math.abs(cscRe[k]!);
    if (ar > scale) scale = ar;
    const ai = Math.abs(cscIm[k]!);
    if (ai > scale) scale = ai;
  }
  const tol = 1e-12 * scale;
  for (let k = 0; k < nnz; k++) {
    if (Math.abs(re[k]! - cscRe[k]!) > tol || Math.abs(im[k]! - cscIm[k]!) > tol) return undefined;
  }
  return { size, indptr, indices, baseRe, baseIm, re, im, zRe, zIm, varying, ...(smallCaps ? { smallCaps } : {}) };
}


export function solveAc(this: NativeCircuit, freqs: ArrayLike<number>): AcResult {
  const nf = freqs.length;
  const n = this.nodes.length;
  const times = new Float64Array(nf);
  const nodeRe = this.nodes.map(() => new Float64Array(nf));
  const nodeIm = this.nodes.map(() => new Float64Array(nf));
  // Linearize nonlinear devices at the DC operating point first; the resulting
  // real stamps and small-signal capacitances are folded into the fast pattern.
  const small = acSmallSignalStamps.call(this);
  const { branches, entries } = acAssemblyPlan.call(this);
  this.lastBranches = branches;
  const size = n + branches.length;
  const branchRe = branches.map(() => new Float64Array(nf));
  const branchIm = branches.map(() => new Float64Array(nf));

  if (size > 0 && size <= this.denseFastThreshold && !this.needsAcInductorBranches && this.compiledTlines.length === 0) {
    // Zero-allocation dense complex fast path (covers both linear and linearized nonlinear circuits).
    const baseRe = new Float64Array(size * size);
    const baseIm = new Float64Array(size * size);
    const baseZRe = new Float64Array(size);
    const baseZIm = new Float64Array(size);
    const varyingC: Array<{ ii: number; jj: number; val: number }> = [];
    const varyingL: Array<{ ii: number; jj: number; val: number }> = [];

    const emitDense: AcEmitter = {
      pair: (e, i, j, code, sign) => {
        if (code === AC_COEF_C || code === AC_COEF_L) return;
        acCoeff(code, e, 0, 1);
        baseRe[i * size + j]! += sign * AC_COEF[0]!;
        baseIm[i * size + j]! += sign * AC_COEF[1]!;
      },
      rhs: (e, i, code, sign) => {
        acCoeff(code, e, 0, 1);
        baseZRe[i]! += sign * AC_COEF[0]!;
        baseZIm[i]! += sign * AC_COEF[1]!;
      },
    };
    for (const entry of entries) {
      if (entry.e.kind === 'C') {
        varyingC.push({ ii: entry.ii, jj: entry.jj, val: entry.e.value });
      } else if (entry.e.kind === 'L') {
        varyingL.push({ ii: entry.ii, jj: entry.jj, val: entry.e.value });
      } else {
        emitAcEntry(entry, emitDense);
      }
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
    const workZRe = new Float64Array(size);
    const workZIm = new Float64Array(size);

    for (let f = 0; f < nf; f++) {
      const freq = freqs[f]!;
      times[f] = freq;
      const w = 2 * Math.PI * freq;
      workRe.set(baseRe);
      workIm.set(baseIm);
      workZRe.set(baseZRe);
      workZIm.set(baseZIm);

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
        if (!(w * item.val > 0)) {
          throw new Error('inductor cannot be evaluated at DC (w*L == 0) in AC analysis');
        }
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

      if (!denseComplexSolveInPlace(workRe, workIm, size, workZRe, workZIm)) {
        throw new Error('complex matrix factorization failed: singular matrix');
      }
      for (let i = 0; i < n; i++) {
        nodeRe[i]![f] = workZRe[i]!;
        nodeIm[i]![f] = workZIm[i]!;
      }
      for (let b = 0; b < branches.length; b++) {
        branchRe[b]![f] = workZRe[n + b]!;
        branchIm[b]![f] = workZIm[n + b]!;
      }
    }
  } else {
    // Keep nonlinear AC fast pattern scoped to this solveAc call so a later DC OP
    // change never reuses stale linearized conductances/capacitances.
    let localAcFast: AcFastPattern | undefined = small ? undefined : this.acFast;
    let localAcFastDisabled = small ? false : this.acFastDisabled;
    for (let f = 0; f < nf; f++) {
      const freq = freqs[f]!;
      times[f] = freq;
      const sIm = 2 * Math.PI * freq;
      let x: { re: Float64Array; im: Float64Array };
      if (localAcFast) {
        // Fast path: reused pattern, constant part computed once, only C/L + small-signal
        // capacitance contributions (and the factorization) change per frequency.
        const pattern = localAcFast;
        pattern.re.set(pattern.baseRe);
        pattern.im.set(pattern.baseIm);
        applyAcVarying.call(this, pattern.varying, sIm, pattern.re, pattern.im, pattern.smallCaps);
        x = factorizeFastAc.call(this, pattern);
      } else {
        const s = { re: 0, im: sIm };
        const { A, zRe, zIm } = assembleAc.call(this, s, small);
        const csc = A.build();
        x = factorizeAndSolveComplex.call(this, size, csc.indptr, csc.indices, csc.re, csc.im, zRe, zIm);
        if (f === 0 && !localAcFastDisabled) {
          // Derive the position table from the matrix we just solved, then use it
          // for the remaining frequencies (guarded by an exactness check).
          localAcFast = buildAcFast.call(this, csc, s, entries, size, small);
          if (!localAcFast) localAcFastDisabled = true;
          if (!small) {
            this.acFast = localAcFast;
            this.acFastDisabled = localAcFastDisabled;
          }
        }
      }
      for (let i = 0; i < n; i++) {
        nodeRe[i]![f] = x.re[i]!;
        nodeIm[i]![f] = x.im[i]!;
      }
      for (let b = 0; b < branches.length; b++) {
        branchRe[b]![f] = x.re[n + b]!;
        branchIm[b]![f] = x.im[n + b]!;
      }
    }
  }

  const voltages: Record<string, { re: Float64Array; im: Float64Array }> = {};
  this.nodes.forEach((name, i) => (voltages[name] = { re: nodeRe[i]!, im: nodeIm[i]! }));
  const branchCurrents: Record<string, { re: Float64Array; im: Float64Array }> = {};
  branches.forEach((e, b) => (branchCurrents[e.name] = { re: branchRe[b]!, im: branchIm[b]! }));
  return { freqs: times, voltages, branchCurrents };
}

/** Log/linear sweep matching SPICE `.ac dec|oct|lin`. */
export function acSweep(this: NativeCircuit, fmin: number, fmax: number, ppd = 10, scale: 'dec' | 'oct' | 'lin' = 'dec'): AcResult {
  if (!(fmin > 0) || !(fmax >= fmin)) throw new Error('AC sweep needs 0 < fmin <= fmax');
  if (fmax === fmin) return solveAc.call(this, [fmin]);
  let freqs: number[];
  if (scale === 'lin') {
    const points = Math.max(2, ppd);
    freqs = Array.from({ length: points }, (_, i) => fmin + (fmax - fmin) * i / (points - 1));
  } else {
    const ratio = scale === 'oct' ? Math.log2(fmax / fmin) : Math.log10(fmax / fmin);
    const points = Math.max(2, Math.round(ppd * ratio) + 1);
    freqs = Array.from({ length: points }, (_, i) => fmin * Math.pow(fmax / fmin, i / (points - 1)));
  }
  return solveAc.call(this, freqs);
}
