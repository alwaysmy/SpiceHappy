/**
 * A2 / Round 4: unsupported native model/instance parameters are fail-closed by
 * default. Only the explicit offline diagnostics switch
 * (`allowUnsupportedModelParams` / CLI `--allow-unsupported-model-params`)
 * downgrades them to warnings that are marked non-deliverable.
 */
import { describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseNativeNetlist } from '../src/core/native/netlist.js';
import { runNativeAnalysis } from '../src/core/native/analyze.js';
import { simCommand } from '../src/cli/sim.js';
import { buildSimRequest } from '../src/mcp/tools.js';
import { startServer } from '../src/server/server.js';

const D_CJO = `* cjo fail-closed
V1 in 0 5
R1 in d 1k
D1 d 0 DM
.model DM D(Is=1e-14 N=1 CJSW=100p)
.op
.end
`;

const D_OK = `* supported params only
V1 in 0 5
R1 in d 1k
D1 d 0 DM
.model DM D(Is=1e-14 N=1 BV=5.1 IBV=0.05)
.op
.end
`;

function decode(text: string): string {
  return text;
}
void decode;

describe('native model-parameter support matrix (fail-closed default)', () => {
  it('rejects unsupported diode dynamic params with model/param/impact/next-step in the message', () => {
    let message = '';
    try {
      parseNativeNetlist(D_CJO);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/unsupported model\/instance parameters/);
    expect(message).toMatch(/model dm \(d\): cjsw/);
    expect(message).toMatch(/charge|capacitance|transit/i);
    expect(message).toMatch(/LTspice\/ngspice/);
    expect(message).toMatch(/allowUnsupportedModelParams=true/);
  });

  it('rejects unsupported Q params (IRB/RBM) and MOS params (RD/RSH)', () => {
    expect(() =>
      parseNativeNetlist('* q irb\nV1 c 0 5\nRb c b 1meg\nRc c out 1k\nQ1 out b 0 QN\n.model QN NPN(Is=1e-14 Bf=100 IRB=10m RBM=5)\n.op\n.end\n'),
    ).toThrow(/model qn \(npn\): irb, rbm/);
    expect(() =>
      parseNativeNetlist('* m rd\nV1 d 0 5\nVg g 0 2\nM1 d g 0 0 MN\n.model MN NMOS(Vto=1 Kp=1m RD=10 RSH=2)\n.op\n.end\n'),
    ).toThrow(/model mn \(nmos\): rd, rsh/);
  });

  it('rejects instance TEMP/area/m and unsupported model types', () => {
    expect(() =>
      parseNativeNetlist('* inst\nV1 in 0 5\nR1 in d 1k\nD1 d 0 DM TEMP=100 m=2\n.model DM D(Is=1e-14 N=1)\n.op\n.end\n'),
    ).toThrow(/element d1: m, temp/i);
    expect(() =>
      parseNativeNetlist('* inst area\nV1 in 0 5\nR1 in d 1k\nD1 d 0 DM area=2\n.model DM D(Is=1e-14 N=1)\n.op\n.end\n'),
    ).toThrow(/element d1: area/i);
    expect(() =>
      parseNativeNetlist('* unknown type\nV1 a 0 1\n.model U1M BOGUS_DEV\nD1 a 0 DM\n.model DM D(Is=1e-14 N=1)\n.op\n.end\n'),
    ).toThrow(/model u1m \(bogus_dev\): model type 'bogus_dev' is not implemented/);
  });

  it('names the analysis type in the runtime error (defense in depth)', () => {
    const parsed = parseNativeNetlist(D_CJO, { allowUnsupportedModelParams: true });
    expect(() => runNativeAnalysis(D_CJO, '.tran 1u 1m')).toThrow(/cannot run \.tran with unsupported model\/instance parameters/);
    void parsed;
  });

  it('accepts the documented whitelist and legacy implicit family models (no .model card)', () => {
    const d = parseNativeNetlist(D_OK);
    expect(d.warnings).toEqual([]);
    expect(d.modelParamIssues).toEqual([]);
    const q = parseNativeNetlist('* implicit Q\nV1 5 0 5\nRb 5 b 1meg\nRc 5 c 1k\nQ1 c b 0 NPN Is=1e-14 Bf=100\n.op\n.end\n');
    expect(q.modelParamIssues).toEqual([]);
    const m = parseNativeNetlist('* implicit M\nVdd 5 0 5\nVg g 0 2\nRd 5 d 1k\nM1 d g 0 0 Vto=1 Kp=1m\n.op\n.end\n');
    expect(m.modelParamIssues).toEqual([]);
  });

  it('offline override downgrades to warnings and marks results NON-DELIVERABLE', () => {
    const parsed = parseNativeNetlist(D_CJO, { allowUnsupportedModelParams: true });
    expect(parsed.warnings.join('\n')).toMatch(/NON-DELIVERABLE:.*model dm \(d\): cjsw/);
    expect(parsed.warnings.join('\n')).toMatch(/benchmarks, regression and release paths must run with fail-closed defaults/);
    // The runtime entry keeps the same non-deliverable warning for the run.
    const run = runNativeAnalysis(D_CJO, '.op', { allowUnsupportedModelParams: true });
    expect(run.warnings.join('\n')).toMatch(/NON-DELIVERABLE/);
    expect(run.raw.plots.length).toBeGreaterThan(0);
  });

  it('annotation-only parameters (VCEO/ICRATING) warn but do not fail, while KF/AF are supported for .noise', () => {
    const parsedAnnot = parseNativeNetlist(
      '* annotation\nV1 in 0 5\nR1 in c 1k\nQ1 c in 0 QM\n.model QM NPN(Is=1e-14 Bf=100 Vceo=40 Icrating=200m)\n.op\n.end\n',
    );
    expect(parsedAnnot.warnings.join('\n')).toMatch(/annotation-only model parameter.*icrating, vceo/i);
    const parsedNoise = parseNativeNetlist(
      '* noise params\nV1 in 0 5\nR1 in d 1k\nD1 d 0 DM\n.model DM D(Is=1e-14 N=1 KF=1e-12 AF=1)\n.op\n.end\n',
    );
    expect(parsedNoise.warnings).toEqual([]);
    expect(() => runNativeAnalysis('* noise params\nV1 in 0 5\nR1 in d 1k\nD1 d 0 DM\n.model DM D(Is=1e-14 N=1 KF=1e-12 AF=1)\n.op\n.end\n', '.op')).not.toThrow();
  });

  it('temperature parameters (TNOM/XTI/EG/XTB) are supported without annotation warnings', () => {
    const parsed = parseNativeNetlist(
      '* temp params\nV1 in 0 5\nR1 in d 1k\nD1 d 0 DM\n.model DM D(Is=1e-14 N=1 TNOM=27 XTI=3 EG=1.11)\n.op\n.end\n',
    );
    expect(parsed.warnings).toHaveLength(0);
  });
});

