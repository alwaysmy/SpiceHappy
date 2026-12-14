import { describe, expect, it } from 'vitest';
import { NativeCircuit } from '../src/core/native/circuit.js';
import { parseNativeNetlist } from '../src/core/native/netlist.js';
import { runNativeAnalysisOn } from '../src/core/native/analyze.js';

function circuit(text: string): NativeCircuit {
  return new NativeCircuit(parseNativeNetlist(text));
}

const ZENER = '* zener clamp\nV1 in 0 10\nR1 in out 1k\nD1 0 out DZ\n.model DZ D(Is=1e-14 N=1 BV=5.1 IBV=0.05)\n';
const REFERENCE_V = 5.0402348; // LTspice 24.1.3 / ngspice-46 for this netlist

describe('native zener / diode breakdown', () => {
  it('DC operating point matches the external reference', () => {
    const c = circuit(`${ZENER}.op\n.end\n`);
    const { voltages } = c.solveDc();
    expect(voltages['out']! / REFERENCE_V - 1).toBeLessThan(1e-4);
    c.dispose();
  });

  it('DC sweep starting at 0 V converges and reaches breakdown', () => {
    const c = circuit(`${ZENER}.dc V1 0 10 0.1\n.end\n`);
    const { voltages } = c.solveDc({ name: 'V1', value: 10 });
    expect(voltages['out']! / REFERENCE_V - 1).toBeLessThan(1e-4);
    c.dispose();
  });

  it('transient starts from the DC operating point and does not fail at the knee', () => {
    const c = circuit(`${ZENER}.tran 10u 1m\n.end\n`);
    const result = c.solveTran(1e-5, 1e-3, 'trap');
    const out = result.voltages['out']!;
    const last = out[out.length - 1]!;
    expect(last / REFERENCE_V - 1).toBeLessThan(1e-4);
    c.dispose();
  });

  it('uses SPICE default IBV=1e-3 when IBV is omitted (not IS)', () => {
    const c = circuit('* ibv default\nV1 in 0 10\nR1 in out 1k\nD1 0 out DZ\n.model DZ D(Is=1e-14 N=1 BV=5.1)\n.op\n.end\n');
    const { voltages } = c.solveDc();
    // ngspice-46 with the same netlist: 5.14089 V; the old IS fallback gave 5.79 V.
    expect(voltages['out']! / 5.14089 - 1).toBeLessThan(2e-4);
    c.dispose();
  });

  it('models SPICE3 .temp thermal scaling (diode CTAT ~ -2 mV/C)', () => {
    const net27 = '* temp\nV1 in 0 5\nR1 in d 1k\nD1 d 0 DM\n.model DM D(Is=1e-14 N=1)\n.temp 27\n.op\n.end\n';
    const net100 = '* temp\nV1 in 0 5\nR1 in d 1k\nD1 d 0 DM\n.model DM D(Is=1e-14 N=1)\n.temp 100\n.op\n.end\n';
    const op27 = runNativeAnalysisOn(parseNativeNetlist(net27), '.op');
    const op100 = runNativeAnalysisOn(parseNativeNetlist(net100), '.op');
    const idx27 = op27.raw.plots[0]!.variables.findIndex((v) => v.name.toLowerCase() === 'v(d)');
    const idx100 = op100.raw.plots[0]!.variables.findIndex((v) => v.name.toLowerCase() === 'v(d)');
    const vd27 = op27.raw.plots[0]!.series[idx27]!.data[0]!;
    const vd100 = op100.raw.plots[0]!.series[idx100]!.data[0]!;
    // At +73 C above 27 C, silicon diode Vf drops ~140-160 mV
    expect(vd27 - vd100).toBeGreaterThan(0.12);
    expect(vd27 - vd100).toBeLessThan(0.18);
  });

  it('models diode RS/CJO/TT natively and fails closed for unsupported diode params (IKF/CJSW)', () => {
    const OK_NET = '* rs cjo tt\nV1 in 0 5\nR1 in d 1k\nD1 d 0 DM\n.model DM D(Is=1e-14 N=1 RS=100 CJO=100p TT=100n)\n.op\n.end\n';
    const okNl = parseNativeNetlist(OK_NET);
    expect(okNl.modelParamIssues).toEqual([]);
    const okOp = runNativeAnalysisOn(okNl, '.op');
    const vdIdx = okOp.raw.plots[0]!.variables.findIndex((v) => v.name.toLowerCase() === 'v(d)');
    // With RS=100 ohm and ~4mA forward current, v(d) increases by ~0.4V over ideal junction (~0.69V -> ~1.08V)
    expect(okOp.raw.plots[0]!.series[vdIdx]!.data[0]!).toBeGreaterThan(1.0);

    const BAD_NET = '* unsupported\nV1 in 0 5\nR1 in d 1k\nD1 d 0 DM\n.model DM D(Is=1e-14 N=1 CJSW=100p IKF=10m)\n.op\n.end\n';
    expect(() => parseNativeNetlist(BAD_NET)).toThrow(/unsupported model\/instance parameters/);
    expect(() => parseNativeNetlist(BAD_NET)).toThrow(/model dm \(d\): cjsw, ikf/i);
    expect(() => parseNativeNetlist(BAD_NET)).toThrow(/LTspice\/ngspice/);
    const nl = parseNativeNetlist(BAD_NET, { allowUnsupportedModelParams: true });
    expect(nl.warnings.join('\n')).toMatch(/NON-DELIVERABLE:.*cjsw, ikf/i);
    const lenient = parseNativeNetlist(BAD_NET, { allowUnsupportedModelParams: true });
    expect(() => runNativeAnalysisOn(lenient, '.op')).toThrow(/cannot run \.op with unsupported model\/instance parameters/);
  });

  it('models NPN VAF natively and fails closed for unsupported BJT params (IKF/RB)', () => {
    const OK_NET = '* npn vaf\nV1 c 0 5\nRb c b 1meg\nRc c out 1k\nQ1 out b 0 QN\n.model QN NPN(Is=1e-14 Bf=100 VAF=50)\n.op\n.end\n';
    expect(() => parseNativeNetlist(OK_NET)).not.toThrow();
    const BAD_NET = '* npn ikf\nV1 c 0 5\nRb c b 1meg\nRc c out 1k\nQ1 out b 0 QN\n.model QN NPN(Is=1e-14 Bf=100 IKF=10m RB=50)\n.op\n.end\n';
    expect(() => parseNativeNetlist(BAD_NET)).toThrow(/model qn \(npn\): ikf, rb/i);
    const nl = parseNativeNetlist(BAD_NET, { allowUnsupportedModelParams: true });
    expect(nl.warnings.join('\n')).toMatch(/NON-DELIVERABLE:.*ikf, rb/i);
  });

  it('models PNP and PMOS polarity natively with physical current direction', () => {
    const pnpRes = runNativeAnalysisOn(
      parseNativeNetlist('* pnp\nVee e 0 5\nRb b 0 100k\nRc c 0 1k\nQ1 c b e QP\n.model QP PNP(Is=1e-14 Bf=100)\n.op\n.end\n'),
      '.op',
    );
    const vcIdx = pnpRes.raw.plots[0]!.variables.findIndex((v) => v.name.toLowerCase() === 'v(c)');
    expect(pnpRes.raw.plots[0]!.series[vcIdx]!.data[0]!).toBeGreaterThan(3.0);

    const pmosRes = runNativeAnalysisOn(
      parseNativeNetlist('* pmos\nVdd s 0 5\nVg g 0 2\nRd d 0 1k\nM1 d g s s MP\n.model MP PMOS(Vto=-1 Kp=1m)\n.op\n.end\n'),
      '.op',
    );
    const vdIdx = pmosRes.raw.plots[0]!.variables.findIndex((v) => v.name.toLowerCase() === 'v(d)');
    // Vsg=3V, Vov=2V, Id_sat = 0.5*1m*4 = 2mA -> V(d) = 2V
    expect(pmosRes.raw.plots[0]!.series[vdIdx]!.data[0]!).toBeCloseTo(2.0, 2);
  });

  it('fails closed by default for instance-level TEMP/area/m parameters', () => {
    const NET = '* inst\nV1 in 0 5\nR1 in d 1k\nD1 d 0 DM TEMP=100 m=2\n.model DM D(Is=1e-14 N=1)\n.op\n.end\n';
    expect(() => parseNativeNetlist(NET)).toThrow(/element d1: (?:temp, m|m, temp)/i);
    const nl = parseNativeNetlist(NET, { allowUnsupportedModelParams: true });
    expect(nl.warnings.join('\n')).toMatch(/NON-DELIVERABLE:.*element d1: (?:temp, m|m, temp)/i);
  });

  it('fails closed when an element references an undefined model', () => {
    expect(() => parseNativeNetlist('* missing model\nV1 in 0 5\nD1 in 0 NOPE\n.op\n.end\n')).toThrow(/unknown model 'nope'/);
  });
});