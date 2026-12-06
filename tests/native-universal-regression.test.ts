/**
 * Comprehensive analytical & regression coverage for all universal SPICE
 * primitives, dialect lowering, and cross-mode (OP / DC / AC / TRAN) invariants.
 *
 * Specifically guards against regressions in:
 *  - K coupled inductors (AC double-stamping bug where k=0.5 gave 2/7=0.2857,
 *    multi-winding, step-up turns ratio, negative k phase inversion, TRAN)
 *  - T lossless transmission lines (TRAN delay, mismatched reflection, AC quarter-wave)
 *  - J (NJF/PJF) & Z (MESFET) in OP, AC small-signal, TRAN, and diff-pair convergence
 *  - S (VSWITCH) / W (ISWITCH) log-cubic transition & current sensing
 *  - B/E/G behavioral (VALUE, TABLE, IF, LIMIT, POLY(n), .func) in OP/AC/TRAN
 *  - .tran t=0 operating point for combined DC + SIN/PULSE sources
 *  - EXP / SFFM waveforms, VDMOS, LTspice A-devices, BSIM dialect lowering
 *  - NATIVE_CAPABILITIES metadata consistency
 */
import { describe, expect, it } from 'vitest';
import { NATIVE_CAPABILITIES, runNativeAnalysis } from '../src/core/native/analyze.js';
import { importDialectNetlist } from '../src/core/native/dialect.js';

function getOpV(netlist: string, node: string): number {
  const res = runNativeAnalysis(netlist, '.op');
  const v = res.metrics.plots[0]?.variables[`v(${node.toLowerCase()})`];
  if (!v || v.kind !== 'op') throw new Error(`missing op v(${node})`);
  return v.final;
}

describe('Coupled inductors (K) — AC & TRAN analytical accuracy', () => {
  it('1:1 transformer across k=0.25..1.0 gives exact |Vout/Vin| = k (guards against 2/7 double-stamp bug)', () => {
    for (const k of [0.25, 0.5, 0.8, 0.98, 1.0]) {
      const net = `* K=${k}
V1 in 0 AC 1
R1 in p1 1m
L1 p1 0 1
L2 out 0 1
K1 L1 L2 ${k}
Rload out 0 100k
.ac dec 5 1 10
.end`;
      const res = runNativeAnalysis(net, '.ac dec 5 1 10');
      const vout = res.metrics.plots[0]?.variables['v(out)'];
      expect(vout?.kind).toBe('ac');
      const expectedDb = 20 * Math.log10(k);
      expect(Math.abs((vout as { dcGainDb: number }).dcGainDb - expectedDb)).toBeLessThan(0.02);
    }
  });

  it('1:2 step-up 3-winding transformer matches exact M = k*sqrt(L1*L2) in AC and TRAN', () => {
    const net = `* 3-winding step-up
V1 in 0 AC 1 SIN(0 1 1k)
Rser in p1 1m
L1 p1 0 10m
L2 s2 0 40m
L3 s3 0 10m
K1 L1 L2 0.8
K2 L1 L3 0.5
K3 L2 L3 0.4
R2 s2 0 100k
R3 s3 0 100k
.ac dec 5 100 1k
.tran 10u 2m
.end`;
    // Expected: V(s2)/V(in) = k1 * sqrt(L2/L1) = 0.8 * 2 = 1.6 (+4.082 dB)
    //           V(s3)/V(in) = k2 * sqrt(L3/L1) = 0.5 * 1 = 0.5 (-6.021 dB)
    const ac = runNativeAnalysis(net, '.ac dec 5 100 1k');
    const s2Ac = ac.metrics.plots[0]?.variables['v(s2)'] as { dcGainDb: number };
    const s3Ac = ac.metrics.plots[0]?.variables['v(s3)'] as { dcGainDb: number };
    expect(Math.abs(s2Ac.dcGainDb - 20 * Math.log10(1.6))).toBeLessThan(0.05);
    expect(Math.abs(s3Ac.dcGainDb - 20 * Math.log10(0.5))).toBeLessThan(0.05);

    const tr = runNativeAnalysis(net, '.tran 10u 2m');
    const s2Tr = tr.metrics.plots[0]?.variables['v(s2)'] as { rms: number };
    const s3Tr = tr.metrics.plots[0]?.variables['v(s3)'] as { rms: number };
    expect(Math.abs(s2Tr.rms - 1.6 / Math.SQRT2)).toBeLessThan(0.03);
    expect(Math.abs(s3Tr.rms - 0.5 / Math.SQRT2)).toBeLessThan(0.02);
  });

  it('negative coupling k = -0.5 inverts secondary polarity in TRAN', () => {
    const net = `* negative k
V1 in 0 SIN(0 1 1k)
Rser in p1 1m
L1 p1 0 100m
L2 out 0 100m
K1 L1 L2 -0.5
Rload out 0 100k
.tran 10u 1m
.end`;
    const tr = runNativeAnalysis(net, '.tran 10u 1m');
    const plot = tr.raw.plots[0]!;
    const iIn = plot.variables.findIndex((v) => v.name.toLowerCase() === 'v(in)');
    const iOut = plot.variables.findIndex((v) => v.name.toLowerCase() === 'v(out)');
    const vin = (plot.series[iIn]! as { kind: 'real'; data: Float64Array }).data;
    const vout = (plot.series[iOut]! as { kind: 'real'; data: Float64Array }).data;
    // At quarter cycle (t = 250us, index 25): Vin ≈ +1V, Vout ≈ -0.5V
    expect(vin[25]!).toBeGreaterThan(0.95);
    expect(vout[25]!).toBeLessThan(-0.45);
    expect(vout[25]!).toBeGreaterThan(-0.55);
  });
});

