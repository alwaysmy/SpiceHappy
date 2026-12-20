/**
 * Exact per-device operating-point region diagnostics for the native SPICE engine.
 *
 * Evaluates converged node voltages through the exact same compiled device
 * equations (`evalBjtGummelPoon`, `evalMosLevel1`, diode exponential + breakdown)
 * so reported terminal voltages, currents, and operating regions stay 100%
 * consistent with the solver's physical model.
 */
import type { BjtRegion, DeviceOpDiag, DiodeRegion, MosRegion } from '../diag/op-diag.js';
import type { NativeCircuit } from './circuit.js';
import { isSyntheticElementName } from './device-currents.js';
import { evalBjtGummelPoon, evalMosLevel1, type CompiledDiode } from './devices.js';

function nodeV(voltages: Record<string, number>, name: string): number {
  if (name === '0') return 0;
  return voltages[name] ?? 0;
}

function evalSimpleDiodeCurrent(isat: number, vt: number, v: number): number {
  const arg = v / vt;
  let ex: number;
  if (arg > 80) {
    const e80 = Math.exp(80);
    ex = e80 * (1 + arg - 80);
  } else if (arg < -80) {
    ex = Math.exp(-80);
  } else {
    ex = Math.exp(arg);
  }
  return isat * (ex - 1) + 1e-12 * v;
}

function evalDiodeDcParts(dev: CompiledDiode, v: number): { id: number; idBv: number } {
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
  let id = dev.isat * (ex - 1) + 1e-12 * v;
  let idBv = 0;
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
    idBv = dev.ibv * ebv;
    id -= idBv;
  }
  return { id, idBv };
}

function classifyDiode(dev: CompiledDiode, vd: number, id: number, idBv: number): DiodeRegion {
  if (dev.bv > 0 && vd < 0 && idBv > Math.max(1e-9, 10 * dev.isat)) return 'BREAKDOWN';
  if (vd > 0.05 && id > 1e-9) return 'FORWARD';
  if (vd < -0.05) return 'REVERSE';
  return 'ZERO';
}

function classifyBjt(vbe: number, vbc: number, ifwd: number, irev: number): BjtRegion {
  const beOn = (vbe > 0.4 && ifwd > 1e-11) || (vbe > 0.05 && ifwd > 1e-9);
  const bcOn = (vbc > 0.4 && irev > 1e-11) || (vbc > 0.05 && irev > 1e-9);
  if (beOn && bcOn) return 'SAT';
  if (beOn && !bcOn) return 'ACTIVE';
  if (!beOn && bcOn) return 'REVERSE_ACTIVE';
  return 'CUTOFF';
}

function classifyMos(vov: number, mVdsEff: number): MosRegion {
  if (vov <= 0) return 'CUTOFF';
  if (mVdsEff < vov) return 'LINEAR';
  return 'SAT';
}

/**
 * Extract exact operating-point diagnostics for all non-synthetic D, Q, and M
 * devices in a converged native circuit.
 */
