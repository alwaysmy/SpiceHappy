import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseNativeStepCards, runNativeAnalysis } from '../src/core/native/analyze.js';
import { parseNativeNetlist } from '../src/core/native/netlist.js';

describe('LTSpiceBenchmark open-model native features (Gummel-Poon, UTF-16LE .lib, .step param, mc/flat/gauss)', () => {
  it('DCopPnt 8-BJT Class-AB amp matches LTspice 24.1.3 node voltages within 5 µV', () => {
    const net = `* DCopPnt (LTSpiceBenchmark open-model 8-BJT audio amp)
Q5 N001 N006 N007 0 2N3904
Q7 N001 N007 OUT 0 2N2219A
Q8 OUT N013 N014 0 2N2219A
Q6 N013 N012 OUT 0 2N3906
V1 N001 0 10
V2 N014 0 -10
R11 N012 N014 5K
R14 OUT 0 8
R9 N006 N008 2K
R10 N008 N012 1K
Q4 N006 N008 N012 0 2N3904
Q1 N002 N009 N011 0 2N3904
Q2 N001 N010 N011 0 2N3904
R2 N001 N002 200
R3 N011 N014 1K
Q3 N006 N005 N004 0 2N3906
R6 N010 0 5K
R7 OUT N010 50K
R1 N009 0 5K
R8 N001 N004 100
R4 N003 N002 9K
C2 N006 N005 100p
C1 N003 N002 10p
R13 N013 N014 1K
R12 N007 OUT 1K
C3 N006 N012 .001u
R5 N005 N003 1K
.model 2N3904 NPN(IS=1E-14 VAF=100 Bf=300 IKF=0.4 XTB=1.5 BR=4 CJC=4E-12 CJE=8E-12 RB=20 RC=0.1 RE=0.1 TR=250E-9 TF=350E-12 ITF=1 VTF=2 XTF=3 Vceo=40 Icrating=200m mfg=NXP)
.model 2N3906 PNP(IS=1E-14 VAF=100 BF=200 IKF=0.4 XTB=1.5 BR=4 CJC=4.5E-12 CJE=10E-12 RB=20 RC=0.1 RE=0.1 TR=250E-9 TF=350E-12 ITF=1 VTF=2 XTF=3 Vceo=40 Icrating=200m mfg=NXP)
.model 2N2219A NPN(Is=14.34f Xti=3 Eg=1.11 Vaf=74.03 Bf=255.9 Ne=1.307 Ise=14.34f Ikf=.2847 Xtb=1.5 Br=6.092 Nc=2 Isc=0 Ikr=0 Rc=1 Cjc=7.306p Mjc=.3416 Vjc=.75 Fc=.5 Cje=22.01p Mje=.377 Vje=.75 Tr=46.91n Tf=411.1p Itf=.6 Vtf=1.7 Xtf=3 Rb=10 Vceo=40 Icrating=800m mfg=NXP)
.op
.end`;
    const res = runNativeAnalysis(net, '.op');
    const plot = res.raw.plots[0]!;
    const v = (name: string): number => {
      const idx = plot.variables.findIndex((x) => x.name.toLowerCase() === `v(${name})`);
      expect(idx).toBeGreaterThanOrEqual(0);
      const s = plot.series[idx]!;
      return s.kind === 'real' ? s.data[0]! : NaN;
    };
    // LTspice 24.1.3 reference values (exact from DCopPnt.raw; max diff ~2.3 µV)
    expect(v('out')).toBeCloseTo(-0.128574, 5);
    expect(v('n006')).toBeCloseTo(1.208321, 5);
    expect(v('n012')).toBeCloseTo(-0.777274, 5);
    expect(v('n013')).toBeCloseTo(-9.273788, 5);
    expect(v('n005')).toBeCloseTo(9.145432, 5);
    expect(v('n007')).toBeCloseTo(0.563570, 5);
  });

  it('reads BOM-less UTF-16LE .lib files and filters unreferenced models', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sh-utf16-lib-'));
    try {
      const libLines = [
        '* UTF-16LE standard.bjt mock',
        '.model USED_NPN NPN(IS=1e-14 BF=200 RB=20 RC=0.5 RE=0.1 Vceo=40 mfg=NXP)',
        ...Array.from({ length: 25 }, (_, i) => `.model UNUSED_${i} NPN(IS=1e-14 BF=100 IRB=1m RBM=2)`),
      ].join('\r\n');
      const libPath = path.join(dir, 'standard.bjt');
      writeFileSync(libPath, Buffer.from(libLines, 'utf16le'));

      const net = `* utf16 lib test
V1 c 0 5
Rb c b 100k
Rc c out 1k
Q1 out b 0 USED_NPN
.lib ${libPath}
.op
.end`;
      const nl = parseNativeNetlist(net);
      expect(nl.models.has('used_npn')).toBe(true);
      expect(nl.models.has('unused_0')).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports .step param sweeps with mc()/flat()/gauss() on AC filter (MonteCarlo pattern)', () => {
    const net = `* MonteCarlo RLC bandpass
C1 OUT 0 {mc(1n, tol)}
V1 IN 0 AC 1
L1 OUT 0 {mc(10u, tol)}
C2 N001 0 {mc(1n, tol)}
L2 N001 0 {mc(10u, tol)}
R1 N001 IN 141
R2 0 OUT 141
L3 N002 N001 {mc(40u, tol)}
C3 OUT N002 {mc(250p, tol)}
.ac oct 20 300K 10Meg
.step param X 0 19 1 ; 20 Monte Carlo runs
.param tol=.05 ; +/- 5% tolerance
.end`;
    const steps = parseNativeStepCards(net);
    expect(steps).toHaveLength(1);
    expect(steps[0]!.values).toHaveLength(20);

    const res = runNativeAnalysis(net, '.ac oct 20 300K 10Meg');
    expect(res.raw.plots).toHaveLength(20);
    const outIdx = res.raw.plots[0]!.variables.findIndex((v) => v.name.toLowerCase() === 'v(out)');
    const peaks = res.raw.plots.map((p) => {
      const s = p.series[outIdx]!;
      if (s.kind !== 'complex') return 0;
      let pk = 0;
      for (let i = 0; i < s.re.length; i++) {
        const m = Math.hypot(s.re[i]!, s.im[i]!);
        if (m > pk) pk = m;
      }
      return pk;
    });
    // Matched double-terminated bandpass peak is <= 0.5 and varies across runs
    expect(Math.min(...peaks)).toBeGreaterThan(0.49);
    expect(Math.max(...peaks)).toBeLessThanOrEqual(0.5001);
    expect(new Set(peaks.map((x) => x.toFixed(6))).size).toBeGreaterThan(5);
  });

  it('supports space-separated .param, {expr} in .tran, and .step param list (SettleTime pattern)', () => {
    const net = `* SettleTime switched-cap ADC sampling
C1 Vadc 0 10p
R1 Vadc N002 100
R3 Vpin Vin 100
C2 Vpin 0 0.1u
V1 Vin 0 {Vin}
S1 N002 Vpin N001 0 SW
V2 N001 0 PULSE(0 1 0 1n 1n {1/f/8} {1/f})
S2 0 Vadc N003 0 SW
V4 N003 0 PULSE(1 0 0 1n 1n {1/f/8} {1/f})
.model SW SW(Ron=1 Roff=1000000Meg Vt=.5 Vh=-.4)
.tran 0 {periods/f} 0 {max(1/f/100/periods,50n)}
.param Vin 1
.param f f1*16
.step param f1 list 4010 7910
.param periods 100
.end`;
    const res = runNativeAnalysis(net, '.tran 0 {periods/f} 0 {max(1/f/100/periods,50n)}');
    expect(res.raw.plots).toHaveLength(2);
    const pLast = res.raw.plots[1]!;
    const iVpin = pLast.variables.findIndex((v) => v.name.toLowerCase() === 'v(vpin)');
    const vpin = (pLast.series[iVpin]! as { kind: 'real'; data: Float64Array }).data;
    let minVpin = Infinity;
    for (let i = 0; i < vpin.length; i++) if (vpin[i]! < minVpin) minVpin = vpin[i]!;
    // LTspice 24.1.3 reference at f1=7910: minVpin=0.999816, endVpin=0.999916
    expect(minVpin).toBeCloseTo(0.999816, 4);
    expect(vpin[vpin.length - 1]!).toBeCloseTo(0.999916, 4);
  });
});