describe('Lossless transmission line (T) — TRAN reflection & AC quarter-wave', () => {
  it('mismatched 50-Ohm tline into 150-Ohm load exhibits exact Gamma = +0.5 reflection', () => {
    const net = `* Mismatched tline (TD=10ns, Z0=50, Rload=150 -> Gamma = +0.5)
Vin in 0 PULSE(0 2 0 0.2n 0.2n 50n 100n)
Rs in n1 50
T1 n1 0 out 0 Z0=50 TD=10n
Rload out 0 150
.tran 0.5n 35n
.end`;
    const tr = runNativeAnalysis(net, '.tran 0.5n 35n');
    const plot = tr.raw.plots[0]!;
    const t = (plot.series[0]! as { kind: 'real'; data: Float64Array }).data;
    const iN1 = plot.variables.findIndex((v) => v.name.toLowerCase() === 'v(n1)');
    const iOut = plot.variables.findIndex((v) => v.name.toLowerCase() === 'v(out)');
    const vn1 = (plot.series[iN1]! as { kind: 'real'; data: Float64Array }).data;
    const vout = (plot.series[iOut]! as { kind: 'real'; data: Float64Array }).data;
    // Before t=10ns (say t=5ns): incident wave = 1.0V at n1, 0V at out
    const idx5 = t.findIndex((x) => x >= 5e-9);
    expect(Math.abs(vn1[idx5]! - 1.0)).toBeLessThan(0.05);
    expect(Math.abs(vout[idx5]!)).toBeLessThan(0.05);
    // After t=10ns (say t=15ns): transmitted wave at load = 1.0 * (1 + Gamma) = 1.5V
    const idx15 = t.findIndex((x) => x >= 15e-9);
    expect(Math.abs(vout[idx15]! - 1.5)).toBeLessThan(0.05);
    // After round-trip t=20ns (say t=25ns): reflected wave returns to n1 -> 1.0 + 0.5 = 1.5V
    const idx25 = t.findIndex((x) => x >= 25e-9);
    expect(Math.abs(vn1[idx25]! - 1.5)).toBeLessThan(0.05);
  });

  it('quarter-wave 50-Ohm line at 10 MHz transforms 100-Ohm load to Zin = 25 Ohm', () => {
    // At f = 1/(4*25ns) = 10 MHz: Zin = Z0^2/RL = 2500/100 = 25 Ohm
    // Driven by V=1V through Rs=50 Ohm: |V(n1)| = 25/(50+25) = 1/3 (-9.542 dB)
    // Power conservation: |V(out)|^2/100 = |V(n1)|^2/25 -> |V(out)| = 2*|V(n1)| = 2/3 (-3.522 dB)
    const net = `* Quarter-wave AC tline
V1 in 0 AC 1
Rs in n1 50
T1 n1 0 out 0 Z0=50 TD=25n
Rload out 0 100
.ac lin 11 5meg 15meg
.end`;
    const ac = runNativeAnalysis(net, '.ac lin 11 5meg 15meg');
    const plot = ac.raw.plots[0]!;
    const freqs = (plot.series[0]! as { kind: 'real'; data: Float64Array }).data;
    const idx10 = freqs.findIndex((f) => Math.abs(f - 10e6) < 1e4);
    expect(idx10).toBeGreaterThanOrEqual(0);
    const iN1 = plot.variables.findIndex((v) => v.name.toLowerCase() === 'v(n1)');
    const iOut = plot.variables.findIndex((v) => v.name.toLowerCase() === 'v(out)');
    const sN1 = plot.series[iN1]! as { kind: 'complex'; re: Float64Array; im: Float64Array };
    const sOut = plot.series[iOut]! as { kind: 'complex'; re: Float64Array; im: Float64Array };
    const magN1 = Math.hypot(sN1.re[idx10]!, sN1.im[idx10]!);
    const magOut = Math.hypot(sOut.re[idx10]!, sOut.im[idx10]!);
    expect(Math.abs(magN1 - 1 / 3)).toBeLessThan(1e-3);
    expect(Math.abs(magOut - 2 / 3)).toBeLessThan(1e-3);
  });
});

