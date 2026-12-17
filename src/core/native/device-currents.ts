/**
 * Post-solve device branch & terminal current extractor for the native engine.
 *
 * Computes passive-into-pin currents (i(R), i(C), i(L), i(D),
 * ic/ib/ie(Q), id/ig/is(M, J, Z)) directly from converged node voltages
 * without adding a single extra row/column to the MNA matrix.
 *
 * Synthetic parasitic elements injected by netlist lowering (R__RS_...,
 * R__Q_RC/RB/RE_..., R__VDMOS_RD/RG/RS_..., D__VDMOS_BD_...) are suppressed
 * from user output and used to recover exact external terminal currents.
 */
import type { Series } from '../raw/types.js';
import type { NativeCircuit } from './circuit.js';
import type { CompiledBjt, CompiledDiode, CompiledJfet, CompiledMos } from './devices.js';
import { diodeChargeAndCap, evalBjtGummelPoon, evalJfetOrMesfet, evalMosLevel1 } from './devices.js';
import type { NativeElement } from './netlist.js';

const SYNTHETIC_PREFIX_RE = /^(?:R__(?:RS|Q_R[CBE]|VDMOS_R[DGS])_|D__VDMOS_BD_)/;

export function isSyntheticElementName(name: string): boolean {
  return SYNTHETIC_PREFIX_RE.test(name);
}

function evalDiodeDcCurrent(dev: CompiledDiode, v: number): { id: number; idFwd: number } {
  const nvt = dev.nvt;
  const arg = v / nvt;
  let ex: number;
  if (arg > 80) {
    const e80 = Math.exp(80);
    ex = e80 * (1 + arg - 80);
  } else if (arg < -80) {
    ex = Math.exp(-80);
  } else {
    ex = Math.exp(arg);
  }
  const idFwd = dev.isat * (ex - 1);
  let id = idFwd + 1e-12 * v;
  if (dev.bv > 0) {
    const bvArg = -(v + dev.bv) / nvt;
    let ebv: number;
    if (bvArg > 60) {
      const e60 = Math.exp(60);
      ebv = e60 * (1 + bvArg - 60);
    } else if (bvArg < -60) {
      ebv = Math.exp(-60);
    } else {
      ebv = Math.exp(bvArg);
    }
    id -= dev.ibv * ebv;
  }
  return { id, idFwd };
}

function evalSimpleDiodeCurrent(is: number, nvt: number, v: number): number {
  const arg = v / nvt;
  if (arg > 80) {
    const e80 = Math.exp(80);
    return is * (e80 * (1 + arg - 80) - 1) + 1e-12 * v;
  }
  if (arg < -80) return is * (Math.exp(-80) - 1) + 1e-12 * v;
  return is * (Math.exp(arg) - 1) + 1e-12 * v;
}

function getRealNodeSeries(
  voltages: Record<string, Float64Array>,
  nodeName: string,
  nPts: number,
  zeroBuf: Float64Array,
): Float64Array {
  if (nodeName === '0') return zeroBuf;
  return voltages[nodeName] ?? zeroBuf;
}

function getComplexNodeSeries(
  voltages: Record<string, { re: Float64Array; im: Float64Array }>,
  nodeName: string,
  zeroBuf: Float64Array,
): { re: Float64Array; im: Float64Array } {
  if (nodeName === '0') return { re: zeroBuf, im: zeroBuf };
  return voltages[nodeName] ?? { re: zeroBuf, im: zeroBuf };
}

/**
 * Extract real-valued device branch/terminal currents for OP, DC sweep, and TRAN.
 * Appended after existing `v(...)` and MNA `i(...)` series; deduplicated against
 * `existingNames` (e.g. inductor MNA branches already in `branchCurrents`).
 */
