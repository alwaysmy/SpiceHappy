/**
 * Post-solve device branch & terminal current extractor for the native engine.
 *
 * Computes passive-into-pin currents (i(R), i(C), i(L), i(D),
 * ic/ib/ie(Q), id/ig/is(M, J, Z)) directly from converged node voltages
 * without adding a single extra row/column to the MNA matrix.
 *
 * Synthetic parasitic elements injected by netlist lowering (R__RS_...,
 * R__Q_RC/RB/RE_..., R__J_RD/RS_..., R__M_RD/RS_..., R__VDMOS_RD/RG/RS_...,
 * D__VDMOS_BD_...) are suppressed from user output and used to recover exact
 * external terminal currents.
 */
import type { Series } from '../raw/types.js';
import type { NativeCircuit } from './circuit.js';
import type { CompiledBjt, CompiledDiode, CompiledJfet, CompiledMos, NonlinearCapCurrents } from './devices.js';
import {
  bjtChargeAndCap,
  diodeChargeAndCap,
  evalBjtGummelPoon,
  evalJfetCaps,
  evalJfetOrMesfet,
  evalMosCaps,
  evalMosLevel1,
} from './devices.js';
import type { NativeElement } from './netlist.js';

const SYNTHETIC_PREFIX_RE = /^(?:R__(?:RS|Q_R[CBE]|J_R[DS]|M_R[DS]|VDMOS_R[DGS])_|D__VDMOS_BD_)/;

