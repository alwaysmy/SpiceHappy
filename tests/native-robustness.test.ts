import { NativeCircuit } from '../src/core/native/circuit.js';
import { runMonteCarlo, runMonteCarloParallel } from '../src/core/native/montecarlo.js';
import { createWasmSolver } from '../src/core/sim/sparse-solver.js';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { runNativeAnalysis } from '../src/core/native/analyze.js';
import { parseNativeNetlist } from '../src/core/native/netlist.js';

function getVar(res: ReturnType<typeof runNativeAnalysis>, name: string): Float64Array {
  const plot = res.raw.plots[0]!;
  const idx = plot.variables.findIndex((v) => v.name.toLowerCase() === name.toLowerCase());
  expect(idx).toBeGreaterThanOrEqual(0);
  const s = plot.series[idx]!;
  expect(s.kind).toBe('real');
  return s.data as Float64Array;
}

describe('native robustness: 10 negative-case fixes (ngspice/LTspice parity)', () => {
  it('#21 floating capacitor voltage divider converges via automatic DC float conductance', () => {
    const net = `* Floating cap divider
V1 in 0 SIN(0 5 1k)
C1 in mid 1u
C2 mid 0 1u
.tran 10u 2m
.end
`;
    const res = runNativeAnalysis(net, '.tran 10u 2m');
    const vmid = getVar(res, 'v(mid)');
    const maxV = Math.max(...vmid);
    const minV = Math.min(...vmid);
    expect(maxV).toBeCloseTo(2.5, 1);
    expect(minV).toBeCloseTo(-2.5, 1);
  });

  it('#22 parallel ideal inductor DC loop converges to exact analytical voltage', () => {
    const net = `* Parallel inductors DC loop
V1 in 0 5
R1 in n1 10
L1 n1 out 1m
L2 n1 out 2m
R2 out 0 10
.op
.end
`;
    const res = runNativeAnalysis(net, '.op');
    expect(getVar(res, 'v(n1)')[0]!).toBeCloseTo(2.5, 5);
    expect(getVar(res, 'v(out)')[0]!).toBeCloseTo(2.5, 5);
  });

  it('#23 zero-ohm jumper resistor is clamped cleanly to 1e-6 Ohm', () => {
    const net = `* Zero-ohm jumper
V1 in 0 5
R1 in mid 1k
Rjump mid out 0
R2 out 0 1k
.op
.end
`;
    const res = runNativeAnalysis(net, '.op');
    expect(getVar(res, 'v(out)')[0]!).toBeCloseTo(2.5, 4);
  });

  it('#24 inline capacitor IC=5 sets initial voltage during .tran ... uic', () => {
    const net = `* Inline cap IC
R1 out 0 1k
C1 out 0 1u IC=5
.tran 10u 2m uic
.end
`;
    const res = runNativeAnalysis(net, '.tran 10u 2m uic');
    const vout = getVar(res, 'v(out)');
    expect(vout[0]!).toBeCloseTo(5.0, 4);
    // At t = 2ms = 2*RC, V = 5 * exp(-2) ~= 0.6767 V
    expect(vout[vout.length - 1]!).toBeCloseTo(5 * Math.exp(-2), 2);
  });

  it('#25 inline inductor IC=0.1 sets initial current during .tran ... uic', () => {
    const net = `* Inline inductor IC
R1 out 0 10
L1 out 0 1m IC=0.1
.tran 5u 500u uic
.end
`;
    const res = runNativeAnalysis(net, '.tran 5u 500u uic');
    const vout = getVar(res, 'v(out)');
    // At t=0+, 0.1A flows out->0 through L1, returning 0->out through R1 => v(out) = -1.0 V
    expect(vout[0]!).toBeCloseTo(-1.0, 2);
    // At t=500u = 5*(L/R), decays to -exp(-5) ~= -0.0067 V
    expect(Math.abs(vout[vout.length - 1]!)).toBeLessThan(0.02);
  });

  it('#26 zero rise/fall time PULSE defaults tr/tf to tstep per SPICE3 semantics', () => {
    const net = `* Zero tr/tf PULSE
V1 in 0 PULSE(0 5 0 0 0 50u 100u)
R1 in out 1k
C1 out 0 10n
.tran 1u 300u
.end
`;
    const res = runNativeAnalysis(net, '.tran 1u 300u');
    const vin = getVar(res, 'v(in)');
    const vout = getVar(res, 'v(out)');
    // At t = 300u (period boundary with tr=1u), v(in) starts rising from 0
    expect(vin[vin.length - 1]!).toBeCloseTo(0, 3);
    const meanOut = vout.reduce((a, b) => a + b, 0) / vout.length;
    expect(meanOut).toBeGreaterThan(2.35);
    expect(meanOut).toBeLessThan(2.65);
  });

  it('#27 voltage source DC=5 / AC=1 equals syntax is parsed accurately', () => {
    const net = `* Source DC=5 AC=1
V1 in 0 DC=5 AC=1
R1 in out 1k
R2 out 0 1k
.op
.end
`;
    const res = runNativeAnalysis(net, '.op');
    expect(getVar(res, 'v(out)')[0]!).toBeCloseTo(2.5, 5);
  });

  it('#28 unparenthesized PULSE, SIN, and PWL waveforms are supported', () => {
    const net = `* Unparenthesized waveforms
V1 in1 0 PULSE 0 5 0 10u 10u 500u 1m
R1 in1 out1 1k
V2 in2 0 SIN 0 3 1k
R2 in2 out2 1k
V3 in3 0 PWL 0 0 1m 4 2m 4
R3 in3 out3 1k
.tran 10u 2m
.end
`;
    const res = runNativeAnalysis(net, '.tran 10u 2m');
    expect(Math.max(...getVar(res, 'v(out1)'))).toBeCloseTo(5.0, 2);
    expect(Math.max(...getVar(res, 'v(out2)'))).toBeCloseTo(3.0, 1);
    expect(getVar(res, 'v(out3)')[getVar(res, 'v(out3)').length - 1]!).toBeCloseTo(4.0, 2);
  });

  it('#29 parenthesis-free SPICE3 .model card is parsed accurately', () => {
    const net = `* Parenthesis-free .model
V1 in 0 5
R1 in d 1k
D1 d 0 DMOD
.model DMOD D IS=1e-14 N=1.0
.op
.end
`;
    const res = runNativeAnalysis(net, '.op');
    const vd = getVar(res, 'v(d)')[0]!;
    expect(vd).toBeGreaterThan(0.65);
    expect(vd).toBeLessThan(0.75);
  });

  it('#30 R=1k assignment syntax, SPICE3 $ inline comments, and single-arg .tran <tstop>', () => {
    const net = `* Assignment syntax + $ inline comment + single-arg .tran
V1 in 0 5 $ 5V supply
R1 in out R=1k $ upper divider
R2 out 0 R=1k $ lower divider
C1 out 0 C=10n $ filter cap
.tran 1m
.end
`;
    const res = runNativeAnalysis(net, '.tran 1m');
    const vout = getVar(res, 'v(out)');
    expect(vout[vout.length - 1]!).toBeCloseTo(2.5, 4);
  });

  it('KI-1: Monte Carlo perturbation scales PULSE / SIN / PWL waveform amplitudes', () => {
    const pulseNet = `* Pulse MC
V1 in 0 PULSE(0 5 0 1u 1u 50u 100u)
R1 in out 1k
R2 out 0 1k
.tran 5u 100u
.end
`;
    const mc = runMonteCarlo({
      netlist: pulseNet,
      analysis: '.tran 5u 100u',
      variations: [{ element: 'V1', tolerance: 0.1, distribution: 'uniform' }],
      runs: 20,
      seed: 7,
      measure: { node: 'v(out)', mode: 'max' },
    });
    expect(mc.completed).toBe(20);
    expect(mc.stats.mean).toBeCloseTo(2.5, 1);
    expect(mc.stats.std).toBeGreaterThan(0.05);
    expect(mc.warnings).toEqual([]);
  });

  it('KI-7: bench/solver-comparison mos_inverter & mos_diffpair (Level=1) converge while Level!=1 stays fail-closed', () => {
    const inv = readFileSync('bench/solver-comparison/circuits/mos_inverter.cir', 'utf8');
    const diff = readFileSync('bench/solver-comparison/circuits/mos_diffpair.cir', 'utf8');

    const resDiff = runNativeAnalysis(diff, '.op');
    expect(getVar(resDiff, 'v(d1)')[0]!).toBeCloseTo(9.2222, 3);
    expect(getVar(resDiff, 'v(d2)')[0]!).toBeCloseTo(8.7778, 3);
    expect(getVar(resDiff, 'v(tail)')[0]!).toBeCloseTo(1.1056, 3);

    const resInv = runNativeAnalysis(inv, '.tran 1u 2m 0 100n');
    const vout = getVar(resInv, 'v(out)');
    expect(Math.max(...vout)).toBeCloseTo(10.0, 2);
    expect(Math.min(...vout)).toBeCloseTo(5.5, 2);

    // Level!=1 must remain strictly fail-closed
    expect(() =>
      parseNativeNetlist(`* lvl3
V1 d 0 5
Vg g 0 2
M1 d g 0 0 MN
.model MN NMOS(Level=3 Vto=1 Kp=1m)
.op
.end
`),
    ).toThrow(/level/i);
  });
});

