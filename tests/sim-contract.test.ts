import { describe, expect, it } from 'vitest';
import { rm } from 'node:fs/promises';
import { planSimulation } from '../src/core/sim/split.js';
import { simulate } from '../src/core/sim/execute.js';
import { checkNativeEligibility, NATIVE_CAPABILITIES, runNativeAnalysis } from '../src/core/native/analyze.js';
import { SOLVERS } from '../src/solvers/registry.js';
import type { SpiceHappyConfig } from '../src/config.js';

const BASE = `* split fixture
V1 in 0 DC 0 AC 1 PULSE(0 1 1u 1u 1u 10m 20m)
R1 in out 1k
C1 out 0 1u
.ac dec 10 1 10Meg
.tran 5u 5m 0 5u
.meas ac f3db WHEN mag(v(out))=0.7079
.meas tran vmax MAX v(out)
.meas vbad MAX v(out)
.end
`;

function analysisCards(text: string): string[] {
  return text.split(/\r?\n/).filter((l) => /^\s*\.(ac|tran|dc|noise|op|tf|pz)\b/i.test(l));
}

describe('sim plan: analysis splitting', () => {
  it('splits inline analyses and attributes measures by type', () => {
    const plan = planSimulation(BASE);
    expect(plan.analyses.map((a) => a.id)).toEqual(['ac#1', 'tran#1']);
    expect(plan.warnings.some((w) => w.includes('untyped .meas'))).toBe(true);

    for (const a of plan.analyses) expect(analysisCards(a.text)).toHaveLength(1);
    const ac = plan.analyses[0]!;
    expect(ac.text).toContain('.meas ac f3db');
    expect(ac.text).toContain('.meas vbad'); // untyped → every run
    expect(ac.text).not.toContain('.meas tran vmax');
    const tran = plan.analyses[1]!;
    expect(tran.text).toContain('.meas tran vmax');
    expect(tran.text).not.toContain('.meas ac f3db');
  });

  it('appends external analyses without replacing inline ones and numbers by type', () => {
    const plan = planSimulation(BASE, {
      analyses: ['.ac dec 20 1 100k', '.dc V1 0 5 1'],
      measures: ['.meas ac gain MAX mag(v(out))'],
    });
    expect(plan.analyses.map((a) => a.id)).toEqual(['ac#1', 'tran#1', 'ac#2', 'dc#1']);
    expect(plan.analyses[2]!.origin).toBe('external');
    expect(plan.analyses[2]!.text).toContain('.ac dec 20 1 100k');
    expect(plan.analyses[2]!.text).toContain('.meas ac gain');
    expect(plan.analyses[2]!.text).not.toContain('.meas tran vmax');
    expect(plan.analyses[3]!.text).not.toContain('.meas ac gain');
    expect(plan.externalMeasures).toHaveLength(1);
  });

  it('runs a .control netlist as one task', () => {
    const text = '* control\nV1 in 0 1\nR1 in 0 1k\n.control\nop\n.endc\n.end\n';
    const plan = planSimulation(text);
    expect(plan.controlBlock).toBe(true);
    expect(plan.analyses).toHaveLength(1);
    expect(plan.analyses[0]!.id).toBe('control');
    expect(plan.analyses[0]!.text).toBe(text);
  });

  it('returns one default task when no analysis exists', () => {
    const plan = planSimulation('* rc\nV1 in 0 1\nR1 in 0 1k\n.end\n');
    expect(plan.analyses).toHaveLength(1);
    expect(plan.analyses[0]!.id).toBe('default');
    expect(plan.warnings.some((w) => w.includes('no analysis directive'))).toBe(true);
  });

  it('fails closed on an invalid external analysis card', () => {
    expect(() => planSimulation(BASE, { analyses: ['.foo bar'] })).toThrow(/invalid analysis card/);
    expect(() => planSimulation(BASE, { analyses: ['.ac dec 10 1\n.tran 0 1m'] })).toThrow(/single line/);
  });

  it('warns when a typed measure has no matching analysis', () => {
    const plan = planSimulation('* rc\nV1 in 0 1\nR1 in 0 1k\n.ac dec 1 1 10\n.meas tran vmax MAX v(out)\n.end\n');
    expect(plan.warnings.some((w) => w.includes('no analysis card'))).toBe(true);
    expect(plan.analyses[0]!.text).not.toContain('.meas tran');
  });

  it('does not treat directives inside a subcircuit as top-level analyses', () => {
    const text = '* sub\n.subckt f a b\nR1 a b 1k\n.ends\nV1 a 0 1\nR2 a 0 1k\n.tran 0 1m\n.end\n';
    const plan = planSimulation(text);
    expect(plan.analyses.map((a) => a.id)).toEqual(['tran#1']);
    expect(analysisCards(plan.analyses[0]!.text)).toHaveLength(1);
  });
});

