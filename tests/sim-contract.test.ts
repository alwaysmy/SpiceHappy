import { describe, expect, it } from 'vitest';
import { rm } from 'node:fs/promises';
import { planSimulation } from '../src/core/sim/split.js';
import { simulate } from '../src/core/sim/execute.js';
import { NATIVE_CAPABILITIES } from '../src/core/native/analyze.js';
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
      circuit: { kind: 'netlist-text', text: 'V1 in 0 1\nR1 in 0 1k\n.noise V(out) V1 dec 10 1 1meg\n.end\n' },
      solvers: ['native'],
    });
    expect(result.status).toBe('fail');
    expect(result.runs[0]!.error).toMatch(/does not support \.noise/);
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
});