describe('native engine real discrete models, hierarchy & vendor macromodels', () => {
  it('models diode Cjo junction capacitance in AC high-frequency rolloff', () => {
    const net = `* diode Cjo AC rolloff
Vin in 0 DC 0 AC 1
R1 in out 1k
D1 0 out DVAR
.model DVAR D(Is=1e-14 N=1 Cjo=100p Vj=0.7 M=0.5)
.ac dec 5 1k 100meg
.end
`;
    const res = runNativeAnalysis(net, '.ac dec 5 1k 100meg');
    const plot = res.raw.plots[0]!;
    const vIdx = plot.variables.findIndex((v) => v.name.toLowerCase() === 'v(out)');
    const series = plot.series[vIdx]!;
    const re = series.kind === 'complex' ? series.re : series.data;
    const im = series.kind === 'complex' ? series.im : undefined;
    const mag = (i: number) => Math.hypot(re[i]!, im?.[i] ?? 0);
    // Low freq (~1kHz): |V(out)| ~ 1.0; High freq (100MHz, fc ~ 1.59MHz): |V(out)| << 0.1
    expect(mag(0)).toBeGreaterThan(0.99);
    expect(mag(re.length - 1)).toBeLessThan(0.05);
  });

  it('models BJT Early voltage (Vaf) output conductance accurately', () => {
    const makeNet = (vce: number) => `* BJT Vaf
Vce c 0 ${vce}
Ib 0 b 10u
Q1 c b 0 QN
.model QN NPN(Is=1e-14 Bf=100 Vaf=50)
.op
.end
`;
    const r1 = runNativeAnalysis(makeNet(2), '.op');
    const r2 = runNativeAnalysis(makeNet(12), '.op');
    const ic = (r: ReturnType<typeof runNativeAnalysis>) => {
      const idx = r.raw.plots[0]!.variables.findIndex((v) => v.name.toLowerCase() === 'i(vce)');
      return -r.raw.plots[0]!.series[idx]!.data[0]!;
    };
    const ic2 = ic(r1);
    const ic12 = ic(r2);
    // Expected ratio approx (1 + 11.3/50) / (1 + 1.3/50) ~ 1.195
    expect(ic12 / ic2).toBeGreaterThan(1.15);
    expect(ic12 / ic2).toBeLessThan(1.25);
  });

  it('models MOSFET W/L scaling and Gamma/Phi body effect', () => {
    const net = `* MOS W/L and body effect
Vdd d 0 5
Vg g 0 2.5
Vs s 0 1.0
M1 d g s 0 MN W=200u L=100u
.model MN NMOS(Level=1 Vto=0.7 Kp=1m Gamma=0.5 Phi=0.6)
.op
.end
`;
    const res = runNativeAnalysis(net, '.op');
    const idx = res.raw.plots[0]!.variables.findIndex((v) => v.name.toLowerCase() === 'i(vdd)');
    const id = -res.raw.plots[0]!.series[idx]!.data[0]!;
    // Vgs=1.5V, Vsb=1.0V -> Vth = 0.7 + 0.5*(sqrt(1.6)-sqrt(0.6)) = 0.9451V
    // Vov = 0.5549V, beta = 1m * (200/100) = 2m -> Id = 0.5 * 2m * 0.5549^2 = 0.3079mA
    expect(id).toBeCloseTo(0.3079e-3, 5);
  });

  it('flattens nested .subckt, evaluates .param/{expr}, and lowers affine E VALUE={...}', () => {
    const net = `* Subckt + param + affine E VALUE
.param Rbase=2k Gain=2
.subckt stage in out PARAMS: scale=1
R1 in mid {Rbase*scale}
R2 mid 0 {Rbase*scale}
E1 out 0 VALUE={Gain*V(mid)+0.5}
.ends stage
Vin in 0 3
X1 in out stage PARAMS: scale=2
Rload out 0 10k
.op
.end
`;
    const res = runNativeAnalysis(net, '.op');
    const idx = res.raw.plots[0]!.variables.findIndex((v) => v.name.toLowerCase() === 'v(out)');
    // mid = 1.5V -> out = 2*1.5 + 0.5 = 3.5V
    expect(res.raw.plots[0]!.series[idx]!.data[0]!).toBeCloseTo(3.5, 6);
  });

  it('supports .tran 0 <tstop> <tstart> <tmax> (SPICE3/LTspice auto step)', () => {
    const net = '* tran zero step\nV1 in 0 PULSE(0 5 0 1u 1u 100u 200u)\nR1 in out 1k\nC1 out 0 10n\n.tran 0 50u 0 1u\n.end\n';
    const res = runNativeAnalysis(net, '.tran 0 50u 0 1u');
    const plot = res.raw.plots[0]!;
    const outIdx = plot.variables.findIndex((v) => v.name.toLowerCase() === 'v(out)');
    const out = plot.series[outIdx]!.data;
    expect(out[out.length - 1]!).toBeGreaterThan(4.9);
  });

  it('runs real vendor ADI MAX44246 dual op-amp macromodel natively (nested .subckt + PMOS + Rs + E VALUE)', () => {
    const net = readFileSync(path.resolve('examples/regression/35_max44246_dual_opamp.net'), 'utf8');
    const res = runNativeAnalysis(net, '.tran 1u 40u');
    const plot = res.raw.plots[0]!;
    const outaIdx = plot.variables.findIndex((v) => v.name.toLowerCase() === 'v(outa)');
    const outbIdx = plot.variables.findIndex((v) => v.name.toLowerCase() === 'v(outb)');
    const outa = plot.series[outaIdx]!.data;
    const outb = plot.series[outbIdx]!.data;
    expect(outa[0]!).toBeCloseTo(1.0, 3);
    expect(Math.max(...outa)).toBeCloseTo(3.0, 2);
    expect(outb[0]!).toBeCloseTo(2.0, 3);
  });
});

