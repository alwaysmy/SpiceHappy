/**
 * 审计 §2.3 回归：sweep/MC 的样本完整性与退出码。
 *
 * 修复前行为（2026-10-03 审计复现）：外部展开全部失败（如退出码 2）时，
 * CLI 返回 runs:0、空统计、2 条 warning，但进程退出码为 0；失败 run 被
 * continue 丢弃，报告的 runs 实为"解析到测量的样本数"，无 requested/
 * completed/failed 对账；进程成功但没有解析到测量时连 warning 都没有。
 *
 * 契约：每个请求组合必须有对应状态记录（ok/failed/no-measures + 参数值）；
 * 任一 failed/no-measures 或零完成 → CLI 退出码 1。
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunResult } from '../src/core/sim/run.js';
import { runSweep } from '../src/core/sweep/run-sweep.js';
import { sweepCommand } from '../src/cli/sweep.js';

const mockState = vi.hoisted(() => ({
  results: [] as RunResult[],       // 每次调用依次弹出
  logs: [] as string[],             // 与 results 对应的 log 内容
}));
vi.mock('../src/solvers/registry.js', () => ({
  SOLVERS: {
    ngspice: {
      detect: async () => ({ id: 'ngspice', name: 'ngspice', exePath: 'fake', version: 'ngspice-46', available: true, problems: [] }),
      capabilities: { nativeStep: false },
    },
  },
}));
vi.mock('../src/core/sim/run.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    runNetlist: async (_id: unknown, _exe: unknown, netlistPath: string) => {
      const r = mockState.results.shift() ?? mockState.results[0];
      const log = mockState.logs.shift() ?? '';
      if (r?.logPath) await writeFile(r.logPath, log, 'utf8');
      void netlistPath;
      return r!;
    },
  };
});

function runResult(ok: boolean, exitCode: number, raw: string | null, log: string | null): RunResult {
  return {
    solverId: 'ngspice', ok, exitCode, timedOut: false, durationMs: 1,
    workDir: 'X:\\w', netlistPath: 'X:\\w\\n.cir', rawPath: raw, logPath: log,
    stdout: '', stderr: ok ? '' : 'boom',
  };
}

// ngspice 方言的成功测量行（审计 §3.3 修复后 ngspice 日志不再按 LTspice 格式解析；
// 控制流 meas 的实测输出形态，见 tests/ngspice-meas.test.ts）
const MEAS_LOG = 'f3db                =  1.59155e+02\n';

let tmp: string;
let netlist: string;
let cfg: string;
let prevExitCode: number | string | undefined;
let logSpy: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'sweep-sem-'));
  netlist = path.join(tmp, 'rc.net');
  await writeFile(netlist, '.param Rval=1k\nR1 a b {Rval}\n.meas ac f3db when mag(v(out))=0.7079\n', 'utf8');
  cfg = path.join(tmp, 'spicehappy.json');
  await writeFile(cfg, JSON.stringify({ solvers: {} }), 'utf8');
  mockState.results = [];
  mockState.logs = [];
  prevExitCode = process.exitCode;
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  process.exitCode = prevExitCode;
  logSpy.mockRestore();
});

const SWEEP_OPTS = { solver: 'ngspice', sweeps: [{ param: 'Rval', kind: 'list' as const, values: [1000, 2000] }] };

describe('runSweep 样本对账（审计 §2.3）', () => {
  it('全部失败 → accounting.failed=2, completed=0, 每组合有失败记录', async () => {
    mockState.results = [runResult(false, 2, null, null), runResult(false, 2, null, null)];
    const res = await runSweep(netlist, SWEEP_OPTS);
    expect(res.accounting).toEqual({ requested: 2, completed: 0, failed: 2, noMeasures: 0 });
    expect(res.runs).toBe(0);
    expect(res.records).toHaveLength(2);
    expect(res.records.every((r) => r.status === 'failed' && /exit=2/.test(r.error ?? ''))).toBe(true);
    expect(res.records[0]!.values).toEqual({ Rval: 1000 });
    expect(res.records[1]!.values).toEqual({ Rval: 2000 });
  });

  it('进程成功但 log 无测量 → no-measures 可见（修复前静默缺失）', async () => {
    const log1 = path.join(tmp, 'a.log');
    const log2 = path.join(tmp, 'b.log');
    mockState.results = [
      runResult(true, 0, path.join(tmp, 'a.raw'), log1),
      runResult(true, 0, path.join(tmp, 'b.raw'), log2),
    ];
    mockState.logs = [MEAS_LOG, 'nothing measurable here\n'];
    const res = await runSweep(netlist, SWEEP_OPTS);
    expect(res.accounting).toEqual({ requested: 2, completed: 1, failed: 0, noMeasures: 1 });
    expect(res.records[1]!.status).toBe('no-measures');
    expect(res.warnings.some((w) => /run 2.*no measurements/.test(w))).toBe(true);
  });

  it('正向对照：全部成功 → completed=requested, records 全 ok', async () => {
    const log1 = path.join(tmp, 'a.log');
    const log2 = path.join(tmp, 'b.log');
    mockState.results = [
      runResult(true, 0, path.join(tmp, 'a.raw'), log1),
      runResult(true, 0, path.join(tmp, 'b.raw'), log2),
    ];
    mockState.logs = [MEAS_LOG, MEAS_LOG];
    const res = await runSweep(netlist, SWEEP_OPTS);
    expect(res.accounting).toEqual({ requested: 2, completed: 2, failed: 0, noMeasures: 0 });
    expect(res.report.samples).toHaveLength(2);
    expect(res.records.every((r) => r.status === 'ok')).toBe(true);
  });
});

describe('sweep CLI 完整性退出码（审计 §2.3）', () => {
  it('全部失败 → 退出码 1（修复前为 0）', async () => {
    mockState.results = [runResult(false, 2, null, null), runResult(false, 2, null, null)];
    await sweepCommand(netlist, { solver: 'ngspice', sweep: ['Rval=list:1k,2k'], json: true, config: cfg });
    const printed = JSON.parse(logSpy.mock.calls[0]?.[0] as string) as { accounting: { failed: number; completed: number } };
    expect(printed.accounting.failed).toBe(2);
    expect(printed.accounting.completed).toBe(0);
    expect(process.exitCode).toBe(1);
  });

  it('部分样本缺测量 → 退出码 1', async () => {
    const log1 = path.join(tmp, 'a.log');
    const log2 = path.join(tmp, 'b.log');
    mockState.results = [
      runResult(true, 0, path.join(tmp, 'a.raw'), log1),
      runResult(true, 0, path.join(tmp, 'b.raw'), log2),
    ];
    mockState.logs = [MEAS_LOG, 'no meas\n'];
    await sweepCommand(netlist, { solver: 'ngspice', sweep: ['Rval=list:1k,2k'], json: true, config: cfg });
    expect(process.exitCode).toBe(1);
  });

  it('正向对照：全部完成 → 退出码不变', async () => {
    const log1 = path.join(tmp, 'a.log');
    const log2 = path.join(tmp, 'b.log');
    mockState.results = [
      runResult(true, 0, path.join(tmp, 'a.raw'), log1),
      runResult(true, 0, path.join(tmp, 'b.raw'), log2),
    ];
    mockState.logs = [MEAS_LOG, MEAS_LOG];
    await sweepCommand(netlist, { solver: 'ngspice', sweep: ['Rval=list:1k,2k'], json: true, config: cfg });
    expect(process.exitCode ?? 0).toBe(0);
  });
});