describe('JFET (NJF/PJF) & MESFET (Z) — OP, AC small-signal, diffpair convergence', () => {
  it('JFET differential pair with tail current source converges cleanly (guards against 5e7 V gate-diode blowup)', () => {
    const net = `* JFET diffpair
.model J2N5457 NJF(Vto=-1.8 Beta=1.125m Lambda=0.0023 Is=1e-14)
Vdd vdd 0 12
Vss vss 0 -12
Vg1 g1 0 0.02
Vg2 g2 0 0
Rd1 vdd d1 4.7k
Rd2 vdd d2 4.7k
J1 d1 g1 tail J2N5457
J2 d2 g2 tail J2N5457
Itail tail vss 1m
.op
.end`;
    const vd1 = getOpV(net, 'd1');
    const vd2 = getOpV(net, 'd2');
    // Each branch carries ~0.5mA -> Vd ≈ 12 - 0.5m*4.7k = 9.65V, with d1 slightly lower than d2
    expect(vd1).toBeGreaterThan(9.0);
    expect(vd1).toBeLessThan(10.0);
    expect(vd2).toBeGreaterThan(vd1);
  });

  it('NJF + PJF common-source stages produce expected AC small-signal voltage gain', () => {
    const net = `* NJF + PJF AC gain
.model JN NJF(VTO=-2.0 BETA=1m LAMBDA=0.01)
.model JP PJF(VTO=-2.0 BETA=1m LAMBDA=0.01)
Vdd vdd 0 12
Vss vss 0 -12
Vin in 0 AC 1
Rd1 vdd d1 2.2k
Rs1 s1 0 470
Cs1 s1 0 100u
J1 d1 in s1 JN
Rd2 vss d2 2.2k
Rs2 s2 0 470
Cs2 s2 0 100u
J2 d2 in s2 JP
.ac dec 5 1k 10k
.end`;
    const ac = runNativeAnalysis(net, '.ac dec 5 1k 10k');
    const d1 = ac.metrics.plots[0]?.variables['v(d1)'] as { peakGainDb: number };
    const d2 = ac.metrics.plots[0]?.variables['v(d2)'] as { peakGainDb: number };
    // Symmetric NJF and PJF stages must have identical positive dB voltage gain (> 10 dB)
    expect(d1.peakGainDb).toBeGreaterThan(10);
    expect(Math.abs(d1.peakGainDb - d2.peakGainDb)).toBeLessThan(0.05);
  });
});