export function isSyntheticElementName(name: string): boolean {
  if (name.length < 7 || name.charCodeAt(1) !== 95 || name.charCodeAt(2) !== 95) return false;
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
  nlCapCurrents?: NonlinearCapCurrents,
): Array<{ name: string; data: Series }> {
  const firstNode = circuit.nodes[0];
  const nPts = firstNode ? (voltages[firstNode]?.length ?? 1) : 1;
  const zeroBuf = new Float64Array(nPts);
  const out: Array<{ name: string; data: Series }> = [];

  // Index synthetic parasitic resistors & VDMOS body diodes for exact external current recovery.
  const synthRes = new Map<string, NativeElement>();
  const synthVdmosBd = new Map<string, { el: NativeElement; dev: CompiledDiode; index: number }>();
  for (const e of circuit.elements) {
    if (e.kind === 'R' && isSyntheticElementName(e.name)) {
      synthRes.set(e.name, e);
    }
  }
  for (let i = 0; i < circuit.compiledDiodes.length; i++) {
    const el = circuit.diodes[i]!;
    if (el.name.startsWith('D__VDMOS_BD_')) {
      synthVdmosBd.set(el.name, { el, dev: circuit.compiledDiodes[i]!, index: i });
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
    const exactDi = nlCapCurrents?.diodeI[i];
    let prevQ = 0;
    const includeCap = Boolean(!exactDi && times && nPts > 1 && d.hasCap);
    for (let k = 0; k < nPts; k++) {
      const vd = va[k]! - vc[k]!;
      const ev = evalDiodeDcCurrent(d, vd);
      let cur = ev.id;
      if (exactDi && exactDi.length === nPts) {
        cur += exactDi[k]!;
      } else if (includeCap) {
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
      const exactIbe = nlCapCurrents?.bjtIbe[i];
      const exactIbc = nlCapCurrents?.bjtIbc[i];
      const useExactNl = Boolean(exactIbe && exactIbc && exactIbe.length === nPts && exactIbc.length === nPts);
      const includeCap = Boolean(!useExactNl && times && nPts > 1 && q.hasCap);
      let prevQbe = 0;
      let prevQbc = 0;
      for (let k = 0; k < nPts; k++) {
        const vbe = q.pol * (vb[k]! - ve[k]!);
        const vbc = q.pol * (vb[k]! - vc[k]!);
        const gp = evalBjtGummelPoon(q, vbe, vbc);
        let iqbe = 0;
        let iqbc = 0;
        if (useExactNl) {
          iqbe = exactIbe![k]!;
          iqbc = exactIbc![k]!;
        } else if (includeCap) {
          const qc = bjtChargeAndCap(q, vbe, vbc, gp.ifwd, gp.irev, gp.gmfRaw, gp.gmrRaw);
          if (k > 0) {
            const dt = times![k]! - times![k - 1]!;
            if (dt > 0) {
              iqbe = (qc.qbe - prevQbe) / dt;
              iqbc = (qc.qbc - prevQbc) / dt;
            }
          }
          prevQbe = qc.qbe;
          prevQbc = qc.qbc;
        }
        const ic = q.pol * (gp.iCe - gp.ibc - iqbc);
        const ib = q.pol * (gp.ibe + gp.ibc + iqbe + iqbc);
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
    const mosPar = m.isVdmos ? undefined : circuit.mosParasiticResistors.get(el.name);
    const rdEl = m.isVdmos
      ? synthRes.get(`R__VDMOS_RD_${el.name}`)
      : (mosPar?.rd ? synthRes.get(mosPar.rd) : undefined);
    const rgEl = m.isVdmos ? synthRes.get(`R__VDMOS_RG_${el.name}`) : undefined;
    const rsEl = m.isVdmos
      ? synthRes.get(`R__VDMOS_RS_${el.name}`)
      : (mosPar?.rs ? synthRes.get(mosPar.rs) : undefined);
    const bdEntry = m.isVdmos ? synthVdmosBd.get(`D__VDMOS_BD_${el.name}`) : undefined;
    const vd = getRealNodeSeries(voltages, el.nodes[0]!, nPts, zeroBuf);
    const vg = getRealNodeSeries(voltages, el.nodes[1]!, nPts, zeroBuf);
    const vs = getRealNodeSeries(voltages, el.nodes[2]!, nPts, zeroBuf);
    const vb = getRealNodeSeries(voltages, el.nodes[3]!, nPts, zeroBuf);
    const idArr = rdEl ? resCurrent(rdEl) : new Float64Array(nPts);
    const igArr = rgEl ? resCurrent(rgEl) : new Float64Array(nPts);
    const isArr = rsEl ? resCurrent(rsEl) : new Float64Array(nPts);
    if (!rdEl || !rgEl || !rsEl) {
      const exIgs = nlCapCurrents?.mosIgs[i];
      const exIgd = nlCapCurrents?.mosIgd[i];
      const exIgb = nlCapCurrents?.mosIgb[i];
      const exIbd = nlCapCurrents?.mosIbd[i];
      const exIbs = nlCapCurrents?.mosIbs[i];
      const useExactNl = Boolean(
        exIgs && exIgd && exIgb && exIbd && exIbs &&
        exIgs.length === nPts && exIgd.length === nPts && exIgb.length === nPts &&
        exIbd.length === nPts && exIbs.length === nPts,
      );
      const includeCap = Boolean(!useExactNl && times && nPts > 1 && m.hasCap);
      let prevVgs = 0;
      let prevVgd = 0;
      let prevVgb = 0;
      let prevCgs = 0;
      let prevCgd = 0;
      let prevCgb = 0;
      let prevQbd = 0;
      let prevQbs = 0;
      let prevQgd = 0;
      for (let k = 0; k < nPts; k++) {
        const vgs = m.pol * (vg[k]! - vs[k]!);
        const vds = m.pol * (vd[k]! - vs[k]!);
        const vsb = m.pol * (vs[k]! - vb[k]!);
        const vbd = m.pol * (vb[k]! - vd[k]!);
        const vbs = m.pol * (vb[k]! - vs[k]!);
        const vgd = vgs - vds;
        const vgb = vgs + vsb;
        const ev = evalMosLevel1(m, vgs, vds, vsb);
        let ibd = 0;
        let ibs = 0;
        if (!m.isVdmos && m.isat > 0) {
          ibd = evalSimpleDiodeCurrent(m.isat, m.vt, vbd);
          ibs = evalSimpleDiodeCurrent(m.isat, m.vt, vbs);
        }
        let igsPol = 0;
        let igdPol = 0;
        let igbPol = 0;
        let iqbd = 0;
        let iqbs = 0;
        if (useExactNl) {
          // mIgs/mIgd/mIgb are already polarized in circuit.ts; mIbd/mIbs are unpolarized.
          igsPol = exIgs![k]!;
          igdPol = exIgd![k]!;
          igbPol = exIgb![k]!;
          iqbd = exIbd![k]!;
          iqbs = exIbs![k]!;
        } else if (includeCap) {
          const caps = evalMosCaps(m, vgs, vds, vsb, vbd, vbs);
          if (k > 0) {
            const dt = times![k]! - times![k - 1]!;
            if (dt > 0) {
              if (m.isVdmos) {
                igsPol = m.pol * ((m.cgsVdmos * (vgs - prevVgs)) / dt);
                igdPol = m.pol * ((caps.qgd - prevQgd) / dt);
              } else {
                igsPol = m.pol * ((0.5 * (prevCgs + caps.cgs) * (vgs - prevVgs)) / dt);
                igdPol = m.pol * ((0.5 * (prevCgd + caps.cgd) * (vgd - prevVgd)) / dt);
                igbPol = m.pol * ((0.5 * (prevCgb + caps.cgb) * (vgb - prevVgb)) / dt);
                iqbd = (caps.qbd - prevQbd) / dt;
                iqbs = (caps.qbs - prevQbs) / dt;
              }
            }
          }
          prevVgs = vgs;
          prevVgd = vgd;
          prevVgb = vgb;
          prevCgs = caps.cgs;
          prevCgd = caps.cgd;
          prevCgb = caps.cgb;
          prevQbd = caps.qbd;
          prevQbs = caps.qbs;
          prevQgd = caps.qgd;
        }
        if (!rgEl) igArr[k] = igsPol + igdPol + igbPol;
        if (!rdEl) idArr[k] = m.pol * (ev.idd - ibd - iqbd) - igdPol;
        if (!rsEl) isArr[k] = m.pol * (-ev.idd - ibs - iqbs) - igsPol;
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
            const exactBdI = nlCapCurrents?.diodeI[bdEntry.index];
            const includeBdCap = Boolean(!exactBdI && times && nPts > 1 && bdEntry.dev.hasCap);
            let prevBdQ = 0;
            for (let k = 0; k < nPts; k++) {
              const vbdDiode = va[k]! - vc[k]!;
              const ev = evalDiodeDcCurrent(bdEntry.dev, vbdDiode);
              let cur = ev.id;
              if (exactBdI && exactBdI.length === nPts) {
                cur += exactBdI[k]!;
              } else if (includeBdCap) {
                const qNow = diodeChargeAndCap(bdEntry.dev, vbdDiode, ev.idFwd, 0).q;
                if (k > 0) {
                  const dt = times![k]! - times![k - 1]!;
                  if (dt > 0) cur += (qNow - prevBdQ) / dt;
                }
                prevBdQ = qNow;
              }
              a[k] = cur;
            }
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
    const jPar = circuit.jfetParasiticResistors.get(el.name);
    const rdEl = jPar?.rd ? synthRes.get(jPar.rd) : undefined;
    const rsEl = jPar?.rs ? synthRes.get(jPar.rs) : undefined;
    const vd = getRealNodeSeries(voltages, el.nodes[0]!, nPts, zeroBuf);
    const vg = getRealNodeSeries(voltages, el.nodes[1]!, nPts, zeroBuf);
    const vs = getRealNodeSeries(voltages, el.nodes[2]!, nPts, zeroBuf);
    const idArr = rdEl ? resCurrent(rdEl) : new Float64Array(nPts);
    const igArr = new Float64Array(nPts);
    const isArr = rsEl ? resCurrent(rsEl) : new Float64Array(nPts);
    const exactJgs = nlCapCurrents?.jfetIgs[i];
    const exactJgd = nlCapCurrents?.jfetIgd[i];
    const useExactNl = Boolean(exactJgs && exactJgd && exactJgs.length === nPts && exactJgd.length === nPts);
    const includeCap = Boolean(!useExactNl && times && nPts > 1 && j.hasCap);
    let prevQgs = 0;
    let prevQgd = 0;
    for (let k = 0; k < nPts; k++) {
      const vgsRaw = vg[k]! - vs[k]!;
      const vdsRaw = vd[k]! - vs[k]!;
      const ev = evalJfetOrMesfet(j, vgsRaw, vdsRaw);
      let iGsCap = 0;
      let iGdCap = 0;
      if (useExactNl) {
        iGsCap = j.pol * exactJgs![k]!;
        iGdCap = j.pol * exactJgd![k]!;
      } else if (includeCap) {
        const caps = evalJfetCaps(j, vgsRaw, vdsRaw);
        if (k > 0) {
          const dt = times![k]! - times![k - 1]!;
          if (dt > 0) {
            iGsCap = j.pol * ((caps.qgs - prevQgs) / dt);
            iGdCap = j.pol * ((caps.qgd - prevQgd) / dt);
          }
        }
        prevQgs = caps.qgs;
        prevQgd = caps.qgd;
      }
      const ig = j.pol * (ev.igs + ev.igd) + iGsCap + iGdCap;
      if (rdEl && rsEl) {
        // When both RD and RS are present, id and is are linear in node voltages,
        // so -(id + is) preserves exact KCL and avoids O(dt^2) exponential chord
        // error during adaptive TRAN interpolation when gate junctions conduct.
        // For tiny reverse-bias gate leakage (<= 100 nA), keep direct evaluation
        // so pA-level ig is not swamped by solver voltage-tolerance noise / Rd.
        const igKcl = -(idArr[k]! + isArr[k]!);
        igArr[k] = Math.abs(igKcl) > 1e-7 || Math.abs(ig) > 1e-7 ? igKcl : ig;
      } else if (rdEl) {
        igArr[k] = ig;
        isArr[k] = -(idArr[k]! + ig);
      } else if (rsEl) {
        igArr[k] = ig;
        idArr[k] = -(isArr[k]! + ig);
      } else {
        igArr[k] = ig;
        idArr[k] = j.pol * (ev.id - ev.igd) - iGdCap;
        isArr[k] = -(idArr[k]! + ig);
      }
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
  const synthVdmosBd = new Map<string, { el: NativeElement; dev: CompiledDiode }>();
  for (const e of circuit.elements) {
    if (e.kind === 'R' && isSyntheticElementName(e.name)) synthRes.set(e.name, e);
  }
  for (let i = 0; i < circuit.compiledDiodes.length; i++) {
    const el = circuit.diodes[i]!;
    if (el.name.startsWith('D__VDMOS_BD_')) {
      synthVdmosBd.set(el.name, { el, dev: circuit.compiledDiodes[i]! });
    }
  }

  let cachedOp: Record<string, number> | null = null;
  const getOpV = (nodeName: string): number => {
    if (nodeName === '' || nodeName === '0') return 0;
    if (!cachedOp) cachedOp = circuit.solveOperatingPoint('dc').voltages;
    return cachedOp[nodeName] ?? 0;
  };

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

  const diodeAcCurrent = (el: NativeElement, dev: CompiledDiode): { re: Float64Array; im: Float64Array } => {
    const rsEl = synthRes.get(`R__RS_${el.name}`);
    if (rsEl) return resCurrentAc(rsEl);
    const va = getComplexNodeSeries(voltages, el.nodes[0]!, zeroBuf);
    const vc = getComplexNodeSeries(voltages, el.nodes[1]!, zeroBuf);
    const vd0 = getOpV(el.nodes[0]!) - getOpV(el.nodes[1]!);
    const arg = Math.max(Math.min(vd0 / dev.nvt, 80), -80);
    const ex = Math.exp(arg);
    const gdFwd = (dev.isat / dev.nvt) * ex;
    let gd = gdFwd + 1e-12;
    if (dev.bv > 0) {
      const ib = dev.ibv * Math.exp(Math.max(Math.min(-(vd0 + dev.bv) / dev.nvt, 60), -60));
      gd += ib / dev.nvt;
    }
    const cd = dev.hasCap ? diodeChargeAndCap(dev, vd0, dev.isat * (ex - 1), gdFwd).cap : 0;
    const re = new Float64Array(nF);
    const im = new Float64Array(nF);
    for (let f = 0; f < nF; f++) {
      const wcd = 2 * Math.PI * freqs[f]! * cd;
      const dRe = va.re[f]! - vc.re[f]!;
      const dIm = va.im[f]! - vc.im[f]!;
      re[f] = gd * dRe - wcd * dIm;
      im[f] = gd * dIm + wcd * dRe;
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

  // 4. Diodes in AC (exact via external Rs when present, else linearized gd + j*w*cd)
  for (let i = 0; i < circuit.compiledDiodes.length; i++) {
    const el = circuit.diodes[i]!;
    if (isSyntheticElementName(el.name)) continue;
    const c = diodeAcCurrent(el, circuit.compiledDiodes[i]!);
    pushComplex(`i(${el.name})`, c.re, c.im);
  }

  // 5. BJTs in AC (exact via external Rc/Rb/Re when present, else linearized GP + j*w*cbe/cbc)
  for (let i = 0; i < circuit.compiledBjts.length; i++) {
    const el = circuit.bjts[i]!;
    const q = circuit.compiledBjts[i]!;
    const rcEl = synthRes.get(`R__Q_RC_${el.name}`);
    const rbEl = synthRes.get(`R__Q_RB_${el.name}`);
    const reEl = synthRes.get(`R__Q_RE_${el.name}`);
    const ic = rcEl ? resCurrentAc(rcEl) : { re: new Float64Array(nF), im: new Float64Array(nF) };
    const ib = rbEl ? resCurrentAc(rbEl) : { re: new Float64Array(nF), im: new Float64Array(nF) };
    const ie = reEl ? resCurrentAc(reEl) : { re: new Float64Array(nF), im: new Float64Array(nF) };
    if (!rcEl || !rbEl || !reEl) {
      const vc = getComplexNodeSeries(voltages, el.nodes[0]!, zeroBuf);
      const vb = getComplexNodeSeries(voltages, el.nodes[1]!, zeroBuf);
      const ve = getComplexNodeSeries(voltages, el.nodes[2]!, zeroBuf);
      const vbe0 = q.pol * (getOpV(el.nodes[1]!) - getOpV(el.nodes[2]!));
      const vbc0 = q.pol * (getOpV(el.nodes[1]!) - getOpV(el.nodes[0]!));
      const gp = evalBjtGummelPoon(q, vbe0, vbc0);
      let cbe = 0;
      let cbc = 0;
      if (q.hasCap) {
        const qc = bjtChargeAndCap(q, vbe0, vbc0, gp.ifwd, gp.irev, gp.gmfRaw, gp.gmrRaw);
        cbe = qc.cbe;
        cbc = qc.cbc;
      }
      for (let f = 0; f < nF; f++) {
        const w = 2 * Math.PI * freqs[f]!;
        const vbeRe = q.pol * (vb.re[f]! - ve.re[f]!);
        const vbeIm = q.pol * (vb.im[f]! - ve.im[f]!);
        const vbcRe = q.pol * (vb.re[f]! - vc.re[f]!);
        const vbcIm = q.pol * (vb.im[f]! - vc.im[f]!);
        const wcbe = w * cbe;
        const wcbc = w * cbc;
        const ibeRe = gp.gbe * vbeRe - wcbe * vbeIm;
        const ibeIm = gp.gbe * vbeIm + wcbe * vbeRe;
        const ibcRe = gp.gbc * vbcRe - wcbc * vbcIm;
        const ibcIm = gp.gbc * vbcIm + wcbc * vbcRe;
        const iceRe = gp.gm * vbeRe - gp.gmr * vbcRe;
        const iceIm = gp.gm * vbeIm - gp.gmr * vbcIm;
        if (!rcEl) {
          ic.re[f] = q.pol * (iceRe - ibcRe);
          ic.im[f] = q.pol * (iceIm - ibcIm);
        }
        if (!rbEl) {
          ib.re[f] = q.pol * (ibeRe + ibcRe);
          ib.im[f] = q.pol * (ibeIm + ibcIm);
        }
        if (!reEl) {
          ie.re[f] = -(ic.re[f]! + ib.re[f]!);
          ie.im[f] = -(ic.im[f]! + ib.im[f]!);
        }
      }
    }
    pushComplex(`ic(${el.name})`, ic.re, ic.im);
    pushComplex(`ib(${el.name})`, ib.re, ib.im);
    pushComplex(`ie(${el.name})`, ie.re, ie.im);
  }

  // 6. MOSFETs / VDMOS in AC (matching ac-solver.ts sign conventions exactly)
  for (let i = 0; i < circuit.compiledMos.length; i++) {
    const el = circuit.mosfets[i]!;
    const m = circuit.compiledMos[i]!;
    const mosPar = m.isVdmos ? undefined : circuit.mosParasiticResistors.get(el.name);
    const rdEl = m.isVdmos
      ? synthRes.get(`R__VDMOS_RD_${el.name}`)
      : (mosPar?.rd ? synthRes.get(mosPar.rd) : undefined);
    const rgEl = m.isVdmos ? synthRes.get(`R__VDMOS_RG_${el.name}`) : undefined;
    const rsEl = m.isVdmos
      ? synthRes.get(`R__VDMOS_RS_${el.name}`)
      : (mosPar?.rs ? synthRes.get(mosPar.rs) : undefined);
    const bdEntry = m.isVdmos ? synthVdmosBd.get(`D__VDMOS_BD_${el.name}`) : undefined;
    const id = rdEl ? resCurrentAc(rdEl) : { re: new Float64Array(nF), im: new Float64Array(nF) };
    const ig = rgEl ? resCurrentAc(rgEl) : { re: new Float64Array(nF), im: new Float64Array(nF) };
    const is = rsEl ? resCurrentAc(rsEl) : { re: new Float64Array(nF), im: new Float64Array(nF) };
    if (!rdEl || !rgEl || !rsEl) {
      const vd = getComplexNodeSeries(voltages, el.nodes[0]!, zeroBuf);
      const vg = getComplexNodeSeries(voltages, el.nodes[1]!, zeroBuf);
      const vs = getComplexNodeSeries(voltages, el.nodes[2]!, zeroBuf);
      const vb = getComplexNodeSeries(voltages, el.nodes[3]!, zeroBuf);
      const vd0 = getOpV(el.nodes[0]!);
      const vg0 = getOpV(el.nodes[1]!);
      const vs0 = getOpV(el.nodes[2]!);
      const vb0 = getOpV(el.nodes[3]!);
      const vgs0 = m.pol * (vg0 - vs0);
      const vds0 = m.pol * (vd0 - vs0);
      const vsb0 = m.pol * (vs0 - vb0);
      const vbd0 = m.pol * (vb0 - vd0);
      const vbs0 = m.pol * (vb0 - vs0);
      const { gm, gds, gmb } = evalMosLevel1(m, vgs0, vds0, vsb0);
      let gbd = 0;
      let gbs = 0;
      if (m.isat > 0) {
        if (m.b !== m.d) {
          gbd = (m.isat / m.vt) * Math.exp(Math.max(Math.min(vbd0 / m.vt, 80), -80)) + 1e-12;
        }
        if (m.b !== m.s) {
          gbs = (m.isat / m.vt) * Math.exp(Math.max(Math.min(vbs0 / m.vt, 80), -80)) + 1e-12;
        }
      }
      const caps = m.hasCap
        ? evalMosCaps(m, vgs0, vds0, vsb0, vbd0, vbs0)
        : { cgs: 0, cgd: 0, cgb: 0, cbd: 0, cbs: 0, qbd: 0, qbs: 0, qgd: 0 };
      for (let f = 0; f < nF; f++) {
        const w = 2 * Math.PI * freqs[f]!;
        const vgsRe = m.pol * (vg.re[f]! - vs.re[f]!);
        const vgsIm = m.pol * (vg.im[f]! - vs.im[f]!);
        const vdsRe = m.pol * (vd.re[f]! - vs.re[f]!);
        const vdsIm = m.pol * (vd.im[f]! - vs.im[f]!);
        const vgdRe = m.pol * (vg.re[f]! - vd.re[f]!);
        const vgdIm = m.pol * (vg.im[f]! - vd.im[f]!);
        const vgbRe = m.pol * (vg.re[f]! - vb.re[f]!);
        const vgbIm = m.pol * (vg.im[f]! - vb.im[f]!);
        const vbdRe = m.pol * (vb.re[f]! - vd.re[f]!);
        const vbdIm = m.pol * (vb.im[f]! - vd.im[f]!);
        const vbsRe = m.pol * (vb.re[f]! - vs.re[f]!);
        const vbsIm = m.pol * (vb.im[f]! - vs.im[f]!);
        // ac-solver.ts stamps addVccs(d, s, b, s, gmb) => +gmb * Vbs
        const ichRe = gm * vgsRe + gds * vdsRe + gmb * vbsRe;
        const ichIm = gm * vgsIm + gds * vdsIm + gmb * vbsIm;
        const igsRe = -(w * caps.cgs) * vgsIm;
        const igsIm = (w * caps.cgs) * vgsRe;
        const igdRe = -(w * caps.cgd) * vgdIm;
        const igdIm = (w * caps.cgd) * vgdRe;
        const igbRe = -(w * caps.cgb) * vgbIm;
        const igbIm = (w * caps.cgb) * vgbRe;
        const ibdRe = gbd * vbdRe - (w * caps.cbd) * vbdIm;
        const ibdIm = gbd * vbdIm + (w * caps.cbd) * vbdRe;
        const ibsRe = gbs * vbsRe - (w * caps.cbs) * vbsIm;
        const ibsIm = gbs * vbsIm + (w * caps.cbs) * vbsRe;
        if (!rgEl) {
          ig.re[f] = m.pol * (igsRe + igdRe + igbRe);
          ig.im[f] = m.pol * (igsIm + igdIm + igbIm);
        }
        if (!rdEl) {
          id.re[f] = m.pol * (ichRe - igdRe - ibdRe);
          id.im[f] = m.pol * (ichIm - igdIm - ibdIm);
        }
        if (!rsEl) {
          is.re[f] = m.pol * (-ichRe - igsRe - ibsRe);
          is.im[f] = m.pol * (-ichIm - igsIm - ibsIm);
        }
      }
    }
    if (bdEntry) {
      const ibdAc = diodeAcCurrent(bdEntry.el, bdEntry.dev);
      for (let f = 0; f < nF; f++) {
        id.re[f]! -= m.pol * ibdAc.re[f]!;
        id.im[f]! -= m.pol * ibdAc.im[f]!;
        is.re[f]! += m.pol * ibdAc.re[f]!;
        is.im[f]! += m.pol * ibdAc.im[f]!;
      }
    }
    pushComplex(`id(${el.name})`, id.re, id.im);
    pushComplex(`ig(${el.name})`, ig.re, ig.im);
    pushComplex(`is(${el.name})`, is.re, is.im);
  }

  // 7. JFETs / MESFETs in AC (matching ac-solver.ts linearized stamp)
  const jfetEls = circuit.elements.filter((e) => e.kind === 'J' || e.kind === 'Z');
  for (let i = 0; i < circuit.compiledJfets.length; i++) {
    const el = jfetEls[i]!;
    const j = circuit.compiledJfets[i]!;
    const jPar = circuit.jfetParasiticResistors.get(el.name);
    const rdEl = jPar?.rd ? synthRes.get(jPar.rd) : undefined;
    const rsEl = jPar?.rs ? synthRes.get(jPar.rs) : undefined;
    const vd = getComplexNodeSeries(voltages, el.nodes[0]!, zeroBuf);
    const vg = getComplexNodeSeries(voltages, el.nodes[1]!, zeroBuf);
    const vs = getComplexNodeSeries(voltages, el.nodes[2]!, zeroBuf);
    const vgs0 = getOpV(el.nodes[1]!) - getOpV(el.nodes[2]!);
    const vds0 = getOpV(el.nodes[0]!) - getOpV(el.nodes[2]!);
    const { gm, gds, ggs, ggd } = evalJfetOrMesfet(j, vgs0, vds0);
    const jCaps = j.hasCap ? evalJfetCaps(j, vgs0, vds0) : { cgs: 0, cgd: 0, qgs: 0, qgd: 0 };
    const idAc = rdEl ? resCurrentAc(rdEl) : { re: new Float64Array(nF), im: new Float64Array(nF) };
    const igRe = new Float64Array(nF);
    const igIm = new Float64Array(nF);
    const isAc = rsEl ? resCurrentAc(rsEl) : { re: new Float64Array(nF), im: new Float64Array(nF) };
    for (let f = 0; f < nF; f++) {
      const w = 2 * Math.PI * freqs[f]!;
      const vgsR = vg.re[f]! - vs.re[f]!;
      const vgsI = vg.im[f]! - vs.im[f]!;
      const vdsR = vd.re[f]! - vs.re[f]!;
      const vdsI = vd.im[f]! - vs.im[f]!;
      const vgdR = vg.re[f]! - vd.re[f]!;
      const vgdI = vg.im[f]! - vd.im[f]!;
      const igsCapR = -(w * jCaps.cgs) * vgsI;
      const igsCapI = (w * jCaps.cgs) * vgsR;
      const igdCapR = -(w * jCaps.cgd) * vgdI;
      const igdCapI = (w * jCaps.cgd) * vgdR;
      const gR = ggs * vgsR + ggd * vgdR + igsCapR + igdCapR;
      const gI = ggs * vgsI + ggd * vgdI + igsCapI + igdCapI;
      igRe[f] = gR;
      igIm[f] = gI;
      if (!rdEl) {
        idAc.re[f] = gm * vgsR + gds * vdsR - ggd * vgdR - igdCapR;
        idAc.im[f] = gm * vgsI + gds * vdsI - ggd * vgdI - igdCapI;
      }
      if (!rsEl) {
        isAc.re[f] = -(idAc.re[f]! + gR);
        isAc.im[f] = -(idAc.im[f]! + gI);
      }
    }
    pushComplex(`id(${el.name})`, idAc.re, idAc.im);
    pushComplex(`ig(${el.name})`, igRe, igIm);
    pushComplex(`is(${el.name})`, isAc.re, isAc.im);
  }

  return out;
}
