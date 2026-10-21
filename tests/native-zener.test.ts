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

  it('fails closed for nonzero .temp instead of silently staying at 27 C', () => {
    expect(() => parseNativeNetlist('* temp\nV1 in 0 5\nR1 in d 1k\nD1 d 0 DM\n.model DM D(Is=1e-14 N=1)\n.temp 100\n.op\n.end\n')).toThrow(/temperature dependence/);
  });

  it('fails closed by default for unsupported diode model params (RS/CJO/TT)', () => {
    const NET = '* ignored\nV1 in 0 5\nR1 in d 1k\nD1 d 0 DM\n.model DM D(Is=1e-14 N=1 RS=10 CJO=100p TT=100n)\n.op\n.end\n';
    expect(() => parseNativeNetlist(NET)).toThrow(/unsupported model\/instance parameters/);
    expect(() => parseNativeNetlist(NET)).toThrow(/model dm \(d\): cjo, rs, tt/i);
    expect(() => parseNativeNetlist(NET)).toThrow(/LTspice\/ngspice/);
    // Offline override: warning + explicit non-deliverable marking.
    const nl = parseNativeNetlist(NET, { allowUnsupportedModelParams: true });
    expect(nl.warnings.join('\n')).toMatch(/NON-DELIVERABLE:.*cjo, rs, tt/i);
    // Runtime entry names the analysis type in the error.
    const lenient = parseNativeNetlist(NET, { allowUnsupportedModelParams: true });
    expect(() => runNativeAnalysisOn(lenient, '.op')).toThrow(/cannot run \.op with unsupported model\/instance parameters/);
  });
  it('fails closed by default for unsupported NPN model params (VAF)', () => {
    const NET = '* npn vaf\nV1 c 0 5\nRb c b 1meg\nRc c out 1k\nQ1 out b 0 QN\n.model QN NPN(Is=1e-14 Bf=100 VAF=50)\n.op\n.end\n';
    expect(() => parseNativeNetlist(NET)).toThrow(/model qn \(npn\): vaf/i);
    const nl = parseNativeNetlist(NET, { allowUnsupportedModelParams: true });
    expect(nl.warnings.join('\n')).toMatch(/NON-DELIVERABLE:.*vaf/i);
  });

  it('fails closed for PNP/PMOS polarity instead of silently using NPN/NMOS', () => {
    expect(() => parseNativeNetlist('* pnp\nV1 c 0 5\nQ1 c b 0 QP\n.model QP PNP(Is=1e-14 Bf=100)\n.op\n.end\n')).toThrow(/PNP polarity/);
    expect(() => parseNativeNetlist('* pmos\nV1 d 0 5\nM1 d g 0 0 MP\n.model MP PMOS(Vto=-1 Kp=1m)\n.op\n.end\n')).toThrow(/PMOS polarity/);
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