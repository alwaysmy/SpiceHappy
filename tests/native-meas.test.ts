/**
 * native `.meas` evaluation (prototype) — regression suite.
 *
 * Contract:
 *  - tran/ac common subset (MAX/MIN/AVG/RMS/FINAL/WHEN/FIND/TRIG-TARG + CROSS/LAST)
 *    produces scalar measurements with the SAME names/values as the external
 *    solvers' log parsing (reusing the existing measurement/metrics semantics);
 *  - `simulate()` surfaces native `.meas` results in `SimResult.measurements`
 *    (source = inline-meas / external-meas), so CLI/MCP/HTTP get them for free;
 *  - unsupported syntax fails closed (throws with an actionable message);
 *  - a valid measure whose event is absent becomes a visible warning and is
 *    omitted, never a silently missing or bogus value.
 */
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runNativeAnalysis } from '../src/core/native/analyze.js';
import { parseNativeNetlist } from '../src/core/native/netlist.js';
import { simulate } from '../src/core/sim/execute.js';
import { SOLVERS } from '../src/solvers/registry.js';
import type { SpiceHappyConfig } from '../src/config.js';

const TAU = 1e-3; // RC 1k * 1u
const VFINAL = 5 * (1 - Math.exp(-5)); // RC charge at 5 tau

const RC_TRAN = `* rc charging .meas
V1 in 0 DC 5
R1 in out 1k
C1 out 0 1u
.tran 10u 5m UIC
.meas tran vfinal FINAL v(out)
.meas tran vmax MAX v(out)
.meas tran vmin MIN v(out) FROM=1m TO=5m
.meas tran vavg AVG v(out)
.meas tran vrms RMS v(out)
.meas tran t10 WHEN v(out)=0.5
.meas tran t90 WHEN v(out)=4.5
.meas tran trise TRIG v(out)=0.5 RISE=1 TARG v(out)=4.5 RISE=1
.meas tran vat FIND v(out) AT=1m
.meas tran vcross FIND v(out) WHEN v(out)=2.5
`;

const RC_AC = `* rc lowpass .meas
V1 in 0 AC 1
R1 in out 1k
C1 out 0 1u
.ac dec 20 1 1meg
.meas ac f3db WHEN mag(v(out))=0.7079
.meas ac f3db_db WHEN vdb(out)=-3
.meas ac gain_dc FIND mag(v(out)) AT=1
.meas ac phase_bw FIND vp(out) AT=159.1549
`;

function measureMap(result: ReturnType<typeof runNativeAnalysis>): Map<string, number> {
  return new Map(result.measurements.map((m) => [m.name, m.value]));
}

function relDiff(a: number, b: number): number {
  return Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b), 1e-30);
}

describe('native .meas: netlist parsing', () => {
  it('collects .meas/.measure cards instead of ignoring them', () => {
    const nl = parseNativeNetlist('V1 in 0 5\nR1 in 0 1k\n.meas tran vout FINAL v(in)\n.measure ac x WHEN mag(v(in))=1\n');
    expect(nl.meas).toEqual(['.meas tran vout FINAL v(in)', '.measure ac x WHEN mag(v(in))=1']);
    expect(nl.warnings.some((w) => /does not evaluate .meas/.test(w))).toBe(false);
  });
});

describe('native .meas: transient (RC charging)', () => {
  const result = runNativeAnalysis(RC_TRAN, '.tran 10u 5m UIC');
  const metrics = result.metrics.plots[0]!.variables['v(out)'];
  if (metrics?.kind !== 'tran') throw new Error('missing tran metrics');
  const m = measureMap(result);

  it('FINAL / MAX / MIN match the plot metrics', () => {
    expect(m.get('vfinal')).toBeCloseTo(metrics.final, 12);
    expect(m.get('vmax')).toBeCloseTo(metrics.max, 12);
    // MIN over [1ms, 5ms] = value at the 1 tau window start
    expect(m.get('vmin')).toBeCloseTo(5 * (1 - Math.exp(-1)), 2);
    expect(m.get('vmin')).toBeCloseTo(3.1605266, 4);
  });

  it('AVG / RMS are time-weighted exactly like metrics.mean/rms (same semantics)', () => {
    expect(m.get('vavg')).toBeCloseTo(metrics.mean, 12);
    expect(m.get('vrms')).toBeCloseTo(metrics.rms, 12);
    // and the analytic reference agrees to <0.1%
    expect(m.get('vavg')).toBeCloseTo(5 * (1 - 0.2 * (1 - Math.exp(-5))), 2);
  });

  it('WHEN returns interpolated crossing times (10% / 90% of 5 V)', () => {
    expect(m.get('t10')).toBeCloseTo(TAU * Math.log(5 / 4.5), 3); // 0.10536 ms
    expect(m.get('t90')).toBeCloseTo(TAU * Math.log(10), 3); // 2.30259 ms
    expect(m.get('t10')!).toBeGreaterThan(0);
    expect(m.get('t90')!).toBeGreaterThan(m.get('t10')!);
  });

  it('TRIG/TARG returns the 10–90% rise time (analytic 2.1972 tau)', () => {
    expect(m.get('trise')).toBeCloseTo(2.1972246e-3, 5);
    expect(m.get('trise')).toBeCloseTo(m.get('t90')! - m.get('t10')!, 12);
    expect(m.get('trise')).toBeCloseTo(metrics.riseTime1090!, 2);
  });

  it('FIND AT / FIND WHEN sample the waveform on the axis', () => {
    expect(m.get('vat')).toBeCloseTo(3.1605266, 4); // v(1 ms) = 5(1-e^-1)
    expect(m.get('vcross')).toBeCloseTo(2.5, 3); // value at the v(out)=2.5 crossing
  });

  it('keeps the normal metrics payload unchanged', () => {
    expect(result.metrics.plots).toHaveLength(1);
    expect(result.metrics.plots[0]!.kind).toBe('tran');
  });
});