describe('sim contract: input boundaries', () => {
  it('imports .asc, and rejects missing schematics / .tsc with actionable messages', async () => {
    // .asc is now imported by the core (see tests/asc-sim.test.ts); a missing file
    // still fails before planning.
    await expect(
      simulate({ circuit: { kind: 'netlist-path', path: 'C:/tmp/does-not-exist.asc' }, solvers: ['ngspice'] }),
    ).rejects.toThrow(/ENOENT|no such file|not found/i);
    await expect(
      simulate({ circuit: { kind: 'netlist-path', path: 'C:/tmp/foo.tsc' }, solvers: ['ngspice'] }),
    ).rejects.toThrow(/tsc-export|tina-export/);
  });

  it('rejects relative includes in netlist-text', async () => {
    await expect(
      simulate({
        circuit: { kind: 'netlist-text', text: 'V1 in 0 1\n.include models/foo.lib\n.end\n' },
        solvers: ['ngspice'],
      }),
    ).rejects.toThrow(/relative .include/);
  });

  it('reports a disabled solver as a failed run, not an exception', async () => {
    const result = await simulate(
      { circuit: { kind: 'netlist-text', text: 'V1 in 0 1\nR1 in 0 1k\n.op\n.end\n' }, solvers: ['ngspice'] },
      { config: { solvers: { ngspice: { enabled: false } } } },
    );
    expect(result.status).toBe('fail');
    expect(result.runs).toHaveLength(1);
    expect(result.runs[0]!.error).toMatch(/disabled/);
    expect(result.runs[0]!.artifacts?.rawPath ?? null).toBeNull();
  });
});

const ngspiceInfo = await SOLVERS.ngspice.detect({} as SpiceHappyConfig);
const realDescribe = ngspiceInfo.available && ngspiceInfo.exePath ? describe : describe.skip;

describe('sim contract: native backend', () => {
  const RC = `* native rc
V1 in 0 5
R1 in out 1k
C1 out 0 1u
.op
.tran 10u 5m
.end
`;

  it('runs .op and .tran through the bundled engine and returns metrics', async () => {
    const result = await simulate({
      circuit: { kind: 'netlist-text', name: 'rc.cir', text: RC },
      solvers: ['native'],
    });
    expect(result.status).toBe('ok');
    expect(result.runs.map((r) => r.analysisId)).toEqual(['op#1', 'tran#1']);
    expect(result.runs.every((r) => r.metrics)).toBe(true);
    const tran = result.runs.find((r) => r.analysisId === 'tran#1')!;
    expect(tran.metrics!.plots[0]!.kind).toBe('tran');
    const vout = tran.metrics!.plots[0]!.variables['v(out)']!;
    if (vout.kind === 'tran') expect(vout.final).toBeGreaterThan(4.9);
    expect(result.measurements).toHaveLength(0);
  });

  it('rejects analyses the native backend does not implement', async () => {
    const result = await simulate({
      circuit: { kind: 'netlist-text', text: 'V1 in 0 1\nR1 in 0 1k\n.pz in 0 in 0 vol pz\n.end\n' },
      solvers: ['native'],
    });
    expect(result.status).toBe('fail');
    expect(result.runs[0]!.error).toMatch(/does not support \.pz/);
  });

  it('reports unsupported devices as a failed run', async () => {
    const result = await simulate({
      circuit: { kind: 'netlist-text', text: 'X1 a 0 sub\nR1 a 0 1k\n.op\n.end\n' },
      solvers: ['native'],
    });
    expect(result.status).toBe('fail');
    expect(result.runs[0]!.error).toMatch(/subcircuit/);
  });
});

