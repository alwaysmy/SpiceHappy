/**
 * Native nonlinear AC (v0.13): D/Q/M are linearized at the DC operating point.
 *
 * The native device models still have no charge/capacitance parameters, so only
 * the low-frequency small-signal gain (resistive gm/gds terms) is validated here;
 * high-frequency roll-off requires device parasitics and stays out of scope.
 */
import { describe, expect, it } from 'vitest';
import { simulate } from '../src/core/sim/execute.js';
import { SOLVERS } from '../src/solvers/registry.js';
import type { SpiceHappyConfig } from '../src/config.js';

const DIODE_AC = `* diode small-signal AC
V1 in 0 DC 1 AC 1
R1 in out 1k
D1 out 0 DM
.model DM D(Is=1e-14 N=1)
.ac dec 10 1 1k
.end
`;

const BJT_AC = `* BJT common-emitter AC
Vcc vcc 0 12
Vin b 0 DC 1.2 AC 1
R1 vcc b 100k
Rc vcc c 4.7k
Re e 0 1k
Q1 c b e QN
.model QN NPN(Is=1e-14 Bf=100)
.ac dec 10 10 1k
.end
`;

const MOS_AC = `* MOS inverter AC
Vdd vdd 0 5
Vin g 0 DC 1.5 AC 1
Rd vdd d 10k
M1 d g 0 0 MN
.model MN NMOS(Vto=1 Kp=1m Lambda=0.02)
.ac dec 10 10 1k
.end
`;

function gainDb(result: Awaited<ReturnType<typeof simulate>>, variable: string): number {
  const run = result.runs.find((r) => r.solver === 'native')!;
  const plot = run.metrics!.plots[0]!;
  const value = plot.variables[variable]! as { dcGainDb?: number };
  return value.dcGainDb!;
}

const ngspiceInfo = await SOLVERS.ngspice.detect({} as SpiceHappyConfig);
const realDescribe = ngspiceInfo.available && ngspiceInfo.exePath ? describe : describe.skip;

describe('native nonlinear AC', () => {
  it('diode is linearized at its DC operating point (analytic check)', async () => {
    const result = await simulate({
      circuit: { kind: 'netlist-text', name: 'diode_ac.cir', text: DIODE_AC },
      solvers: ['native'],
      analyses: ['.ac dec 10 1 1k'],
    });
    expect(result.status).toBe('ok');
    const nativeGain = gainDb(result, 'v(out)');
    // Independently solve the DC operating point and derive gd, then the
    // small-signal divider gain = 1/(1 + R*gd).
    const op = await simulate({
      circuit: { kind: 'netlist-text', name: 'diode_op.cir', text: DIODE_AC.replace('.ac dec 10 1 1k', '.op') },
      solvers: ['native'],
      analyses: ['.op'],
    });
    const vd = (op.runs[0]!.metrics!.plots[0]!.variables['v(out)']! as { final: number }).final;
    const vt = (1.380649e-23 / 1.602176634e-19) * 300.15;
    const gd = (1e-14 / vt) * Math.exp(vd / vt);
    const expected = 20 * Math.log10(1 / (1 + 1000 * gd));
    expect(Math.abs(nativeGain - expected)).toBeLessThan(0.05);
  });

  realDescribe('native ↔ ngspice low-frequency gain', () => {
    it('BJT common-emitter AC matches ngspice', async () => {
      const result = await simulate({
        circuit: { kind: 'netlist-text', name: 'bjt_ac.cir', text: BJT_AC },
        solvers: ['native', 'ngspice'],
        analyses: ['.ac dec 10 10 1k'],
      });
      expect(result.status).toBe('ok');
      const native = result.runs.find((r) => r.solver === 'native')!;
      const ng = result.runs.find((r) => r.solver === 'ngspice')!;
      expect(native.ok).toBe(true);
      expect(ng.ok).toBe(true);
      const nativeGain = (native.metrics!.plots[0]!.variables['v(c)']! as { dcGainDb: number }).dcGainDb;
      const ngGain = (ng.metrics!.plots[0]!.variables['v(c)']! as { dcGainDb: number }).dcGainDb;
      expect(Math.abs(nativeGain - ngGain)).toBeLessThan(0.05);
    }, 60_000);

    it('MOS inverter AC matches ngspice', async () => {
      const result = await simulate({
        circuit: { kind: 'netlist-text', name: 'mos_ac.cir', text: MOS_AC },
        solvers: ['native', 'ngspice'],
        analyses: ['.ac dec 10 10 1k'],
      });
      expect(result.status).toBe('ok');
      const native = result.runs.find((r) => r.solver === 'native')!;
      const ng = result.runs.find((r) => r.solver === 'ngspice')!;
      expect(native.ok).toBe(true);
      expect(ng.ok).toBe(true);
      const nativeGain = (native.metrics!.plots[0]!.variables['v(d)']! as { dcGainDb: number }).dcGainDb;
      const ngGain = (ng.metrics!.plots[0]!.variables['v(d)']! as { dcGainDb: number }).dcGainDb;
      expect(Math.abs(nativeGain - ngGain)).toBeLessThan(0.05);
    }, 60_000);
  });
});