describe('native .meas: AC (RC lowpass)', () => {
  const result = runNativeAnalysis(RC_AC, '.ac dec 20 1 1meg');
  const metrics = result.metrics.plots[0]!.variables['v(out)'];
  if (metrics?.kind !== 'ac') throw new Error('missing ac metrics');
  const m = measureMap(result);
  const fc = 1 / (2 * Math.PI * 1e3 * 1e-6); // 159.1549 Hz

  it('WHEN mag(v(out))=0.7079 finds the -3 dB frequency', () => {
    const f3db = m.get('f3db')!;
    expect(relDiff(f3db, fc)).toBeLessThan(0.005); // dec-20 grid interpolation
    expect(relDiff(f3db, metrics.bw3dB!)).toBeLessThan(0.001); // consistent with metrics
  });

  it('vdb() shorthand agrees with the mag() crossing', () => {
    expect(relDiff(m.get('f3db_db')!, m.get('f3db')!)).toBeLessThan(0.001);
    expect(relDiff(m.get('f3db_db')!, fc)).toBeLessThan(0.005);
  });

  it('FIND mag(v(out)) AT=1 returns the DC gain; vp() returns phase', () => {
    expect(m.get('gain_dc')).toBeCloseTo(1, 4);
    expect(m.get('phase_bw')).toBeCloseTo(-45, 1);
  });
});

describe('native .meas: CROSS / LAST modifiers', () => {
  const net = `* sine crossings
V1 in 0 SIN(0 1 1k)
R1 in 0 1k
.tran 10u 5m
.meas tran t3 WHEN v(in)=0 RISE=3
.meas tran tlast WHEN v(in)=0 CROSS=LAST
.meas tran tfall2 WHEN v(in)=0 FALL=2
`;
  const m = measureMap(runNativeAnalysis(net, '.tran 10u 5m'));

  it('RISE=n / FALL=n pick the n-th directional crossing (1 kHz sine)', () => {
    expect(m.get('t3')).toBeCloseTo(3e-3, 4); // 3rd rising crossing (t=0 is not a crossing)
    expect(m.get('tfall2')).toBeCloseTo(1.5e-3, 4); // 2nd falling crossing: 1.5 periods
  });

  it('CROSS=LAST picks the last crossing in the window', () => {
    expect(m.get('tlast')).toBeCloseTo(4.5e-3, 4); // final 5 ms sample is -2.4e-16 (< 0), not a rising crossing
    expect(m.get('tlast')!).toBeGreaterThan(m.get('t3')!);
  });
});

