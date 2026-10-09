/**
 * 审计 §2.1 回归：run 的成功语义（"失败不得伪装成成功"）。
 *
 * 修复前行为（2026-10-03 审计复现）：求解器退出 0 但不产出 raw、或产出损坏
 * raw 时，CLI JSON 返回 ok:true、进程退出码 0，只附带一条 error 字段。
 *
 * 语义契约（唯一成功形态）：进程退出 0 + 未超时 + raw 存在 + raw 可完整解析。
 * CLI 与 core（runOne/crossValidateByRun）共用 runResultToSummary，不允许分叉。
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunResult } from '../src/core/sim/run.js';
import { runResultToSummary } from '../src/core/validate/run-compare.js';
import { runCommand } from '../src/cli/run.js';

// ---- mock：注册表（detect 恒可用）与 runner（结果可注入），全程无子进程 ----
const mockState = vi.hoisted(() => ({ result: undefined as undefined | RunResult }));
vi.mock('../src/solvers/registry.js', () => ({
  SOLVERS: {
    ngspice: {
      detect: async () => ({
        id: 'ngspice', name: 'ngspice', exePath: 'fake-ngspice',
        version: 'ngspice-46', available: true, problems: [],
      }),
    },
  },
}));
vi.mock('../src/core/sim/run.js', () => ({
  runNetlist: async () => mockState.result,
}));

function mkResult(over: Partial<RunResult>): RunResult {
  return {
    solverId: 'ngspice', ok: true, exitCode: 0, timedOut: false, durationMs: 5,
    workDir: 'X:\\fake', netlistPath: 'X:\\fake\\n.cir',
    rawPath: null, logPath: null, stdout: '', stderr: '',
    ...over,
  };
}

const VALID_RAW = [
  'Title: regression',
  'Date: Mon Oct  6 12:00:00  2026',
  'Command: ngspice-46 regression fixture',
  'Plotname: Transient Analysis',
  'Flags: real',
  'No. Variables: 2',
  'No. Points: 2',
  'Variables:',
  '\t0\ttime\ttime',
  '\t1\tv(out)\tvoltage',
  'Values:',
  '0\t0',
  '\t0',
  '1\t1e-3',
  '\t1',
  '',
].join('\n');

let tmp: string;
let prevExitCode: number | string | undefined;
let logSpy: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'run-sem-'));
  prevExitCode = process.exitCode;
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  process.exitCode = prevExitCode;
  logSpy.mockRestore();
  vi.restoreAllMocks();
});

describe('runResultToSummary：core 语义单元', () => {
  it('退出 0 但无 raw → 非成功（error 提及 no raw）', async () => {
    const s = await runResultToSummary('ngspice', mkResult({ rawPath: null }));
    expect(s.ok).toBe(false);
    expect(s.error).toMatch(/no raw file/i);
  });

  it('退出 0 但 raw 损坏 → 非成功（raw parse failed）', async () => {
    const bad = path.join(tmp, 'bad.raw');
    await writeFile(bad, 'this is not a raw file at all\n', 'utf8');
    const s = await runResultToSummary('ngspice', mkResult({ rawPath: bad }));
    expect(s.ok).toBe(false);
    expect(s.error).toMatch(/raw parse failed/i);
  });

  it('非零退出 → 非成功（error 含退出码）', async () => {
    const s = await runResultToSummary('ngspice', mkResult({ ok: false, exitCode: 2, stderr: 'boom' }));
    expect(s.ok).toBe(false);
    expect(s.error).toMatch(/exit=2/);
  });

  it('正向对照：合法 raw → 成功', async () => {
    const good = path.join(tmp, 'good.raw');
    await writeFile(good, VALID_RAW, 'utf8');
    const s = await runResultToSummary('ngspice', mkResult({ rawPath: good }));
    expect(s.ok).toBe(true);
    expect(s.error).toBeUndefined();
  });
});

describe('CLI run 接线（审计 §2.1 场景）', () => {
  let cfg: string;

  beforeEach(async () => {
    cfg = path.join(tmp, 'spicehappy.json');
    await writeFile(cfg, JSON.stringify({ solvers: {} }), 'utf8');
  });

  async function runJson(): Promise<Array<{ ok: boolean; error?: string; raw?: unknown }>> {
    const reports = await runCommand('fake.cir', { solver: 'ngspice', json: true, config: cfg });
    const printed = logSpy.mock.calls[0]?.[0] as string;
    const parsed = JSON.parse(printed) as Array<{ ok: boolean; error?: string; raw?: unknown }>;
    expect(parsed).toEqual(reports); // 打印与返回一致
    return parsed;
  }

  it('假求解器退出 0 不产 raw → ok:false 且退出码 1', async () => {
    mockState.result = mkResult({ rawPath: null });
    const reports = await runJson();
    expect(reports).toHaveLength(1);
    expect(reports[0]!.ok).toBe(false);
    expect(reports[0]!.error).toMatch(/no raw file/i);
    expect(process.exitCode).toBe(1);
  });

  it('假求解器产出损坏 raw → ok:false 且退出码 1', async () => {
    const bad = path.join(tmp, 'corrupt.raw');
    await writeFile(bad, '\x00\x01 garbage not raw', 'utf8');
    mockState.result = mkResult({ rawPath: bad });
    const reports = await runJson();
    expect(reports[0]!.ok).toBe(false);
    expect(reports[0]!.error).toMatch(/raw parse failed/i);
    expect(process.exitCode).toBe(1);
  });

  it('正向对照：合法 raw → ok:true、含 plot 预览、退出码不变', async () => {
    const good = path.join(tmp, 'ok.raw');
    await writeFile(good, VALID_RAW, 'utf8');
    mockState.result = mkResult({ rawPath: good });
    const reports = await runJson();
    expect(reports[0]!.ok).toBe(true);
    expect((reports[0] as { raw?: { plots: unknown[] } }).raw?.plots).toHaveLength(1);
    expect(process.exitCode ?? 0).toBe(0);
  });
});