export function extractRealDeviceCurrents(
  circuit: NativeCircuit,
  voltages: Record<string, Float64Array>,
  existingBranchNames: ReadonlySet<string>,
  times?: Float64Array,
  capCurrents?: Record<string, Float64Array>,
): Array<{ name: string; data: Series }> {
  const firstNode = circuit.nodes[0];
  const nPts = firstNode ? (voltages[firstNode]?.length ?? 1) : 1;
  const zeroBuf = new Float64Array(nPts);
  const out: Array<{ name: string; data: Series }> = [];

  // Index synthetic parasitic resistors & VDMOS body diodes for exact external current recovery.
  const synthRes = new Map<string, NativeElement>();
  const synthVdmosBd = new Map<string, { el: NativeElement; dev: CompiledDiode }>();
  for (const e of circuit.elements) {
    if (e.kind === 'R' && isSyntheticElementName(e.name)) {
      synthRes.set(e.name, e);
    }
  }
  for (let i = 0; i < circuit.compiledDiodes.length; i++) {
    const el = circuit.diodes[i]!;
    if (el.name.startsWith('D__VDMOS_BD_')) {
      synthVdmosBd.set(el.name, { el, dev: circuit.compiledDiodes[i]! });
    }
  }

  const pushReal = (name: string, data: Float64Array): void => {
    const key = name.toLowerCase();
    if (existingBranchNames.has(key)) return;
    out.push({ name: key, data: { kind: 'real', data } });
  };

  const resCurrent = (r: NativeElement): Float64Array => {
    const vp = getRealNodeSeries(voltages, r.nodes[0]!, nPts, zeroBuf);
    const vm = getRealNodeSeries(voltages, r.nodes[1]!, nPts, zeroBuf);
    const arr = new Float64Array(nPts);
    const invR = 1 / (r.value === 0 ? 1e-6 : r.value);
    for (let k = 0; k < nPts; k++) arr[k] = (vp[k]! - vm[k]!) * invR;
    return arr;
  };

  // 1. Resistors (non-synthetic)
  for (const e of circuit.elements) {
    if (e.kind !== 'R' || isSyntheticElementName(e.name)) continue;
    pushReal(`i(${e.name})`, resCurrent(e));
  }

  // 2. Capacitors: 0 in DC/OP; exact solver companion current in TRAN (fallback to C * dV/dt if absent)
  for (const e of circuit.elements) {
    if (e.kind !== 'C') continue;
    const solverCap = capCurrents?.[e.name];
    if (solverCap && solverCap.length === nPts) {
      pushReal(`i(${e.name})`, solverCap);
      continue;
    }
    const arr = new Float64Array(nPts);
    if (times && nPts > 1 && e.value !== 0) {
      const vp = getRealNodeSeries(voltages, e.nodes[0]!, nPts, zeroBuf);
      const vm = getRealNodeSeries(voltages, e.nodes[1]!, nPts, zeroBuf);
      for (let k = 1; k < nPts; k++) {
        const dt = times[k]! - times[k - 1]!;
        if (dt > 0) {
          const dv = (vp[k]! - vm[k]!) - (vp[k - 1]! - vm[k - 1]!);
          arr[k] = (e.value * dv) / dt;
        }
      }
    }
    pushReal(`i(${e.name})`, arr);
  }

  // 3. Diodes (non-synthetic)
  for (let i = 0; i < circuit.compiledDiodes.length; i++) {
    const el = circuit.diodes[i]!;
    const d = circuit.compiledDiodes[i]!;
    if (isSyntheticElementName(el.name)) continue;
    const rsEl = synthRes.get(`R__RS_${el.name}`);
    if (rsEl) {
      pushReal(`i(${el.name})`, resCurrent(rsEl));
      continue;
    }
    const va = getRealNodeSeries(voltages, el.nodes[0]!, nPts, zeroBuf);
    const vc = getRealNodeSeries(voltages, el.nodes[1]!, nPts, zeroBuf);
    const arr = new Float64Array(nPts);
    let prevQ = 0;
    const includeCap = Boolean(times && nPts > 1 && d.hasCap);
    for (let k = 0; k < nPts; k++) {
      const vd = va[k]! - vc[k]!;
      const ev = evalDiodeDcCurrent(d, vd);
      let cur = ev.id;
      if (includeCap) {
        const qNow = diodeChargeAndCap(d, vd, ev.idFwd, 0).q;
        if (k > 0) {
          const dt = times![k]! - times![k - 1]!;
          if (dt > 0) cur += (qNow - prevQ) / dt;
        }
        prevQ = qNow;
      }
      arr[k] = cur;
    }
    pushReal(`i(${el.name})`, arr);
  }

  // 4. BJTs: ic(q*), ib(q*), ie(q*)
  for (let i = 0; i < circuit.compiledBjts.length; i++) {
    const el = circuit.bjts[i]!;
    const q = circuit.compiledBjts[i]!;
    const rcEl = synthRes.get(`R__Q_RC_${el.name}`);
    const rbEl = synthRes.get(`R__Q_RB_${el.name}`);
    const reEl = synthRes.get(`R__Q_RE_${el.name}`);
    const vc = getRealNodeSeries(voltages, el.nodes[0]!, nPts, zeroBuf);
    const vb = getRealNodeSeries(voltages, el.nodes[1]!, nPts, zeroBuf);
    const ve = getRealNodeSeries(voltages, el.nodes[2]!, nPts, zeroBuf);
    const icArr = rcEl ? resCurrent(rcEl) : new Float64Array(nPts);
    const ibArr = rbEl ? resCurrent(rbEl) : new Float64Array(nPts);
    const ieArr = reEl ? resCurrent(reEl) : new Float64Array(nPts);
    if (!rcEl || !rbEl || !reEl) {
      for (let k = 0; k < nPts; k++) {
        const vbe = q.pol * (vb[k]! - ve[k]!);
        const vbc = q.pol * (vb[k]! - vc[k]!);
        const gp = evalBjtGummelPoon(q, vbe, vbc);
        const ic = q.pol * (gp.iCe - gp.ibc);
        const ib = q.pol * (gp.ibe + gp.ibc);
        if (!rcEl) icArr[k] = ic;
        if (!rbEl) ibArr[k] = ib;
        if (!reEl) ieArr[k] = -(icArr[k]! + ibArr[k]!);
      }
    }
    pushReal(`ic(${el.name})`, icArr);
    pushReal(`ib(${el.name})`, ibArr);
    pushReal(`ie(${el.name})`, ieArr);
  }

  // 5. MOSFETs / VDMOS: id(m*), ig(m*), is(m*)
  for (let i = 0; i < circuit.compiledMos.length; i++) {
    const el = circuit.mosfets[i]!;
    const m = circuit.compiledMos[i]!;
    const rdEl = synthRes.get(`R__VDMOS_RD_${el.name}`);
    const rgEl = synthRes.get(`R__VDMOS_RG_${el.name}`);
    const rsEl = synthRes.get(`R__VDMOS_RS_${el.name}`);
    const bdEntry = synthVdmosBd.get(`D__VDMOS_BD_${el.name}`);
    const vd = getRealNodeSeries(voltages, el.nodes[0]!, nPts, zeroBuf);
    const vg = getRealNodeSeries(voltages, el.nodes[1]!, nPts, zeroBuf);
    const vs = getRealNodeSeries(voltages, el.nodes[2]!, nPts, zeroBuf);
    const vb = getRealNodeSeries(voltages, el.nodes[3]!, nPts, zeroBuf);
    const idArr = rdEl ? resCurrent(rdEl) : new Float64Array(nPts);
    const igArr = rgEl ? resCurrent(rgEl) : new Float64Array(nPts);
    const isArr = rsEl ? resCurrent(rsEl) : new Float64Array(nPts);
    if (!rdEl || !rsEl) {
      for (let k = 0; k < nPts; k++) {
        const vgs = m.pol * (vg[k]! - vs[k]!);
        const vds = m.pol * (vd[k]! - vs[k]!);
        const vsb = m.pol * (vs[k]! - vb[k]!);
        const ev = evalMosLevel1(m, vgs, vds, vsb);
        const idCh = m.pol * ev.idd;
        let ibd = 0;
        let ibs = 0;
        if (!m.isVdmos && m.isat > 0) {
          const vbd = m.pol * (vb[k]! - vd[k]!);
          const vbs = m.pol * (vb[k]! - vs[k]!);
          ibd = m.pol * evalSimpleDiodeCurrent(m.isat, m.vt, vbd);
          ibs = m.pol * evalSimpleDiodeCurrent(m.isat, m.vt, vbs);
        }
        if (!rdEl) idArr[k] = idCh - ibd;
        if (!rsEl) isArr[k] = -idCh - ibs;
      }
    }
    if (bdEntry) {
      const bdRs = synthRes.get(`R__RS_${bdEntry.el.name}`);
      const ibdArr = bdRs
        ? resCurrent(bdRs)
        : (() => {
            const va = getRealNodeSeries(voltages, bdEntry.el.nodes[0]!, nPts, zeroBuf);
            const vc = getRealNodeSeries(voltages, bdEntry.el.nodes[1]!, nPts, zeroBuf);
            const a = new Float64Array(nPts);
            for (let k = 0; k < nPts; k++) a[k] = evalDiodeDcCurrent(bdEntry.dev, va[k]! - vc[k]!).id;
            return a;
          })();
      for (let k = 0; k < nPts; k++) {
        idArr[k]! -= m.pol * ibdArr[k]!;
        isArr[k]! += m.pol * ibdArr[k]!;
      }
    }
    pushReal(`id(${el.name})`, idArr);
    pushReal(`ig(${el.name})`, igArr);
    pushReal(`is(${el.name})`, isArr);
  }

  // 6. JFETs / MESFETs: id(j*), ig(j*), is(j*)
  const jfetEls = circuit.elements.filter((e) => e.kind === 'J' || e.kind === 'Z');
  for (let i = 0; i < circuit.compiledJfets.length; i++) {
    const el = jfetEls[i]!;
    const j = circuit.compiledJfets[i]!;
    const vd = getRealNodeSeries(voltages, el.nodes[0]!, nPts, zeroBuf);
    const vg = getRealNodeSeries(voltages, el.nodes[1]!, nPts, zeroBuf);
    const vs = getRealNodeSeries(voltages, el.nodes[2]!, nPts, zeroBuf);
    const idArr = new Float64Array(nPts);
    const igArr = new Float64Array(nPts);
    const isArr = new Float64Array(nPts);
    for (let k = 0; k < nPts; k++) {
      const ev = evalJfetOrMesfet(j, vg[k]! - vs[k]!, vd[k]! - vs[k]!);
      const id = j.pol * (ev.id - ev.igd);
      const ig = j.pol * (ev.igs + ev.igd);
      idArr[k] = id;
      igArr[k] = ig;
      isArr[k] = -(id + ig);
    }
    pushReal(`id(${el.name})`, idArr);
    pushReal(`ig(${el.name})`, igArr);
    pushReal(`is(${el.name})`, isArr);
  }

  return out;
}