realDescribe('sim contract: end-to-end on ngspice', () => {  it('splits AC/TRAN, runs both, and inlines measurements', async () => {
    const result = await simulate({
      circuit: { kind: 'netlist-text', name: 'rc.cir', text: BASE.replace('.meas vbad MAX v(out)\n', '') },
      solvers: ['ngspice'],
      maxConcurrency: 2,
    });

    expect(result.status).toBe('ok');
    expect(result.schemaVersion).toBe(1);
    expect(result.runs.map((r) => r.analysisId)).toEqual(['ac#1', 'tran#1']);
    expect(result.runs.every((r) => r.ok)).toBe(true);
    expect(result.artifacts?.persisted).toBe(false);

    const f3db = result.measurements.find((m) => m.name === 'f3db');
    const vmax = result.measurements.find((m) => m.name === 'vmax');
    expect(f3db?.value).toBeCloseTo(159, 0);
    expect(f3db?.analysisId).toBe('ac#1');
    expect(vmax?.value).toBeGreaterThan(0.98);
    expect(vmax?.value).toBeLessThanOrEqual(1.001);
    expect(vmax?.analysisId).toBe('tran#1');
  }, 60_000);

  it('keeps artifacts when requested', async () => {
    const result = await simulate({
      circuit: { kind: 'netlist-text', name: 'rc.cir', text: BASE },
      solvers: ['ngspice'],
      keepArtifacts: true,
    });
    expect(result.artifacts?.persisted).toBe(true);
    expect(result.artifacts?.root).toBeTruthy();
    expect(result.runs[0]!.artifacts?.logPath).toMatch(/\.log$/);
    await rm(result.artifacts!.root!, { recursive: true, force: true });
  }, 60_000);
});