describe('offline switch plumbing (CLI / HTTP / MCP)', () => {
  it('CLI sim accepts --allow-unsupported-model-params and marks the result non-deliverable', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sh-native-params-'));
    const netlist = path.join(dir, 'cjo.cir');
    await writeFile(netlist, D_CJO, 'utf8');
    try {
      const previousExitCode = process.exitCode;
      try {
        const result = await simCommand(netlist, { solver: 'native', json: true, allowUnsupportedModelParams: true });
        expect(result.status).toBe('ok');
        expect(result.warnings.join('\n')).toMatch(/NON-DELIVERABLE: allowUnsupportedModelParams=true/);
        expect(result.runs.every((run) => run.ok)).toBe(true);
      } finally {
        process.exitCode = previousExitCode;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('HTTP POST /sim rejects unsupported params by default, supports the explicit override, and validates nativeOptions shape', async () => {
    const server = await startServer({ port: '0' });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const request = (extra: Record<string, unknown>): RequestInit => ({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ circuit: { kind: 'netlist-text', text: D_CJO }, solvers: ['native'], ...extra }),
      });
      const strict = await fetch(`${base}/sim`, request({}));
      expect(strict.status).toBe(200);
      const strictBody = (await strict.json()) as { status: string; runs: Array<{ ok: boolean; error?: string }> };
      expect(strictBody.status).not.toBe('ok');
      expect(strictBody.runs[0]?.ok).toBe(false);
      expect(JSON.stringify(strictBody.runs[0]?.error)).toMatch(/unsupported model\/instance parameters/);

      const override = await fetch(`${base}/sim`, request({ nativeOptions: { allowUnsupportedModelParams: true } }));
      expect(override.status).toBe(200);
      const overrideBody = (await override.json()) as { status: string; warnings: string[] };
      expect(overrideBody.status).toBe('ok');
      expect(overrideBody.warnings.join('\n')).toMatch(/NON-DELIVERABLE/);

      const invalid = await fetch(`${base}/sim`, request({ nativeOptions: { unknownFlag: true } }));
      expect(invalid.status).toBe(400);
      expect(JSON.stringify(await invalid.json())).toMatch(/nativeOptions/);
    } finally {
      await server.close();
    }
  }, 60_000);

  it('MCP sim_run args carry the offline switch into the SimRequest', () => {
    const withOverride = buildSimRequest({
      circuit: { text: D_CJO },
      solvers: ['native'],
      allowUnsupportedModelParams: true,
    });
    expect(withOverride.nativeOptions).toEqual({ allowUnsupportedModelParams: true });
    const without = buildSimRequest({ circuit: { text: D_CJO }, solvers: ['native'] });
    expect(without.nativeOptions).toBeUndefined();
  });
});