/**
 * Extract complex AC small-signal device currents (i(R), i(C), i(L),
 * i(D), ic/ib/ie(Q), id/ig/is(M, J)) at each frequency point.
 */
export function extractComplexDeviceCurrents(
  circuit: NativeCircuit,
  voltages: Record<string, { re: Float64Array; im: Float64Array }>,
  freqs: Float64Array,
  existingBranchNames: ReadonlySet<string>,
): Array<{ name: string; data: Series }> {
  const nF = freqs.length;
  const zeroBuf = new Float64Array(nF);
  const out: Array<{ name: string; data: Series }> = [];

  const synthRes = new Map<string, NativeElement>();
  for (const e of circuit.elements) {
    if (e.kind === 'R' && isSyntheticElementName(e.name)) synthRes.set(e.name, e);
  }

  const pushComplex = (name: string, re: Float64Array, im: Float64Array): void => {
    const key = name.toLowerCase();
    if (existingBranchNames.has(key)) return;
    out.push({ name: key, data: { kind: 'complex', re, im } });
  };

  const resCurrentAc = (r: NativeElement): { re: Float64Array; im: Float64Array } => {
    const vp = getComplexNodeSeries(voltages, r.nodes[0]!, zeroBuf);
    const vm = getComplexNodeSeries(voltages, r.nodes[1]!, zeroBuf);
    const re = new Float64Array(nF);
    const im = new Float64Array(nF);
    const invR = 1 / (r.value === 0 ? 1e-6 : r.value);
    for (let f = 0; f < nF; f++) {
      re[f] = (vp.re[f]! - vm.re[f]!) * invR;
      im[f] = (vp.im[f]! - vm.im[f]!) * invR;
    }
    return { re, im };
  };

  // 1. Resistors (non-synthetic)
  for (const e of circuit.elements) {
    if (e.kind !== 'R' || isSyntheticElementName(e.name)) continue;
    const c = resCurrentAc(e);
    pushComplex(`i(${e.name})`, c.re, c.im);
  }

  // 2. Capacitors: I = j * w * C * (Vp - Vm)
  for (const e of circuit.elements) {
    if (e.kind !== 'C') continue;
    const vp = getComplexNodeSeries(voltages, e.nodes[0]!, zeroBuf);
    const vm = getComplexNodeSeries(voltages, e.nodes[1]!, zeroBuf);
    const re = new Float64Array(nF);
    const im = new Float64Array(nF);
    for (let f = 0; f < nF; f++) {
      const wc = 2 * Math.PI * freqs[f]! * e.value;
      const dRe = vp.re[f]! - vm.re[f]!;
      const dIm = vp.im[f]! - vm.im[f]!;
      re[f] = -wc * dIm;
      im[f] = wc * dRe;
    }
    pushComplex(`i(${e.name})`, re, im);
  }

  // 3. Inductors (only when not already in MNA AC branch currents): I = -j / (w * L) * (Vp - Vm)
  for (const e of circuit.elements) {
    if (e.kind !== 'L') continue;
    if (existingBranchNames.has(`i(${e.name.toLowerCase()})`)) continue;
    const vp = getComplexNodeSeries(voltages, e.nodes[0]!, zeroBuf);
    const vm = getComplexNodeSeries(voltages, e.nodes[1]!, zeroBuf);
    const re = new Float64Array(nF);
    const im = new Float64Array(nF);
    for (let f = 0; f < nF; f++) {
      const wl = 2 * Math.PI * freqs[f]! * e.value;
      if (wl > 0) {
        const invWl = 1 / wl;
        const dRe = vp.re[f]! - vm.re[f]!;
        const dIm = vp.im[f]! - vm.im[f]!;
        re[f] = dIm * invWl;
        im[f] = -dRe * invWl;
      }
    }
    pushComplex(`i(${e.name})`, re, im);
  }

  // 4. Synthetic-resistor-backed diodes & BJTs in AC (exact via external series R)
  for (let i = 0; i < circuit.compiledDiodes.length; i++) {
    const el = circuit.diodes[i]!;
    if (isSyntheticElementName(el.name)) continue;
    const rsEl = synthRes.get(`R__RS_${el.name}`);
    if (rsEl) {
      const c = resCurrentAc(rsEl);
      pushComplex(`i(${el.name})`, c.re, c.im);
    }
  }
  for (let i = 0; i < circuit.compiledBjts.length; i++) {
    const el = circuit.bjts[i]!;
    const rcEl = synthRes.get(`R__Q_RC_${el.name}`);
    const rbEl = synthRes.get(`R__Q_RB_${el.name}`);
    const reEl = synthRes.get(`R__Q_RE_${el.name}`);
    if (rcEl) {
      const c = resCurrentAc(rcEl);
      pushComplex(`ic(${el.name})`, c.re, c.im);
    }
    if (rbEl) {
      const c = resCurrentAc(rbEl);
      pushComplex(`ib(${el.name})`, c.re, c.im);
    }
    if (reEl) {
      const c = resCurrentAc(reEl);
      pushComplex(`ie(${el.name})`, c.re, c.im);
    }
  }

  return out;
}