describe('auto solver routing & comparisonVerdict', () => {
  it('routes unsupported native model params away from native in auto mode', async () => {
    const cjswNet = '* unsupported param for auto fallback\nV1 in 0 5\nR1 in d 1k\nD1 d 0 DM\n.model DM D(Is=1e-14 N=1 CJSW=100p)\n.op\n.end\n';
    const res = await simulate({
      circuit: { kind: 'netlist-text', text: cjswNet },
      solvers: ['auto'],
    });
    expect(res.runs[0]?.solver).not.toBe('native');
  });

  it('solvers: ["auto"] routes flat basic circuit to native and sets comparisonVerdict=none', async () => {
    const res = await simulate({
      circuit: { kind: 'netlist-text', text: 'V1 in 0 5\nR1 in out 1k\nR2 out 0 2k\n.op\n.end\n', name: 'div.cir' },
      solvers: ['auto'],
    });
    expect(res.status).toBe('ok');
    expect(res.comparisonVerdict).toBe('none');
    expect(res.runs[0]!.solver).toBe('native');
    expect(res.runs[0]!.routedFrom).toBe('auto');
  });

  it('routes unsupported .meas syntax (e.g. space-separated FROM/TO) away from native in auto mode', async () => {
    const measNet = [
      '* unsupported .meas syntax for native',
      '.param Rval=1k Cval=1u',
      'Vin in 0 DC 0 AC 1',
      'R1 in out {Rval}',
      'C1 out 0 {Cval}',
      '.ac dec 10 1 100k',
      '.meas ac gain_avg AVG mag(v(out)) FROM 1 TO 10',
      '.end',
      '',
    ].join('\n');
    const res = await simulate({
      circuit: { kind: 'netlist-text', name: 'rc_meas.cir', text: measNet },
      solvers: ['auto'],
    });
    expect(res.runs[0]?.solver).not.toBe('native');
    expect(res.runs[0]?.routedFrom).toBe('auto');
  });

  it('NATIVE_CAPABILITIES reflects inline subckt and real device parameter support', () => {
    expect(NATIVE_CAPABILITIES.features.some((f) => f.includes('.subckt'))).toBe(true);
    expect(NATIVE_CAPABILITIES.features.some((f) => f.includes('Cjo'))).toBe(true);
    expect(NATIVE_CAPABILITIES.unsupported.some((u) => u.startsWith('subcircuits'))).toBe(false);
    expect(NATIVE_CAPABILITIES.unsupported.some((u) => u.includes('device junction capacitances'))).toBe(false);
  });

  it('auto routing accepts .step param, parameterized analysis cards, .save, and single-point .ac', async () => {
    const stepNet = '* step auto\nV1 in 0 5\nR1 in out {Rval}\nR2 out 0 1k\n.step param Rval list 1k 2k\n.save v(out)\n.op\n.end\n';
    const stepRes = await simulate({
      circuit: { kind: 'netlist-text', name: 'step_auto.cir', text: stepNet },
      solvers: ['auto'],
    });
    expect(stepRes.status).toBe('ok');
    expect(stepRes.runs[0]?.solver).toBe('native');

    const paramTranNet = '* param tran\n.param Tstop=2u\nV1 in 0 PULSE(0 1 0 10n 10n 500n 1u)\nR1 in out 1k\nC1 out 0 10p\n.tran 0 {Tstop}\n.end\n';
    const paramRes = await simulate({
      circuit: { kind: 'netlist-text', name: 'param_tran.cir', text: paramTranNet },
      solvers: ['auto'],
    });
    expect(paramRes.status).toBe('ok');
    expect(paramRes.runs[0]?.solver).toBe('native');

    const singleAcNet = '* single ac\nV1 in 0 DC 0 AC 1\nR1 in out 1k\nC1 out 0 1u\n.ac lin 1 1k 1k\n.end\n';
    const singleAc = runNativeAnalysis(singleAcNet, '.ac lin 1 1k 1k');
    expect(singleAc.raw.plots[0]?.series[0]?.data.length).toBe(1);
  });

  it('auto preflight rejects unknown .tran flags, .ic i(L) without UIC, B=I(R1), .dc R1, and explicit .options reltol', () => {
    expect(
      checkNativeEligibility('* ok startup\nV1 a 0 1\nR1 a 0 1k\n.tran 1n 1u 0 1n startup\n.end\n', '.tran 1n 1u 0 1n startup').supported,
    ).toBe(true);
    expect(
      checkNativeEligibility('* bad flag\nV1 a 0 1\nR1 a 0 1k\n.tran 1n 1u 0 1n bogus\n.end\n', '.tran 1n 1u 0 1n bogus').supported,
    ).toBe(false);
    expect(
      checkNativeEligibility('V1 a 0 1\nL1 a 0 1m\n.ic i(L1)=1m\n.tran 1n 1u\n.end\n', '.tran 1n 1u').supported,
    ).toBe(false);
    expect(
      checkNativeEligibility('V1 a 0 1\nR1 a 0 1k\nB1 b 0 V=I(R1)\nR2 b 0 1k\n.op\n.end\n', '.op').supported,
    ).toBe(false);
    expect(
      checkNativeEligibility('V1 a 0 1\nR1 a 0 1k\n.dc R1 1 10 1\n.end\n', '.dc R1 1 10 1').supported,
    ).toBe(false);
    expect(
      checkNativeEligibility('V1 a 0 1\nR1 a 0 1k\n.options reltol=1e-6\n.op\n.end\n', '.op').supported,
    ).toBe(false);
  });

  it('Level-1 MOS RD/RS parasitic resistances match explicit external resistors and fail closed on negative values', () => {
    const internalNet = [
      '* MOS Level-1 internal RD/RS',
      'Vdd dd 0 5',
      'Vg g 0 3',
      'M1 dd g 0 0 NMOS_RDRS',
      '.model NMOS_RDRS NMOS(Level=1 Vto=1 Kp=2m RD=50 RS=25)',
      '.op',
      '.end',
    ].join('\n');
    const externalNet = [
      '* MOS Level-1 explicit external RD/RS',
      'Vdd dd 0 5',
      'Vg g 0 3',
      'Rd dd di 50',
      'Rs si 0 25',
      'M1 di g si 0 NMOS_IDEAL',
      '.model NMOS_IDEAL NMOS(Level=1 Vto=1 Kp=2m)',
      '.op',
      '.end',
    ].join('\n');
    const ri = runNativeAnalysis(internalNet, '.op').raw.plots[0]!;
    const re = runNativeAnalysis(externalNet, '.op').raw.plots[0]!;
    const idi = ri.series[ri.variables.findIndex((v) => v.name === 'i(vdd)')]!.data[0]!;
    const ide = re.series[re.variables.findIndex((v) => v.name === 'i(vdd)')]!.data[0]!;
    expect(Math.abs(idi)).toBeGreaterThan(1e-3);
    expect(idi).toBeCloseTo(ide, 9);

    const negNet = [
      '* MOS negative RD',
      'Vdd dd 0 5',
      'Vg g 0 3',
      'M1 dd g 0 0 NMOS_NEG',
      '.model NMOS_NEG NMOS(Level=1 Vto=1 Kp=2m RD=-1)',
      '.op',
      '.end',
    ].join('\n');
    expect(() => runNativeAnalysis(negNet, '.op')).toThrow(/RD must be >= 0/i);
  });

  it('.tran startup ramps independent DC sources 0 -> Vdc over 20 us and warns on .nodeset', () => {
    const net = [
      '* .tran startup test',
      'V1 in 0 10',
      'R1 in 0 1k',
      '.nodeset v(in)=10',
      '.tran 1u 40u startup',
      '.end',
    ].join('\n');
    const res = runNativeAnalysis(net, '.tran 1u 40u startup');
    expect(res.warnings.some((w) => /\.nodeset ignored/i.test(w))).toBe(true);
    const p = res.raw.plots[0]!;
    const t = p.series[0]!.data;
    const v = p.series[p.variables.findIndex((x) => x.name === 'v(in)')]!.data;
    const at = (target: number) => {
      let best = 0;
      for (let i = 1; i < t.length; i++) {
        if (Math.abs(t[i]! - target) < Math.abs(t[best]! - target)) best = i;
      }
      return v[best]!;
    };
    expect(at(0)).toBeCloseTo(0, 6);
    expect(at(10e-6)).toBeCloseTo(5, 2);
    expect(at(20e-6)).toBeCloseTo(10, 3);
    expect(at(35e-6)).toBeCloseTo(10, 3);
  });

  it('Phase 5C-1 LTE accuracy guard: high-Q RLC and hard-switching SW+RC stay bounded', () => {
    const rlcCard = '.tran 200n 200u uic';
    const rlcNet = [
      '* High-Q RLC Q=10000 adaptive path',
      'L1 n1 0 1m',
      'C1 n1 0 1n',
      'R1 n1 0 10meg',
      'Vtrig trig 0 PWL(0 0 1u 0 2u 0)',
      'Rtrig trig 0 1meg',
      '.ic v(n1)=1',
      '.options method=trap',
      rlcCard,
      '.end',
    ].join('\n');
    const rlcRes = runNativeAnalysis(rlcNet, rlcCard);
    const p = rlcRes.raw.plots[0]!;
    const t = p.series[0]!.data;
    const v = p.series[p.variables.findIndex((x) => x.name === 'v(n1)')]!.data;
    const w = Math.sqrt(1e12 - 2500);
    let maxErr = 0;
    for (let i = 0; i < t.length; i++) {
      const ref = Math.exp(-50 * t[i]!) * (Math.cos(w * t[i]!) - (50 / w) * Math.sin(w * t[i]!));
      maxErr = Math.max(maxErr, Math.abs(v[i]! - ref));
    }
    expect(maxErr).toBeLessThan(0.6);

    const swCard = '.tran 10n 2u';
    const swNet = [
      '* Hard-switch SW+RC Gear2',
      'Vdc src 0 1',
      'S1 src in ctl 0 sw1',
      '.model sw1 SW(Ron=1 Roff=1e12 Vt=0.5 Vh=0.01)',
      'R2 in 0 1meg',
      'V1 ctl 0 PULSE(0 1 500n 1n 1n 500n 2u)',
      'R1 in out 1k',
      'C1 out 0 1p',
      '.options method=gear',
      swCard,
      '.end',
    ].join('\n');
    const swRes = runNativeAnalysis(swNet, swCard);
    const sp = swRes.raw.plots[0]!;
    const sv = sp.series[sp.variables.findIndex((x) => x.name === 'v(out)')]!.data;
    let vmax = -Infinity;
    for (let i = 0; i < sv.length; i++) if (sv[i]! > vmax) vmax = sv[i]!;
    expect(vmax - 1.0).toBeLessThan(3.5e-4);
  });

  it('supports LTspice behavioral funcs (uramp/sgn/u/floor/ceil/tan/atan/atan2/pow), .meas PP/INTEG/DERIV, and .step temp', () => {
    const behNet = [
      '* LTspice behavioral functions',
      'V1 in 0 -2',
      'B1 out_uramp 0 V=uramp(v(in)+3.5)',
      'B2 out_sgn 0 V=sgn(v(in))',
      'B3 out_u 0 V=u(v(in)+3)',
      'B4 out_floor 0 V=floor(1.7)',
      'B5 out_ceil 0 V=ceil(1.2)',
      'B6 out_atan 0 V=atan(1)',
      'B7 out_atan2 0 V=atan2(1,1)',
      'B8 out_pow 0 V=pow(2,3)',
      'R1 out_uramp 0 1k',
      'R2 out_sgn 0 1k',
      'R3 out_u 0 1k',
      'R4 out_floor 0 1k',
      'R5 out_ceil 0 1k',
      'R6 out_atan 0 1k',
      'R7 out_atan2 0 1k',
      'R8 out_pow 0 1k',
      '.op',
      '.end',
    ].join('\n');
    const behRes = runNativeAnalysis(behNet, '.op');
    const op = behRes.raw.plots[0]!;
    const vOf = (name: string) => op.series[op.variables.findIndex((v) => v.name === name)]!.data[0]!;
    expect(vOf('v(out_uramp)')).toBeCloseTo(1.5, 6);
    expect(vOf('v(out_sgn)')).toBeCloseTo(-1, 6);
    expect(vOf('v(out_u)')).toBeCloseTo(1, 6);
    expect(vOf('v(out_floor)')).toBeCloseTo(1, 6);
    expect(vOf('v(out_ceil)')).toBeCloseTo(2, 6);
    expect(vOf('v(out_atan)')).toBeCloseTo(Math.PI / 4, 6);
    expect(vOf('v(out_atan2)')).toBeCloseTo(Math.PI / 4, 6);
    expect(vOf('v(out_pow)')).toBeCloseTo(8, 6);

    const measNet = [
      '* .meas PP / INTEG / DERIV',
      'V1 in 0 PWL(0 0 1 2)',
      'R1 in 0 1k',
      '.tran 0.1 1',
      '.meas tran vpp PP v(in)',
      '.meas tran vint INTEG v(in) FROM=0 TO=1',
      '.meas tran vdrv DERIV v(in) AT=0.5',
      '.end',
    ].join('\n');
    const measRes = runNativeAnalysis(measNet, '.tran 0.1 1');
    const byName = new Map(measRes.measurements.map((m) => [m.name, m.value]));
    expect(byName.get('vpp')).toBeCloseTo(2, 5);
    expect(byName.get('vint')).toBeCloseTo(1, 5);
    expect(byName.get('vdrv')).toBeCloseTo(2, 5);

    const stepTempNet = [
      '* .step temp sweep',
      'V1 in 0 5',
      'R1 in out 1k TC1=0.01',
      'R2 out 0 1k',
      '.step temp list 27 127',
      '.op',
      '.end',
    ].join('\n');
    expect(checkNativeEligibility(stepTempNet, '.op').supported).toBe(true);
    const stRes = runNativeAnalysis(stepTempNet, '.op');
    expect(stRes.raw.plots.length).toBe(2);
    const v27 = stRes.raw.plots[0]!.series[stRes.raw.plots[0]!.variables.findIndex((v) => v.name === 'v(out)')]!.data[0]!;
    const v127 = stRes.raw.plots[1]!.series[stRes.raw.plots[1]!.variables.findIndex((v) => v.name === 'v(out)')]!.data[0]!;
    // At 127°C, R1 = 1k*(1 + 0.01*100) = 2k => v(out) = 5 * 1/(2+1) = 1.6667V
    expect(v27).toBeCloseTo(2.5, 4);
    expect(v127).toBeCloseTo(5 / 3, 4);
  });

  it('MOS Level-1 RD/RS suppresses synthetic R__M_R[DS] leakage and recovers exact terminal currents in OP/TRAN/AC', () => {
    const cases = [
      { label: 'RD+RS NMOS', model: '.model M1M NMOS(Level=1 Vto=1 Kp=2m RD=50 RS=25)', vd: 5, vg: 3, vs: 0 },
      { label: 'RD-only NMOS', model: '.model M1M NMOS(Level=1 Vto=1 Kp=2m RD=50)', vd: 5, vg: 3, vs: 0 },
      { label: 'RS-only NMOS', model: '.model M1M NMOS(Level=1 Vto=1 Kp=2m RS=25)', vd: 5, vg: 3, vs: 0 },
      { label: 'RD+RS PMOS', model: '.model M1M PMOS(Level=1 Vto=-1 Kp=2m RD=40 RS=20)', vd: 0, vg: 2, vs: 5 },
    ];
    for (const c of cases) {
      const opNet = [
        `* ${c.label} OP`,
        `Vdd dd 0 ${c.vd}`,
        `Vg g 0 ${c.vg}`,
        `Vss ss 0 ${c.vs}`,
        'M1 dd g ss ss M1M',
        c.model,
        '.op',
        '.end',
      ].join('\n');
      const opPlot = runNativeAnalysis(opNet, '.op').raw.plots[0]!;
      const opNames = opPlot.variables.map((v) => v.name);
      expect(opNames.some((n) => n.includes('r__m_rd') || n.includes('r__m_rs'))).toBe(false);
      const getOp = (name: string) => opPlot.series[opNames.indexOf(name)]!.data[0]!;
      const id = getOp('id(m1)');
      const is = getOp('is(m1)');
      const ivdd = getOp('i(vdd)');
      const ivss = getOp('i(vss)');
      expect(Math.abs(id)).toBeGreaterThan(1e-3);
      expect(id).toBeCloseTo(-ivdd, 9);
      expect(is).toBeCloseTo(-ivss, 9);
      expect(id + is).toBeCloseTo(0, 9);

      const acNet = [
        `* ${c.label} AC`,
        `Vdd dd 0 ${c.vd}`,
        `Vg g 0 DC ${c.vg} AC 1`,
        `Vss ss 0 ${c.vs}`,
        'M1 dd g ss ss M1M',
        c.model,
        '.ac dec 2 1k 10k',
        '.end',
      ].join('\n');
      const acPlot = runNativeAnalysis(acNet, '.ac dec 2 1k 10k').raw.plots[0]!;
      const acNames = acPlot.variables.map((v) => v.name);
      expect(acNames.some((n) => n.includes('r__m_rd') || n.includes('r__m_rs'))).toBe(false);
      const idAc = acPlot.series[acNames.indexOf('id(m1)')]!;
      const ivddAc = acPlot.series[acNames.indexOf('i(vdd)')]!;
      expect(idAc.kind).toBe('complex');
      expect(ivddAc.kind).toBe('complex');
      if (idAc.kind === 'complex' && ivddAc.kind === 'complex') {
        expect(idAc.re[0]!).toBeCloseTo(-ivddAc.re[0]!, 9);
        expect(idAc.im[0]!).toBeCloseTo(-ivddAc.im[0]!, 9);
      }
    }
  });

  it('behavioral AD handles pow/^ edge cases, clamp zero-derivatives, and NaN propagation', async () => {
    const { compileBehavioralExpr, evalBehavioralDual } = await import('../src/core/native/behavioral.js');
    const evalOne = (exprStr: string, v: number) => {
      const expr = compileBehavioralExpr(exprStr);
      const grad = new Float64Array(expr.vars.length);
      const val = evalBehavioralDual(expr, new Float64Array([v]), grad);
      return { val, d0: grad[0] ?? 0 };
    };

    // Negative base with integer exponents: pow and ^ must agree on sign of da.
    const pNegOdd = evalOne('pow(v(x), 3)', -2);
    expect(pNegOdd.val).toBeCloseTo(-8, 12);
    expect(pNegOdd.d0).toBeCloseTo(12, 12);
    const cNegOdd = evalOne('v(x)^3', -2);
    expect(cNegOdd.val).toBeCloseTo(-8, 12);
    expect(cNegOdd.d0).toBeCloseTo(12, 12);

    const pNegEven = evalOne('pow(v(x), 2)', -2);
    expect(pNegEven.val).toBeCloseTo(4, 12);
    expect(pNegEven.d0).toBeCloseTo(-4, 12);

    // Zero base: 0^1 has derivative 1; 0^2 has derivative 0; 0^-1 stays non-finite with finite da=0.
    const pZeroOne = evalOne('pow(v(x), 1)', 0);
    expect(pZeroOne.val).toBe(0);
    expect(pZeroOne.d0).toBe(1);
    const cZeroOne = evalOne('v(x)^1', 0);
    expect(cZeroOne.val).toBe(0);
    expect(cZeroOne.d0).toBe(1);

    const pZeroNeg = evalOne('pow(v(x), -1)', 0);
    expect(pZeroNeg.val).toBe(Infinity);
    expect(pZeroNeg.d0).toBe(0);

    const pNegFrac = evalOne('pow(v(x), 0.5)', -2);
    expect(Number.isNaN(pNegFrac.val)).toBe(true);
    expect(pNegFrac.d0).toBe(0);

    // Clamped log/log10/sqrt and division by 0 must produce zero derivative (no 1e30/1e60 blowup).
    expect(evalOne('log(v(x))', -5).d0).toBe(0);
    expect(evalOne('log10(v(x))', 0).d0).toBe(0);
    expect(evalOne('sqrt(v(x))', -1).d0).toBe(0);
    expect(evalOne('1 / v(x)', 0).d0).toBe(0);

    // NaN must propagate through uramp/sgn/u instead of silently returning 0.
    expect(Number.isNaN(evalOne('uramp(pow(v(x), 0.5))', -2).val)).toBe(true);
    expect(Number.isNaN(evalOne('sgn(pow(v(x), 0.5))', -2).val)).toBe(true);
    expect(Number.isNaN(evalOne('u(pow(v(x), 0.5))', -2).val)).toBe(true);
  });
});
