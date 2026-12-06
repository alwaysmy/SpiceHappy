/**
 * HTTP server 壳内校验回归（审计 2026-10-20 §2）。
 *
 * 修复前（v0.3.0 实测）：
 *  - `/compare` 对 disabled solver **静默过滤**（点 3 个实际只跑 2 个，报告无提示），
 *    与 CLI「显式报错」语义分叉；
 *  - `reference` 不校验直接 cast（'nope' 也能当参考求解器）；
 *  - `tolerances` 只 object 判定、不查字段类型/未知字段（字符串值/负数流进比对引擎）；
 *  - 所有异常统一 400 裸 `{ error }`，没有字段定位。
 *
 * 契约：所有 POST 路由的参数语义走 `core/validate/request.ts`（与 CLI 同源）；
 * 校验失败 → 400 `{ error, code:'invalid_request', details:[{field,message}] }`，
 * 多字段错误一次返回；422 之类不引入。测试用 in-process 临时端口，afterAll 关闭。
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer, type RunningServer } from '../src/server/server.js';
import { SOLVERS } from '../src/solvers/registry.js';
import type { SpiceHappyConfig } from '../src/config.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const SMOKE = path.join(ROOT, 'examples', 'smoke');

const OP_NETLIST = 'V1 in 0 5\nR1 in out 1k\nR2 out 0 2k\n.op\n.end\n';
const SIM_BODY = { circuit: { kind: 'netlist-text', text: OP_NETLIST, name: 'divider.cir' }, solvers: ['native'] };

interface JsonResponse {
  status: number;
  body: Record<string, unknown>;
}

async function request(server: RunningServer, method: string, route: string, body?: unknown): Promise<JsonResponse> {
  const res = await fetch(`http://127.0.0.1:${server.port}${route}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed as Record<string, unknown> };
}

function post(server: RunningServer, route: string, body: unknown): Promise<JsonResponse> {
  return request(server, 'POST', route, body);
}

function details(body: Record<string, unknown>): Array<{ field: string; message: string }> {
  return (body['details'] ?? []) as Array<{ field: string; message: string }>;
}

function hasField(body: Record<string, unknown>, field: string): boolean {
  return details(body).some((d) => d.field === field);
}

const ngspiceInfo = await SOLVERS.ngspice.detect({} as SpiceHappyConfig);
const ltspiceInfo = await SOLVERS.ltspice.detect({} as SpiceHappyConfig);
const realNgspice = ngspiceInfo.available && Boolean(ngspiceInfo.exePath);

let plain: RunningServer; // 默认配置（无 spicehappy.json → 全部 enabled）
let restricted: RunningServer; // ltspice/qspice disabled 的临时配置
let tmpDir: string;

beforeAll(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'spicehappy-server-test-'));
  const configPath = path.join(tmpDir, 'spicehappy.json');
  await writeFile(
    configPath,
    JSON.stringify({ solvers: { ltspice: { enabled: false }, qspice: { enabled: false } } }),
    'utf8',
  );
  plain = await startServer({ port: '0' });
  restricted = await startServer({ port: '0', config: configPath });
});

afterAll(async () => {
  await plain?.close();
  await restricted?.close();
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
});

describe('HTTP transport basics', () => {
  it('GET /health reports solver availability', { timeout: 15_000 }, async () => {
    const r = await request(plain, 'GET', '/health');
    expect(r.status).toBe(200);
    expect(r.body['ok']).toBe(true);
    expect(Array.isArray(r.body['solvers'])).toBe(true);
  });

  it('GET / lists endpoints and the structured error contract', async () => {
    const r = await request(plain, 'GET', '/');
    expect(r.status).toBe(200);
    expect(r.body['endpoints']).toMatchObject({ 'POST /sim': expect.any(String), 'POST /compare': expect.any(String) });
    expect(r.body['errors']).toMatchObject({ invalid_request: expect.any(String) });
  });

  it('GET /ui serves the SpiceHappy Studio HTML workbench', async () => {
    const res = await fetch(`http://127.0.0.1:${plain.port}/ui`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('SpiceHappy Studio');
  });

  it('unknown route → 404 with code', async () => {
    const r = await post(plain, '/nope', {});
    expect(r.status).toBe(404);
    expect(r.body['code']).toBe('not_found');
  });

  it('invalid JSON → 400 invalid_request with body detail', async () => {
    const r = await post(plain, '/sim', '{"circuit": ');
    expect(r.status).toBe(400);
    expect(r.body['code']).toBe('invalid_request');
    expect(hasField(r.body, 'body')).toBe(true);
  });

  it('non-object JSON body → 400', async () => {
    const r = await post(plain, '/sim', '[1,2]');
    expect(r.status).toBe(400);
    expect(hasField(r.body, 'body')).toBe(true);
  });
});

describe('POST /sim：共享校验', () => {
  it('native happy path returns a SimResult', async () => {
    const r = await post(plain, '/sim', SIM_BODY);
    expect(r.status).toBe(200);
    expect(r.body['schemaVersion']).toBeDefined();
    const runs = r.body['runs'] as Array<Record<string, unknown>>;
    expect(runs).toHaveLength(1);
    expect(runs[0]!['solver']).toBe('native');
  });

  it('omitted solvers defaults to all enabled solvers (still a valid SimResult)', { timeout: 15000 }, async () => {
    const r = await post(plain, '/sim', { circuit: SIM_BODY.circuit });
    expect(r.status).toBe(200);
    expect((r.body['runs'] as unknown[]).length).toBeGreaterThan(0);
  });

  it('explicitly disabled solver → 400 with solver detail (not silently filtered)', async () => {
    const r = await post(restricted, '/sim', { ...SIM_BODY, solvers: ['qspice'] });
    expect(r.status).toBe(400);
    expect(r.body['code']).toBe('invalid_request');
    const detail = details(r.body).find((d) => d.field === 'solvers');
    expect(detail?.message).toMatch(/disabled in spicehappy\.json/);
  });

  it('unknown solver / wrong solvers type → 400 with field details', async () => {
    const unknown = await post(plain, '/sim', { ...SIM_BODY, solvers: ['foo'] });
    expect(unknown.status).toBe(400);
    expect(details(unknown.body).find((d) => d.field === 'solvers')?.message).toMatch(/unknown solver 'foo'/);

    const wrongType = await post(plain, '/sim', { ...SIM_BODY, solvers: 42 });
    expect(wrongType.status).toBe(400);
    expect(details(wrongType.body).find((d) => d.field === 'solvers')?.message).toMatch(/array of solver ids|comma-separated/);
  });

  it('invalid circuit shape → circuit detail; unknown body field → body detail', async () => {
    const badCircuit = await post(plain, '/sim', { circuit: { kind: 'netlist-bogus' }, solvers: ['native'] });
    expect(badCircuit.status).toBe(400);
    expect(details(badCircuit.body).find((d) => d.field === 'circuit')?.message).toMatch(/circuit\.kind/);

    const unknownField = await post(plain, '/sim', { ...SIM_BODY, bogus: true });
    expect(unknownField.status).toBe(400);
    expect(details(unknownField.body).find((d) => d.field === 'body')?.message).toMatch(/unknown field\(s\).*bogus/);
  });

  it('field-type errors are aggregated in one 400 response', async () => {
    const r = await post(plain, '/sim', {
      circuit: { kind: 'netlist-text', text: '' },
      analyses: 'not-an-array',
      keepArtifacts: 'yes',
    });
    expect(r.status).toBe(400);
    const fields = details(r.body).map((d) => d.field).sort();
    expect(fields).toEqual(['analyses', 'circuit', 'keepArtifacts']);
  });

  it('timeout / maxConcurrency range validation', async () => {
    const badTimeout = await post(plain, '/sim', { ...SIM_BODY, timeoutMs: 'abc' });
    expect(badTimeout.status).toBe(400);
    expect(hasField(badTimeout.body, 'timeoutMs')).toBe(true);

    const badConcurrency = await post(plain, '/sim', { ...SIM_BODY, maxConcurrency: 0 });
    expect(badConcurrency.status).toBe(400);
    expect(hasField(badConcurrency.body, 'maxConcurrency')).toBe(true);

    const overCap = await post(plain, '/sim', { ...SIM_BODY, timeoutMs: 24 * 60 * 60 * 1000 + 1 });
    expect(overCap.status).toBe(400);
    expect(details(overCap.body).find((d) => d.field === 'timeoutMs')?.message).toMatch(/24h/);
  });
});

describe('POST /run：共享校验', () => {
  it('missing netlist → 400 with field detail', async () => {
    const r = await post(plain, '/run', {});
    expect(r.status).toBe(400);
    expect(details(r.body).find((d) => d.field === 'netlist')?.message).toMatch(/required/);
  });

  it('native is rejected with a pointer to /sim', async () => {
    const r = await post(plain, '/run', { netlist: path.join(SMOKE, 'rc_ac.net'), solvers: ['native'] });
    expect(r.status).toBe(400);
    expect(details(r.body).find((d) => d.field === 'solvers')?.message).toMatch(/only available through POST \/sim/);
  });

  it('explicitly disabled solver → 400 (was silently run before)', async () => {
    const r = await post(restricted, '/run', { netlist: path.join(SMOKE, 'rc_ac.net'), solvers: ['ltspice'] });
    expect(r.status).toBe(400);
    expect(details(r.body).find((d) => d.field === 'solvers')?.message).toMatch(/disabled in spicehappy\.json/);
  });

  it('omitted solvers defaults to the first enabled solver (shared config semantics)', async () => {
    // restricted 配置只剩 ngspice enabled；用自带网表确认默认解析结果（求解器是否可用不影响 200 语义）
    const r = await post(restricted, '/run', { netlist: path.join(SMOKE, 'rc_ac.net') });
    expect(r.status).toBe(200);
    const runs = r.body['runs'] as Array<Record<string, unknown>>;
    expect(runs).toHaveLength(1);
    expect(runs[0]!['solver']).toBe('ngspice');
  });

  it('missing netlist file → 400 netlist detail (was a 500/堆栈)', async () => {
    const r = await post(plain, '/run', { netlist: path.join(SMOKE, 'does-not-exist.net'), solvers: ['ngspice'] });
    expect(r.status).toBe(400);
    expect(details(r.body).find((d) => d.field === 'netlist')?.message).toMatch(/file not found/);
  });

  it.runIf(realNgspice)('ngspice happy path returns per-solver summary', async () => {
    const r = await post(plain, '/run', { netlist: path.join(SMOKE, 'rc_ac.net'), solvers: ['ngspice'], timeoutMs: 60_000 });
    expect(r.status).toBe(200);
    const runs = r.body['runs'] as Array<Record<string, unknown>>;
    expect(runs).toHaveLength(1);
    expect(runs[0]!['solver']).toBe('ngspice');
    expect(runs[0]!['ok']).toBe(true);
  }, 60_000);
});

describe('POST /compare：disabled/ reference / tolerances 校验（审计 2026-10-20 §2）', () => {
  it('explicitly disabled solver → 400 with solver detail (修复前静默过滤)', async () => {
    const r = await post(restricted, '/compare', { netlist: path.join(SMOKE, 'rc_ac.net'), solvers: ['ngspice', 'qspice'] });
    expect(r.status).toBe(400);
    const detail = details(r.body).find((d) => d.field === 'solvers');
    expect(detail?.message).toMatch(/solver 'qspice' is disabled/);
  });

  it('fewer than 2 solvers → 400 with solvers detail', async () => {
    const r = await post(plain, '/compare', { netlist: path.join(SMOKE, 'rc_ac.net'), solvers: ['ngspice'] });
    expect(r.status).toBe(400);
    expect(details(r.body).find((d) => d.field === 'solvers')?.message).toMatch(/at least 2 solvers/);
  });

  it('missing netlist file → 400 netlist detail', async () => {
    const r = await post(plain, '/compare', {
      netlist: path.join(SMOKE, 'does-not-exist.net'),
      solvers: ['ngspice', 'ltspice'],
    });
    expect(r.status).toBe(400);
    expect(details(r.body).find((d) => d.field === 'netlist')?.message).toMatch(/file not found/);
  });

  it('unknown reference id → 400 with reference detail (was cast blindly)', async () => {
    const r = await post(plain, '/compare', { netlist: path.join(SMOKE, 'rc_ac.net'), solvers: ['ngspice', 'ltspice'], reference: 'nope' });
    expect(r.status).toBe(400);
    expect(details(r.body).find((d) => d.field === 'reference')?.message).toMatch(/unknown solver 'nope'/);
  });

  it('reference not among the compared solvers → 400', async () => {
    const r = await post(plain, '/compare', { netlist: path.join(SMOKE, 'rc_ac.net'), solvers: ['ngspice', 'ltspice'], reference: 'qspice' });
    expect(r.status).toBe(400);
    expect(details(r.body).find((d) => d.field === 'reference')?.message).toMatch(/not one of the compared solvers/);
  });

  it('reference wrong type → 400', async () => {
    const r = await post(plain, '/compare', { netlist: path.join(SMOKE, 'rc_ac.net'), solvers: ['ngspice', 'ltspice'], reference: 7 });
    expect(r.status).toBe(400);
    expect(details(r.body).find((d) => d.field === 'reference')?.message).toMatch(/must be a solver id string/);
  });

  it('tolerances unknown field / bad value / array → 400 with field paths', async () => {
    const unknown = await post(plain, '/compare', {
      netlist: path.join(SMOKE, 'rc_ac.net'),
      solvers: ['ngspice', 'ltspice'],
      tolerances: { bogus: 1 },
    });
    expect(unknown.status).toBe(400);
    expect(details(unknown.body).find((d) => d.field === 'tolerances')?.message).toMatch(/unknown field\(s\): bogus/);

    const badValue = await post(plain, '/compare', {
      netlist: path.join(SMOKE, 'rc_ac.net'),
      solvers: ['ngspice', 'ltspice'],
      tolerances: { gainDbAbs: '0.5' },
    });
    expect(badValue.status).toBe(400);
    expect(details(badValue.body).find((d) => d.field === 'tolerances')?.message).toMatch(/gainDbAbs must be a finite positive number/);

    const array = await post(plain, '/compare', {
      netlist: path.join(SMOKE, 'rc_ac.net'),
      solvers: ['ngspice', 'ltspice'],
      tolerances: [1, 2],
    });
    expect(array.status).toBe(400);
    expect(details(array.body).find((d) => d.field === 'tolerances')?.message).toMatch(/JSON object/);
  });
});

describe('POST /compare-raw：files / reference / tolerances 校验', () => {
  const LT_RAW = path.join(SMOKE, 'ltspice', 'rc_ac.raw');
  const NG_RAW = path.join(SMOKE, 'ngspice', 'rc_ac.raw');

  it('happy path compares two committed raw fixtures', async () => {
    const r = await post(plain, '/compare-raw', {
      files: [
        { solver: 'ltspice', path: LT_RAW },
        { solver: 'ngspice', path: NG_RAW },
      ],
    });
    expect(r.status).toBe(200);
    expect(r.body['verdict']).toBe('pass');
    expect((r.body['runs'] as unknown[]).length).toBe(2);
  });

  it('tolerances override is validated and applied', async () => {
    const r = await post(plain, '/compare-raw', {
      files: [
        { solver: 'ltspice', path: LT_RAW },
        { solver: 'ngspice', path: NG_RAW },
      ],
      reference: 'ngspice',
      tolerances: { gainDbAbs: 5, freqRelPct: 10 },
    });
    expect(r.status).toBe(200);
    expect(r.body['reference']).toBe('ngspice');
    expect(r.body['tolerances']).toMatchObject({ gainDbAbs: 5, freqRelPct: 10 });
  });

  it('files count/solver/path/unknown-field validation', async () => {
    const tooFew = await post(plain, '/compare-raw', { files: [{ solver: 'ngspice', path: NG_RAW }] });
    expect(tooFew.status).toBe(400);
    expect(details(tooFew.body).find((d) => d.field === 'files')?.message).toMatch(/at least 2/);

    const native = await post(plain, '/compare-raw', {
      files: [
        { solver: 'native', path: NG_RAW },
        { solver: 'ngspice', path: NG_RAW },
      ],
    });
    expect(native.status).toBe(400);
    expect(details(native.body).find((d) => d.field === 'files')?.message).toMatch(/does not produce raw files/);

    const unknownSolver = await post(plain, '/compare-raw', {
      files: [
        { solver: 'foo', path: NG_RAW },
        { solver: 'ngspice', path: NG_RAW },
      ],
    });
    expect(unknownSolver.status).toBe(400);
    expect(details(unknownSolver.body).find((d) => d.field === 'files')?.message).toMatch(/unknown solver 'foo'/);

    const missingPath = await post(plain, '/compare-raw', {
      files: [
        { solver: 'ltspice' },
        { solver: 'ngspice', path: NG_RAW },
      ],
    });
    expect(missingPath.status).toBe(400);
    expect(details(missingPath.body).find((d) => d.field === 'files')?.message).toMatch(/files\[0\]\.path/);

    const unknownEntryField = await post(plain, '/compare-raw', {
      files: [
        { solver: 'ltspice', path: LT_RAW, extra: 1 },
        { solver: 'ngspice', path: NG_RAW },
      ],
    });
    expect(unknownEntryField.status).toBe(400);
    expect(details(unknownEntryField.body).find((d) => d.field === 'files')?.message).toMatch(/unknown field\(s\): extra/);
  });

  it('reference must be one of the raw files', async () => {
    const r = await post(plain, '/compare-raw', {
      files: [
        { solver: 'ltspice', path: LT_RAW },
        { solver: 'ngspice', path: NG_RAW },
      ],
      reference: 'qspice',
    });
    expect(r.status).toBe(400);
    expect(details(r.body).find((d) => d.field === 'reference')?.message).toMatch(/not one of the compared solvers/);
  });

  it('missing raw file → 400 files detail (input is a local path)', async () => {
    const r = await post(plain, '/compare-raw', {
      files: [
        { solver: 'ltspice', path: LT_RAW },
        { solver: 'ngspice', path: path.join(SMOKE, 'nope.raw') },
      ],
    });
    expect(r.status).toBe(400);
    expect(details(r.body).find((d) => d.field === 'files')?.message).toMatch(/files\[1\]\.path: file not found/);
  });

  it('unknown body field → 400', async () => {
    const r = await post(plain, '/compare-raw', {
      files: [
        { solver: 'ltspice', path: LT_RAW },
        { solver: 'ngspice', path: NG_RAW },
      ],
      netlist: 'nope',
    });
    expect(r.status).toBe(400);
    expect(details(r.body).find((d) => d.field === 'body')?.message).toMatch(/unknown field\(s\).*netlist/);
  });
});

const realCompare = realNgspice && ltspiceInfo.available && Boolean(ltspiceInfo.exePath);

describe('POST /compare：真实求解器 happy path', () => {
  it.runIf(realCompare)('returns a cross-validation report for ltspice+ngspice', async () => {
    const r = await post(plain, '/compare', {
      netlist: path.join(SMOKE, 'rc_ac.net'),
      solvers: ['ltspice', 'ngspice'],
      timeoutMs: 60_000,
    });
    expect(r.status).toBe(200);
    expect(r.body['reference']).toBe('ltspice');
    expect((r.body['runs'] as unknown[]).length).toBe(2);
    expect(typeof r.body['verdict']).toBe('string');
  }, 120_000);
});