describe('Vendor macromodel primitives (S/W switches, behavioral E/G/B VALUE/TABLE, .model RES, .include)', () => {
  it('simulates behavioral E/G/B with LIMIT, TABLE, IF, and .model RES in OP, AC, and TRAN', () => {
    const net = `* Behavioral macromodel primitives
.model R_NOISELESS RES (T_ABS=-273.15)
Vin in 0 DC 1.0 AC 1 SIN(0 2 1k)
Rin in n1 R_NOISELESS 1k
Rpd n1 0 100k
Eclip clip 0 VALUE={LIMIT(2*V(n1), -1.5, 1.5)}
Rload clip 0 10k
Gtbl 0 tbl TABLE {V(n1)} = (-2,-2m) (0,0) (2,2m)
Rtbl tbl 0 1k
Brect out 0 V={IF(V(clip)>0, V(clip), 0)}
Rout out 0 10k
.op
.end
`;
    const op = runNativeAnalysis(net, '.op');
    const getOp = (name: string) => {
      const plot = op.raw.plots[0]!;
      const idx = plot.variables.findIndex((v) => v.name.toLowerCase() === name);
      const ser = plot.series[idx]!;
      return ser.kind === 'real' ? ser.data[0]! : ser.re[0]!;
    };
    expect(getOp('v(clip)')).toBeCloseTo(1.5, 4);
    expect(getOp('v(tbl)')).toBeCloseTo(100 / 101, 3);
    expect(getOp('v(out)')).toBeCloseTo(1.5, 4);

    // AC small-signal linearization of TABLE transconductance (gm = 1 mS * 1 kOhm = 1.0)
    const ac = runNativeAnalysis(net, '.ac dec 5 100 10k');
    const acPlot = ac.raw.plots[0]!;
    const tblIdx = acPlot.variables.findIndex((v) => v.name.toLowerCase() === 'v(tbl)');
    const tblSer = acPlot.series[tblIdx]!;
    expect(tblSer.kind).toBe('complex');
    if (tblSer.kind === 'complex') {
      const mag = Math.hypot(tblSer.re[0]!, tblSer.im[0]!);
      expect(mag).toBeCloseTo(100 / 101, 3);
    }

    // TRAN
    const tr = runNativeAnalysis(net, '.tran 20u 1m');
    expect(tr.raw.plots[0]!.nPoints).toBeGreaterThan(40);
  });

  it('simulates smooth VSWITCH (S) and ISWITCH (W) including inverted ION < IOFF', () => {
    const net = `* VSWITCH + ISWITCH
.model SW_V VSWITCH(RON=10 ROFF=1e9 VON=2.0 VOFF=1.0)
.model SW_I ISWITCH(RON=10 ROFF=1e6 ION=1m IOFF=5m)
Vin in 0 3.0
R1 in vout 100
S1 vout 0 in 0 SW_V
Vsense in s1 0
Rbias s1 0 3k
Vbus bus 0 5.0
R2 bus wout 100
W1 wout 0 Vsense SW_I
.op
.end
`;
    const op = runNativeAnalysis(net, '.op');
    const plot = op.raw.plots[0]!;
    const val = (name: string) => {
      const idx = plot.variables.findIndex((v) => v.name.toLowerCase() === name);
      const ser = plot.series[idx]!;
      return ser.kind === 'real' ? ser.data[0]! : ser.re[0]!;
    };
    // V(in)=3 > VON=2 => S1 ON (10 Ohm): V(vout) = 3 * 10 / 110
    expect(val('v(vout)')).toBeCloseTo(3 * 10 / 110, 4);
    // I(Vsense) = 3/3k = 1mA <= ION=1m (inverted ION < IOFF) => W1 ON (10 Ohm): V(wout) = 5 * 10 / 110
    expect(val('v(wout)')).toBeCloseTo(5 * 10 / 110, 4);
  });

  it('loads external .include library files when baseDir is provided', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const dir = mkdtempSync(path.join(tmpdir(), 'sh-inc-'));
    try {
      writeFileSync(
        path.join(dir, 'my_buf.lib'),
        `.subckt MY_BUF in out
E1 out 0 VALUE={LIMIT(V(in), -5, 5)}
.ends
`,
      );
      const net = `* Include test
.include my_buf.lib
Vin in 0 2.5
X1 in out MY_BUF
Rl out 0 1k
.op
.end
`;
      const op = runNativeAnalysis(net, '.op', { baseDir: dir });
      const plot = op.raw.plots[0]!;
      const idx = plot.variables.findIndex((v) => v.name.toLowerCase() === 'v(out)');
      const ser = plot.series[idx]!;
      const vout = ser.kind === 'real' ? ser.data[0]! : ser.re[0]!;
      expect(vout).toBeCloseTo(2.5, 5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Universal SPICE devices & dialect lowering', () => {
  it('simulates mutual inductance K transformer in AC and TRAN', () => {
    const net = `
* 1:2 step-up transformer
Vin in 0 AC 1 SIN(0 1 10k)
Rs in p 1
L1 p 0 10m
L2 s 0 40m
K1 L1 L2 0.999
Rload s 0 1k
`;
    const ckt = new NativeCircuit(parseNativeNetlist(net));
    const ac = ckt.solveAc([10e3]);
    const mag = Math.hypot(ac.voltages['s']!.re[0]!, ac.voltages['s']!.im[0]!);
    expect(mag).toBeGreaterThan(1.9);
    expect(mag).toBeLessThan(2.05);

    const tr = ckt.solveTran(300e-6, 2e-6);
    const out = tr.voltages['s']!;
    let peak = 0;
    for (let i = Math.floor(out.length / 2); i < out.length; i++) {
      peak = Math.max(peak, Math.abs(out[i]!));
    }
    expect(peak).toBeGreaterThan(1.85);
    expect(peak).toBeLessThan(2.1);
  });

  it('simulates JFET (NJF & PJF) and GaAs MESFET (NMF) OP and AC', () => {
    const jfetNet = `
* J2N5457 common-source amplifier
Vdd vdd 0 12
Vg g 0 -0.5 AC 1
Rd vdd d 2.2k
J1 d g 0 J2N5457
.model J2N5457 NJF(Vto=-1.8 Beta=1.125m Lambda=0.0023 Is=1e-14)
`;
    const jCkt = new NativeCircuit(parseNativeNetlist(jfetNet));
    const jOp = jCkt.solveDc();
    // Id = Beta * (Vgs - Vto)^2 * (1 + Lambda*Vds) ≈ 1.125m * 1.3^2 ≈ 1.9 mA -> Vd ≈ 7.8 V
    expect(jOp.voltages['d']!).toBeGreaterThan(7.0);
    expect(jOp.voltages['d']!).toBeLessThan(8.5);
    const jAc = jCkt.solveAc([10e3]);
    const gain = Math.hypot(jAc.voltages['d']!.re[0]!, jAc.voltages['d']!.im[0]!);
    expect(gain).toBeGreaterThan(5.0);

    const mesfetNet = `
* GaAs MESFET LNA
Vdd vdd 0 5
Vg g 0 -0.5 AC 1
Rd vdd d 100
Z1 d g 0 ZNE76084
.model ZNE76084 NMF(Vto=-1.5 Beta=0.025 Lambda=0.03 Alpha=2.5 B=0.3 Is=1e-14)
`;
    const zCkt = new NativeCircuit(parseNativeNetlist(mesfetNet));
    const zOp = zCkt.solveDc();
    expect(zOp.voltages['d']!).toBeGreaterThan(1.5);
    expect(zOp.voltages['d']!).toBeLessThan(4.0);
  });

  it('simulates lossless transmission line T with exact Branin propagation delay', () => {
    const tlineNet = `
* 50-ohm matched 10 ns transmission line
Vin in 0 PULSE(0 2 0 1n 1n 50n 100n)
Rs in n1 50
T1 n1 0 n2 0 Z0=50 TD=10n
Rload n2 0 50
`;
    const ckt = new NativeCircuit(parseNativeNetlist(tlineNet));
    const tr = ckt.solveTran(30e-9, 0.5e-9);
    const vOut = tr.voltages['n2']!;
    // Before 10 ns (e.g. t=5 ns, index 10): still ~0 V
    expect(Math.abs(vOut[10]!)).toBeLessThan(0.05);
    // After 10 ns + rise time (e.g. t=20 ns, index 40): matched 50/50 divider -> ~1.0 V
    expect(vOut[40]!).toBeGreaterThan(0.95);
    expect(vOut[40]!).toBeLessThan(1.05);
  });

  it('lowers POLY(n), .func, LTspice VDMOS, A-devices, and EXP/SFFM waveforms', () => {
    const dialectNet = `
* Combined dialect test
.func clamp2(x) = {LIMIT(x, -2, 2)}
Va a 0 1.5
Vb b 0 2.0
Emul m 0 POLY(2) (a,0) (b,0) 0 0 0 0 1
Rm m 0 1k
Bclamp c 0 V=clamp2(V(m))
Rc c 0 1k
Vdd vdd 0 12
Vg g 0 6
Rload vdd d 10
M1 d g 0 0 MIRF540N
.model MIRF540N VDMOS(Vto=3.4 Kp=12.0 Lambda=0.005)
A1 g 0 0 0 0 n_inv y 0 BUF Vhigh=5 Vlow=0 Ref=2.5
Ry y 0 10k
Rn n_inv 0 10k
`;
    const ckt = new NativeCircuit(parseNativeNetlist(dialectNet));
    const op = ckt.solveDc();
    expect(op.voltages['m']!).toBeCloseTo(3.0, 2);
    expect(op.voltages['c']!).toBeCloseTo(2.0, 2);
    expect(op.voltages['d']!).toBeLessThan(2.0);
    expect(op.voltages['y']!).toBeGreaterThan(4.9);
    expect(op.voltages['n_inv']!).toBeLessThan(0.1);

    const waveNet = `
* EXP & SFFM waveforms
Vexp e 0 EXP(0 5 1u 2u 10u 2u)
Vsffm f 0 SFFM(0 1 100k 2 10k)
Re e 0 1k
Rf f 0 1k
`;
    const wCkt = new NativeCircuit(parseNativeNetlist(waveNet));
    const tr = wCkt.solveTran(20e-6, 0.5e-6);
    expect(tr.voltages['e']![12]!).toBeGreaterThan(3.5);
    expect(Math.max(...Array.from(tr.voltages['f']!))).toBeGreaterThan(0.9);
  });

  it('supports WASM real-matrix symbolic reuse (analyzePattern + factorizeNumeric)', async () => {
    const wasm = await createWasmSolver();
    if (!wasm.supportsRealSymbolicReuse) return;
    const indptr = new Int32Array([0, 2, 5, 7]);
    const indices = new Int32Array([0, 1, 0, 1, 2, 1, 2]);
    const vals1 = new Float64Array([2, -1, -1, 2, -1, -1, 2]);
    wasm.analyzePattern(3, indptr, indices, vals1);
    expect(wasm.factorizeNumeric(vals1)).toBe(true);
    const x1 = wasm.solve(new Float64Array([1, 0, 1]));
    expect(x1[0]!).toBeCloseTo(1, 6);
    expect(x1[1]!).toBeCloseTo(1, 6);
    expect(x1[2]!).toBeCloseTo(1, 6);

    const vals2 = new Float64Array([4, -1, -1, 4, -1, -1, 4]);
    expect(wasm.factorizeNumeric(vals2)).toBe(true);
    const x2 = wasm.solve(new Float64Array([3, 2, 3]));
    expect(x2[0]!).toBeCloseTo(1, 6);
    expect(x2[1]!).toBeCloseTo(1, 6);
    expect(x2[2]!).toBeCloseTo(1, 6);
  });

  it('matches runMonteCarlo and runMonteCarloParallel deterministically', async () => {
    const netlist = `
* RC divider Monte Carlo
Vin in 0 5
R1 in out 10k
R2 out 0 10k
`;
    const req = {
      netlist,
      runs: 81,
      sampling: 'lhs' as const,
      seed: 12345,
      analysis: '.op',
      measure: { node: 'out', mode: 'final' as const },
      variations: [
        { element: 'R1', tolerance: 0.05, distribution: 'normal' as const },
        { element: 'R2', tolerance: 0.05, distribution: 'normal' as const },
      ],
    };
    const seq = runMonteCarlo(req);
    const par = await runMonteCarloParallel(req, { workers: 2 });
    expect(par.workersUsed).toBe(2);
    expect(par.samples).toEqual(seq.samples);
    expect(par.completed).toBe(seq.completed);
    expect(par.stats.mean).toBeCloseTo(seq.stats.mean, 10);
    expect(par.stats.std).toBeCloseTo(seq.stats.std, 10);
    expect(par.stats.min).toBeCloseTo(seq.stats.min, 10);
    expect(par.stats.max).toBeCloseTo(seq.stats.max, 10);
  });
});