describe('native .meas: failure policy', () => {
  const BASE = 'V1 in 0 DC 5\nR1 in out 1k\nC1 out 0 1u\n';
  const run = (card: string, analysis = '.tran 10u 1m UIC'): unknown =>
    runNativeAnalysis(`${BASE}${card}\n`, analysis);

  it('unsupported measure type fails closed (PERIOD / PARAM)', () => {
    expect(() => run('.meas tran tper PERIOD v(out)')).toThrow(/does not support \.meas type 'PERIOD'/);
    expect(() => run('.meas tran p PARAM "x*2"')).toThrow(/does not support \.meas type 'PARAM'/);
  });

  it('unknown variable / malformed card / op-crossing fail closed', () => {
    expect(() => run('.meas tran bad MAX v(nope)')).toThrow(/unknown \.meas variable 'v\(nope\)'/);
    expect(() => run('.meas tran m')).toThrow(/malformed \.meas card/);
    expect(() => run('.meas tran t WHEN v(out)')).toThrow(/WHEN needs '<var>=<value>'/);
    expect(() => run('.meas op x WHEN v(out)=1', '.op')).toThrow(/needs a swept analysis/);
    expect(() => run('.meas tran v AVG v(out) FROM=2m TO=1m')).toThrow(/FROM=0\.002 is greater than TO=0\.001/);
  });

  it('a valid measure whose event never happens is warned about and omitted', () => {
    const result = runNativeAnalysis(`${BASE}.meas tran t WHEN v(out)=99\n`, '.tran 10u 1m UIC');
    expect(result.measurements).toEqual([]);
    expect(result.warnings.some((w) => /'t' could not be evaluated.*no crossing/.test(w))).toBe(true);
  });

  it('typed .meas for another analysis is attributed elsewhere, not evaluated here', () => {
    const result = runNativeAnalysis(`${BASE}.meas ac f3db WHEN mag(v(out))=0.7079\n`, '.tran 10u 1m UIC');
    expect(result.measurements).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it('.op supports scalar measures (no swept axis)', () => {
    const result = runNativeAnalysis(`${BASE}.meas op vout FINAL v(out)\n.meas op vmax MAX v(out)\n`, '.op');
    expect(new Map(result.measurements.map((x) => [x.name, x.value]))).toEqual(new Map([['vout', 5], ['vmax', 5]]));
  });
});

describe('native .meas: SimResult integration', () => {
  it('native measurements land in SimResult.measurements with the external shape', async () => {
    const result = await simulate({
      circuit: { kind: 'netlist-text', name: 'rc_meas.cir', text: RC_TRAN },
      solvers: ['native'],
    });
    expect(result.status).toBe('ok');
    const measured = result.measurements.filter((m) => m.solver === 'native');
    expect(measured.length).toBeGreaterThanOrEqual(8);
    const byName = new Map(measured.map((m) => [m.name, m]));
    expect(byName.get('vfinal')?.source).toBe('inline-meas');
    expect(byName.get('vfinal')?.analysisId).toBe('tran#1');
    expect(byName.get('vfinal')?.value).toBeCloseTo(VFINAL, 4);
    expect(byName.get('t10')?.value).toBeCloseTo(TAU * Math.log(5 / 4.5), 3);
  });

  it('externally appended .meas (--meas) is classified as external-meas', async () => {
    const text = '* rc\nV1 in 0 DC 5\nR1 in out 1k\nC1 out 0 1u\n.tran 10u 5m UIC\n';
    const result = await simulate({
      circuit: { kind: 'netlist-text', name: 'rc_meas.cir', text },
      solvers: ['native'],
      measures: ['.meas tran vat FIND v(out) AT=5m'],
    });
    expect(result.status).toBe('ok');
    const m = result.measurements.find((x) => x.solver === 'native' && x.name === 'vat');
    expect(m?.source).toBe('external-meas');
    expect(m?.value).toBeCloseTo(VFINAL, 4);
  });

  it('clips INTEG/AVG/RMS exactly at non-grid FROM/TO boundaries (including sub-interval windows)', async () => {
    const { evaluateNativeMeasCards } = await import('../src/core/native/meas.js');
    // Linear ramp v(x) = 2*t on coarse grid t = [0, 1, 2]
    const plot = {
      title: 'synthetic',
      date: '',
      plotName: 'Transient Analysis',
      flags: ['real'],
      nVariables: 2,
      nPoints: 3,
      variables: [
        { index: 0, name: 'time', type: 'time' },
        { index: 1, name: 'v(x)', type: 'voltage' },
      ],
      series: [
        { kind: 'real' as const, data: new Float64Array([0, 1, 2]) },
        { kind: 'real' as const, data: new Float64Array([0, 2, 4]) },
      ],
    };
    const warnings: string[] = [];
    const res = evaluateNativeMeasCards(
      [
        '.meas tran i_sub INTEG v(x) FROM=0.25 TO=0.75',
        '.meas tran a_sub AVG v(x) FROM=0.25 TO=0.75',
        '.meas tran i_span INTEG v(x) FROM=0.5 TO=1.5',
        '.meas tran r_sub RMS v(x) FROM=0.25 TO=0.75',
      ],
      plot,
      'tran',
      warnings,
    );
    expect(warnings).toEqual([]);
    const byName = new Map(res.map((r) => [r.name, r.value]));
    // On [0.25, 0.75], v goes 0.5 -> 1.5, dt = 0.5 => INTEG = 0.5, AVG = 1.0
    expect(byName.get('i_sub')).toBeCloseTo(0.5, 12);
    expect(byName.get('a_sub')).toBeCloseTo(1.0, 12);
    // On [0.5, 1.5], v goes 1.0 -> 3.0, dt = 1.0 => INTEG = 2.0
    expect(byName.get('i_span')).toBeCloseTo(2.0, 12);
    // Trapezoid of endpoint squares on [0.25, 0.75]: sqrt((0.5^2 + 1.5^2)/2) = sqrt(1.25)
    expect(byName.get('r_sub')).toBeCloseTo(Math.sqrt(1.25), 12);
  });

  it('DERIV uses 3-point non-uniform quadratic accuracy at interior nodes and handles tail-tolerance boundary', async () => {
    const { evaluateNativeMeasCards } = await import('../src/core/native/meas.js');
    // Non-uniform quadratic v(x) = t^2 on t = [0, 1, 3, 4]
    const plot = {
      title: 'synthetic',
      date: '',
      plotName: 'Transient Analysis',
      flags: ['real'],
      nVariables: 2,
      nPoints: 4,
      variables: [
        { index: 0, name: 'time', type: 'time' },
        { index: 1, name: 'v(x)', type: 'voltage' },
      ],
      series: [
        { kind: 'real' as const, data: new Float64Array([0, 1, 3, 4]) },
        { kind: 'real' as const, data: new Float64Array([0, 1, 9, 16]) },
      ],
    };
    const warnings: string[] = [];
    const res = evaluateNativeMeasCards(
      [
        '.meas tran d_int1 DERIV v(x) AT=1',
        '.meas tran d_int3 DERIV v(x) AT=3',
        '.meas tran d_tail DERIV v(x) AT=4.000000000001',
      ],
      plot,
      'tran',
      warnings,
    );
    expect(warnings).toEqual([]);
    const byName = new Map(res.map((r) => [r.name, r.value]));
    // Exact derivative of t^2 at t=1 is 2, at t=3 is 6
    expect(byName.get('d_int1')).toBeCloseTo(2, 12);
    expect(byName.get('d_int3')).toBeCloseTo(6, 12);
    // Tail tolerance: must return end segment slope (16 - 9)/(4 - 3) = 7, NOT start slope 1
    expect(byName.get('d_tail')).toBeCloseTo(7, 12);
  });
});

const ngspiceInfo = await SOLVERS.ngspice.detect({} as SpiceHappyConfig);
const realDescribe = ngspiceInfo.available && ngspiceInfo.exePath ? describe : describe.skip;

const CROSSCHECK_TRAN = `* rc tran cross-check
V1 in 0 DC 5
R1 in out 1k
C1 out 0 1u
.tran 10u 5m UIC
.meas tran vmax MAX v(out)
.meas tran vat FIND v(out) AT=5m
.meas tran vavg AVG v(out)
.meas tran t10 WHEN v(out)=0.5
`;

const CROSSCHECK_AC = `* rc ac cross-check
V1 in 0 AC 1
R1 in out 1k
C1 out 0 1u
.ac dec 20 1 1meg
.meas ac f3db WHEN mag(v(out))=0.7079
.meas ac gain_dc FIND mag(v(out)) AT=1
`;

realDescribe('native .meas ↔ ngspice cross-check (real ngspice)', () => {
  async function measurementsBySolver(text: string): Promise<Map<string, Map<string, number>>> {
    const result = await simulate({
      circuit: { kind: 'netlist-text', name: 'meas_cross.cir', text },
      solvers: ['native', 'ngspice'],
    });
    expect(result.status).toBe('ok');
    const out = new Map<string, Map<string, number>>();
    for (const solver of ['native', 'ngspice']) {
      out.set(solver, new Map(result.measurements.filter((m) => m.solver === solver).map((m) => [m.name, m.value])));
    }
    return out;
  }

  it('tran measures agree between the native engine and ngspice', async () => {
    const bySolver = await measurementsBySolver(CROSSCHECK_TRAN);
    const native = bySolver.get('native')!;
    const ngspice = bySolver.get('ngspice')!;
    for (const name of ['vmax', 'vat', 'vavg', 't10']) {
      expect(native.has(name), `native missing ${name}`).toBe(true);
      expect(ngspice.has(name), `ngspice missing ${name}`).toBe(true);
    }
    expect(relDiff(native.get('vmax')!, ngspice.get('vmax')!)).toBeLessThan(1e-3);
    expect(relDiff(native.get('vat')!, ngspice.get('vat')!)).toBeLessThan(1e-3);
    expect(relDiff(native.get('vavg')!, ngspice.get('vavg')!)).toBeLessThan(0.01);
    expect(relDiff(native.get('t10')!, ngspice.get('t10')!)).toBeLessThan(0.02);
  }, 60_000);

  it('AC measures agree between the native engine and ngspice', async () => {
    const bySolver = await measurementsBySolver(CROSSCHECK_AC);
    const native = bySolver.get('native')!;
    const ngspice = bySolver.get('ngspice')!;
    expect(relDiff(native.get('f3db')!, ngspice.get('f3db')!)).toBeLessThan(0.005);
    expect(relDiff(native.get('gain_dc')!, ngspice.get('gain_dc')!)).toBeLessThan(1e-3);
  }, 60_000);
});
