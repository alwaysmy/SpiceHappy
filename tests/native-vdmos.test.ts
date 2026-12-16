import { describe, expect, it } from 'vitest';
import { parseNativeNetlist } from '../src/core/native/netlist.js';
import { NativeCircuit } from '../src/core/native/circuit.js';

describe('Native LTspice VDMOS support', () => {
  it('matches LTspice 24.1.3 DC Id with MTRIODE, RD, RS', () => {
    const net = `* VDMOS DC
Vds d 0 2.5
Vgs g 0 5
M1 d g 0 M1
.model M1 VDMOS(VTO=2 KP=10 LAMBDA=0.01 MTRIODE=0.5 RD=0.05 RS=0.05 IS=1e-14)
.op
.end`;
    const op = new NativeCircuit(parseNativeNetlist(net)).solveDc();
    // LTspice 24.1.3 reference: 12.749463 A
    expect(-op.branchCurrents['VDS']!).toBeCloseTo(12.749463, 4);
  });

  it('models body diode across external S-D with RB bypassing RD/RS', () => {
    const net = `* VDMOS body diode
Vs s 0 2
Vg g 0 0
M1 0 g s M1
.model M1 VDMOS(VTO=2 KP=10 RD=1 RS=1 RB=0.5 IS=1e-12 N=1)
.op
.end`;
    const op = new NativeCircuit(parseNativeNetlist(net)).solveDc();
    // LTspice 24.1.3 reference: 2.522781 A (effective series R = RB = 0.5, not RD+RS+RB = 2.5)
    expect(-op.branchCurrents['VS']!).toBeCloseTo(2.523, 2);
  });

  it('supports pchan VDMOS polarity and 3-terminal syntax', () => {
    const net = `* PCHAN VDMOS
Vs s 0 12
Vg g 0 6
Rd d 0 10
M1 d g s MP
.model MP VDMOS(pchan VTO=-2 KP=5 LAMBDA=0.01 RD=0.1 RS=0.1)
.op
.end`;
    const op = new NativeCircuit(parseNativeNetlist(net)).solveDc();
    expect(op.voltages['d']!).toBeGreaterThan(11.0);
    expect(op.voltages['d']!).toBeLessThan(12.0);
  });

  it('matches LTspice 24.1.3 AC Cgd(Vgd) curve across accumulation and depletion', () => {
    const expectedPf: Array<[number, number]> = [
      [-10, 67.4463],
      [-2, 131.1583],
      [-0.5, 243.7987],
      [0, 324.9570],
      [0.5, 405.8474],
      [2, 493.7033],
      [10, 500.0000],
    ];
    for (const [vgd, refPf] of expectedPf) {
      const vds = vgd < 0 ? -vgd : 0;
      const vgs = vgd + vds;
      const net = `* VDMOS AC
Vds d 0 ${vds}
Vgs g 0 ${vgs}
Vac g ga AC 1
M1 d ga 0 M1
.model M1 VDMOS(VTO=3 KP=10 CGDMAX=500p CGDMIN=50p A=1 CGS=200p CJO=0 IS=1e-14)
.ac list 1Meg
.end`;
      const ac = new NativeCircuit(parseNativeNetlist(net)).solveAc([1e6]);
      const cgdPf = (-ac.branchCurrents['VAC']!.im[0]! / (2 * Math.PI * 1e6) - 200e-12) * 1e12;
      expect(cgdPf).toBeCloseTo(refPf, 3);
    }
  });

  it('simulates switching transient with Miller plateau (dense/sparse parity)', () => {
    const net = `* VDMOS switching
Vdd vdd 0 24
Rload vdd d 10
Vdrv g_in 0 PULSE(0 10 10n 5n 5n 100n 250n)
Rg g_in g 50
M1 d g 0 M1
.model M1 VDMOS(VTO=3 KP=5 LAMBDA=0.01 MTRIODE=0.8 RD=0.1 RS=0.05 CGDMAX=500p CGDMIN=50p A=0.8 CGS=400p IS=1e-14 CJO=200p)
.tran 1n 200n
.end`;
    const parsed = parseNativeNetlist(net);
    const trDense = new NativeCircuit(parsed, { denseFastThreshold: 1000 }).solveTran(200e-9, 1e-9);
    const trSparse = new NativeCircuit(parsed, { denseFastThreshold: 1 }).solveTran(200e-9, 1e-9);
    expect(trDense.times.length).toBe(trSparse.times.length);
    let maxDiff = 0;
    for (let i = 0; i < trDense.times.length; i++) {
      maxDiff = Math.max(maxDiff, Math.abs(trDense.voltages['d']![i]! - trSparse.voltages['d']![i]!));
    }
    expect(maxDiff).toBeLessThan(1e-7);
    // Drain switches from 24V down below 1V during ON window and recovers after turn-off
    const vdAt110ns = trDense.voltages['d']![110]!;
    expect(vdAt110ns).toBeLessThan(0.6);
  });

  it('fails closed on unsupported VDMOS parameters', () => {
    const net = `* Unsupported VDMOS param
Vds d 0 5
Vgs g 0 5
M1 d g 0 M1
.model M1 VDMOS(VTO=2 KP=10 KSUBTHRES=0.1)
.op
.end`;
    expect(() => parseNativeNetlist(net)).toThrow(/ksubthres/i);
  });
});
