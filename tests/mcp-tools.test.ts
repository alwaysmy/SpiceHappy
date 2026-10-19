import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { inspectTool, simCompareTool, simRunTool, simSweepTool } from '../src/mcp/tools.js';
import { SOLVERS } from '../src/solvers/registry.js';
import type { SpiceHappyConfig } from '../src/config.js';

const RC_AC = `* rc
V1 in 0 AC 1
R1 in out 1k
C1 out 0 1u
.ac dec 10 10 1meg
.end
`;

describe('mcp tools: native', () => {
  it('sim_run defaults to the native engine and returns metrics', async () => {
    const result = await simRunTool({ circuit: { text: RC_AC, name: 'rc.cir' } });
    expect(result.status).toBe('ok');
    expect(result.runs[0]!.solver).toBe('native');
    const vout = result.runs[0]!.metrics?.plots[0]?.variables['v(out)'];
    expect(vout?.kind).toBe('ac');
  });

  it('inspect reports limits and solver availability', async () => {
    const limits = (await inspectTool({ kind: 'limits' })) as { native: { analyses: string[] } };
    expect(limits.native.analyses).toContain('.ac');
    const solvers = (await inspectTool({ kind: 'solvers' })) as { solvers: Array<{ id: string }> };
    expect(solvers.solvers.map((s) => s.id)).toContain('native');
  });

  it('rejects a circuit without path or text', async () => {
    await expect(simRunTool({ circuit: {} })).rejects.toThrow(/path.*or.*text/);
  });
});

const ng = await SOLVERS.ngspice.detect({} as SpiceHappyConfig);
const realDescribe = ng.available && ng.exePath ? describe : describe.skip;

describe('mcp tools: external', () => {
  realDescribe('ngspice available', () => {
    it('sim_compare aligns native and ngspice by analysis id', async () => {
      const result = await simCompareTool({ circuit: { text: RC_AC, name: 'rc.cir' }, solvers: ['native', 'ngspice'] });
      expect(result.status).toBe('ok');
      expect(result.comparisons?.length).toBeGreaterThan(0);
      expect(result.comparisons?.every((c) => typeof c.analysisId === 'string')).toBe(true);
    }, 60_000);

    it('sim_sweep runs the bundled sweep example', async () => {
      const netlist = path.resolve(import.meta.dirname, '..', 'examples', 'sweep', 'rc_sweep_ngspice.net');
      const result = await simSweepTool({
        netlist,
        solver: 'ngspice',
        sweeps: [{ param: 'Rval', kind: 'log', start: 1000, stop: 10000, points: 1 }],
        timeoutMs: 60_000,
      });
      expect(result.mode).toBe('external');
      expect((result.accounting as { completed: number }).completed).toBeGreaterThan(0);
    }, 60_000);
  });
});
