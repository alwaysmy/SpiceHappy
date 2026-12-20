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

function evalDiodeDcCurrent(dev: CompiledDiode, v: number): number {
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
  return id;
}

function classifyDiode(dev: CompiledDiode, vd: number, id: number): DiodeRegion {
  if (dev.bv > 0 && vd <= -(dev.bv - 0.1) && id <= -1e-6) return 'BREAKDOWN';
  if (vd > 0.05 && id > 1e-9) return 'FORWARD';
  if (vd < -0.05) return 'REVERSE';
  return 'ZERO';
}

function classifyBjt(vbe: number, vbc: number, ifwd: number, irev: number): BjtRegion {
  const beOn = vbe > 0.4 && ifwd > 1e-11;
  const bcOn = vbc > 0.4 && irev > 1e-11;
  if (beOn && bcOn) return 'SAT';
  if (beOn && !bcOn) return 'ACTIVE';
  if (!beOn && bcOn) return 'REVERSE_ACTIVE';
  return 'CUTOFF';
}

function classifyMos(vov: number, vdsEff: number): MosRegion {
  if (vov <= 0) return 'CUTOFF';
  if (vdsEff < vov) return 'LINEAR';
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

  for (let i = 0; i < circuit.compiledDiodes.length; i++) {
    const el = circuit.diodes[i]!;
    if (isSyntheticElementName(el.name)) continue;
    const d = circuit.compiledDiodes[i]!;
    const vd = nodeV(voltages, el.nodes[0]!) - nodeV(voltages, el.nodes[1]!);
    const id = evalDiodeDcCurrent(d, vd);
    out.push({
      kind: 'D',
      name: el.name,
      region: classifyDiode(d, vd, id),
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
    const rev = vds < 0;
    const vgsEff = rev ? vgs - vds : vgs;
    const vdsEff = rev ? -vds : vds;
    const vsbEff = rev ? m.pol * (vd - vb) : vsb;
    const vth =
      m.vto0 +
      (m.gamma > 0
        ? m.gamma * (Math.sqrt(Math.max(0, m.phi + Math.max(0, vsbEff))) - Math.sqrt(m.phi))
        : 0);
    const vov = vgsEff - vth;
    const ev = evalMosLevel1(m, vgs, vds, vsb);
    const id = m.pol * ev.idd;
    out.push({
      kind: 'M',
      name: el.name,
      polarity: m.pol >= 0 ? 'NMOS' : 'PMOS',
      region: classifyMos(vov, vdsEff),
      vgs,
      vds,
      vth,
      vov,
      id,
    });
  }

  return out;
}