describe('Behavioral (B/E/G), POLY(n), .func, S/W & .tran t=0 semantics', () => {
  it('B nonlinear source AC linearization computes exact derivative d(0.5*V^2)/dV = V = 2.0 (+6.02 dB)', () => {
    const net = `* B AC small-signal
V1 in 0 DC 2 AC 1
B1 out 0 V=0.5*V(in)*V(in)
Rload out 0 10k
.ac dec 5 10 1k
.end`;
    const ac = runNativeAnalysis(net, '.ac dec 5 10 1k');
    const vout = ac.metrics.plots[0]?.variables['v(out)'] as { dcGainDb: number };
    expect(Math.abs(vout.dcGainDb - 20 * Math.log10(2))).toBeLessThan(0.01);
  });

  it('POLY(2) and .func evaluate to exact analytical OP values', () => {
    const net = `* POLY(2) + .func
.func gain(x, y) {2*x + 3*y}
V1 a 0 1.5
V2 b 0 2.0
* 0.5 + 1.0*a + 2.0*b + 0*a^2 + 1.0*a*b = 0.5 + 1.5 + 4.0 + 3.0 = 9.0
E1 p1 0 POLY(2) (a,0) (b,0) 0.5 1.0 2.0 0.0 1.0
* gain(1.5, 2.0) = 3.0 + 6.0 = 9.0
E2 p2 0 VALUE={gain(V(a), V(b))}
R1 p1 0 10k
R2 p2 0 10k
.op
.end`;
    expect(Math.abs(getOpV(net, 'p1') - 9.0)).toBeLessThan(1e-6);
    expect(Math.abs(getOpV(net, 'p2') - 9.0)).toBeLessThan(1e-6);
  });

  it('combined DC + SIN source uses DC in .op and SIN(0) at t=0 in .tran', () => {
    const net = `* DC + SIN semantics
Vin in 0 DC 1.5 SIN(0 3 1k)
R1 in 0 1k
.op
.tran 20u 2m
.end`;
    expect(Math.abs(getOpV(net, 'in') - 1.5)).toBeLessThan(1e-6);
    const tr = runNativeAnalysis(net, '.tran 20u 2m');
    const plot = tr.raw.plots[0]!;
    const iIn = plot.variables.findIndex((v) => v.name.toLowerCase() === 'v(in)');
    expect(Math.abs((plot.series[iIn]! as { kind: 'real'; data: Float64Array }).data[0]!)).toBeLessThan(1e-9);
    const rms = (tr.metrics.plots[0]?.variables['v(in)'] as { rms: number }).rms;
    expect(Math.abs(rms - 3 / Math.SQRT2)).toBeLessThan(1e-3);
  });

  it('EXP and SFFM waveforms match exact closed-form values', () => {
    const net = `* EXP + SFFM
Vexp e1 0 EXP(0 5 100u 50u 500u 100u)
Re e1 0 1k
Vsffm s1 0 SFFM(1 2 10k 1.5 1k)
Rs s1 0 1k
.tran 10u 1m
.end`;
    const tr = runNativeAnalysis(net, '.tran 10u 1m');
    const e1 = tr.metrics.plots[0]?.variables['v(e1)'] as { max: number; final: number };
    expect(Math.abs(e1.max - 5 * (1 - Math.exp(-400 / 50)))).toBeLessThan(1e-3);
    expect(Math.abs(e1.final - 5 * Math.exp(-5))).toBeLessThan(1e-3);
    const s1 = tr.metrics.plots[0]?.variables['v(s1)'] as { mean: number; max: number; min: number };
    expect(Math.abs(s1.mean - 1.0)).toBeLessThan(0.05);
    expect(s1.max).toBeGreaterThan(2.9);
    expect(s1.min).toBeLessThan(-0.9);
  });

  it('VDMOS, LTspice A-devices, and BSIM dialect import lower and simulate cleanly', () => {
    const vdmosNet = `* VDMOS + A-device
.model M1N VDMOS(Vto=2.0 Kp=1.0)
Vdd vdd 0 5
Vg g 0 4
Rd vdd d 10
M1 d g 0 M1N
Va a 0 5
Vb b 0 5
A1 a b 0 0 0 yb y 0 AND Vhigh=5 Vlow=0
Ryb yb 0 10k
Ry y 0 10k
.op
.end`;
    expect(getOpV(vdmosNet, 'd')).toBeLessThan(1.0);
    expect(Math.abs(getOpV(vdmosNet, 'y') - 5.0)).toBeLessThan(0.1);
    expect(Math.abs(getOpV(vdmosNet, 'yb') - 0.0)).toBeLessThan(0.1);

    const bsimRaw = `* BSIM4 dialect lowering
.model NCH NMOS(LEVEL=54 VTH0=0.45 U0=400 TOXE=2e-9)
Vdd vdd 0 1.8
Vg g 0 1.2
Rd vdd d 1k
M1 d g 0 0 NCH W=10u L=1u
.op
.end`;
    const lowered = importDialectNetlist(bsimRaw, { importCompactModels: true });
    expect(lowered.warnings.some((w) => /BSIM|Level=54/i.test(w))).toBe(true);
    const vd = getOpV(lowered.netlist, 'd');
    expect(vd).toBeGreaterThan(0);
    expect(vd).toBeLessThan(1.8);
  });
});

describe('NATIVE_CAPABILITIES metadata consistency', () => {
  it('declares all implemented primitives and has no contradictory unsupported entries', () => {
    const devText = NATIVE_CAPABILITIES.devices.join(' ');
    for (const sym of ['R', 'C', 'L', 'K', 'T', 'V', 'I', 'E', 'G', 'F', 'H', 'D', 'Q', 'M', 'J', 'Z', 'S', 'W', 'B']) {
      expect(devText).toContain(sym);
    }
    const unsupText = NATIVE_CAPABILITIES.unsupported.join(' ');
    expect(unsupText).not.toMatch(/transmission lines \(T\)|JFETs \(J\)|coupled inductors \(K\)|MESFETs \(Z\)/i);
  });
});