export function extractNativeDeviceOpDiag(
  circuit: NativeCircuit,
  voltages: Record<string, number>,
): DeviceOpDiag[] {
  const out: DeviceOpDiag[] = [];

  // Index synthetic VDMOS body diodes (`D__VDMOS_BD_<mosName>`) so MOSFET `id`
  // includes freewheeling body-diode current just like `device-currents.ts`.
  const vdmosBodyDiodes = new Map<string, { anode: string; cathode: string; dev: CompiledDiode }>();
  for (let i = 0; i < circuit.compiledDiodes.length; i++) {
    const el = circuit.diodes[i]!;
    if (el.name.startsWith('D__VDMOS_BD_')) {
      vdmosBodyDiodes.set(el.name.slice('D__VDMOS_BD_'.length), {
        anode: el.nodes[0]!,
        cathode: el.nodes[1]!,
        dev: circuit.compiledDiodes[i]!,
      });
    }
  }

  for (let i = 0; i < circuit.compiledDiodes.length; i++) {
    const el = circuit.diodes[i]!;
    if (isSyntheticElementName(el.name)) continue;
    const d = circuit.compiledDiodes[i]!;
    const vd = nodeV(voltages, el.nodes[0]!) - nodeV(voltages, el.nodes[1]!);
    const { id, idBv } = evalDiodeDcParts(d, vd);
    out.push({
      kind: 'D',
      name: el.name,
      region: classifyDiode(d, vd, id, idBv),
      vd,
      id,
    });
  }

  for (let i = 0; i < circuit.compiledBjts.length; i++) {
    const el = circuit.bjts[i]!;
    if (isSyntheticElementName(el.name)) continue;
    const q = circuit.compiledBjts[i]!;
    const vc = nodeV(voltages, el.nodes[0]!);
    const vb = nodeV(voltages, el.nodes[1]!);
    const ve = nodeV(voltages, el.nodes[2]!);
    const vbe = q.pol * (vb - ve);
    const vbc = q.pol * (vb - vc);
    const vce = q.pol * (vc - ve);
    const gp = evalBjtGummelPoon(q, vbe, vbc);
    const ic = q.pol * (gp.iCe - gp.ibc);
    const ib = q.pol * (gp.ibe + gp.ibc);
    out.push({
      kind: 'Q',
      name: el.name,
      polarity: q.pol >= 0 ? 'NPN' : 'PNP',
      region: classifyBjt(vbe, vbc, gp.ifwd, gp.irev),
      vbe,
      vbc,
      vce,
      ic,
      ib,
    });
  }

  for (let i = 0; i < circuit.compiledMos.length; i++) {
    const el = circuit.mosfets[i]!;
    if (isSyntheticElementName(el.name)) continue;
    const m = circuit.compiledMos[i]!;
    const vd = nodeV(voltages, el.nodes[0]!);
    const vg = nodeV(voltages, el.nodes[1]!);
    const vs = nodeV(voltages, el.nodes[2]!);
    const vb = nodeV(voltages, el.nodes[3]!);
    const vgs = m.pol * (vg - vs);
    const vds = m.pol * (vd - vs);
    const vsb = m.pol * (vs - vb);
    const vbd = m.pol * (vb - vd);
    const rev = vds < 0;
    const vgsEff = rev ? vgs - vds : vgs;
    const vdsEff = rev ? -vds : vds;
    const vsbEff = rev ? m.pol * (vd - vb) : vsb;
    // Match evalMosLevel1's exact body-effect clamp (phi + vsb clamped at 0.01).
    const rawArg = m.phi + vsbEff;
    const sArg = Math.sqrt(rawArg <= 0.01 ? 0.01 : rawArg);
    const vth = m.vto0 + (m.gamma > 0 && vsbEff !== 0 ? m.gamma * (sArg - Math.sqrt(m.phi)) : 0);
    const vov = vgsEff - vth;
    const ev = evalMosLevel1(m, vgs, vds, vsb);
    let ibd = 0;
    if (!m.isVdmos && m.isat > 0) {
      ibd = evalSimpleDiodeCurrent(m.isat, m.vt, vbd);
    } else if (m.isVdmos) {
      const bd = vdmosBodyDiodes.get(el.name);
      if (bd) {
        const vbdDiode = nodeV(voltages, bd.anode) - nodeV(voltages, bd.cathode);
        ibd = evalDiodeDcParts(bd.dev, vbdDiode).id;
      }
    }
    const id = m.pol * (ev.idd - ibd);
    out.push({
      kind: 'M',
      name: el.name,
      polarity: m.pol >= 0 ? 'NMOS' : 'PMOS',
      region: classifyMos(vov, m.mtriode * vdsEff),
      vgs,
      vds,
      vth,
      vov,
      id,
    });
  }

  return out;
}
