import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { runNativeAnalysis } from '../src/core/native/analyze.js';
import { runMonteCarlo } from '../src/core/native/montecarlo.js';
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
