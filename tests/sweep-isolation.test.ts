/**
 * 审计 §5.5 回归：native sweep 的输入目录隔离与临时根生命周期。
 *
 * 修复前行为（2026-10-03 审计）：
 *  - 原生 .step 分支把注入后的 *__sweep.cir 写到网表所在目录（path.dirname(netlistPath)），
 *    raw/log 随之落在输入目录：污染输入、覆盖同名文件、并发扫描互踩
 *  - 注入网表离开原目录后，相对 .include 依赖失去解析根（会静默丢失）
 *
 * 契约：
 *  - 注入网表写入工具创建的临时 workRoot，经 runNetlist 常规复制/产物机制运行
 *    （workDir=workRoot、includeRoot=原输入目录 → 依赖仍按原目录解析并随行复制）
 *  - 输入目录零新增文件（native 与 external 两种模式都是）
 *  - SweepRunResult.workRoot 暴露临时根；未 keep 时登记清理，CLI 消费完 finally 删除；
 *    runSweep 抛错路径自行清理
 *
 * 说明：native 分支用 mock runNetlist 验证注入位置与输入目录纯净（断言的是编排层行为，
 * 不依赖 LTspice）；真实 LTspice 端到端见 tests/sweep-native-ltspice.test.ts。
 * 外部展开依赖随行用真实 runNetlist + node 假求解器（复制发生在 spawn 之前）。
 */
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunResult, RunOptions } from '../src/core/sim/run.js';
import { cleanupWorkDir } from '../src/core/sim/workdir.js';
import { runSweep } from '../src/core/sweep/run-sweep.js';
import { sweepCommand } from '../src/cli/sweep.js';

const NODE = process.execPath;

// ---- mock：注册表（ltspice 有原生 .step，ngspice 没有；exe 都指向 node）----
// runNetlist 可整体替换（native 分支断言编排行为），默认委托真实实现（外部展开依赖随行）。
const mockState = vi.hoisted(() => ({
  override: null as null | ((netlistPath: string) => Promise<RunResult>),
  calls: [] as Array<{ netlistPath: string; opts: RunOptions }>,
}));
vi.mock('../src/solvers/registry.js', () => ({
  SOLVERS: {
    ltspice: {
      detect: async () => ({
        id: 'ltspice', name: 'LTspice', exePath: process.execPath,
        version: '26.0.2.1', available: true, problems: [],
      }),
      capabilities: { nativeStep: true },
    },
    ngspice: {
      detect: async () => ({
        id: 'ngspice', name: 'ngspice', exePath: process.execPath,
        version: 'ngspice-46', available: true, problems: [],
      }),
      capabilities: { nativeStep: false },
    },
  },
}));
vi.mock('../src/core/sim/run.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const real = actual['runNetlist'] as typeof import('../src/core/sim/run.js').runNetlist;
  return {
    ...actual,
    runNetlist: async (
      id: unknown, exe: unknown, netlistPath: string, opts?: RunOptions,
    ): Promise<RunResult> => {
      mockState.calls.push({ netlistPath, opts: opts ?? {} });
      if (mockState.override) return mockState.override(netlistPath);
      return real(id, exe, netlistPath, opts);
    },
  };
});

const SWEEP_NET = [
  '* RC lowpass sweep demo',
  '.param Rval=1k Cval=1u',
  'Vin in 0 DC 0 AC 1',
  'R1 in out {Rval}',
  'C1 out 0 {Cval}',
  '.ac dec 20 1 1Meg',
  '.meas ac f3db WHEN mag(v(out))=0.7079',
  '.end',
].join('\n');

// LTspice 多步 .meas 表格式（parseSweepLog 的方言）
const STEP_LOG = [
  'Measurement: f3db',
  '\tstep\tmag(v(out))\tFROM\tTO',
  '\t   1\t159.155\t1\t1e6',
  '\t   2\t15.9155\t1\t1e6',
  '',
].join('\n');

const SWEEPS = [{ param: 'Rval', kind: 'list' as const, values: [1000, 10000] }];

let tmp: string;
let inputDir: string;
let net: string;
let cfg: string;
let prevExitCode: number | string | undefined;
let logSpy: ReturnType<typeof vi.spyOn>;
const extraDirs: string[] = [];

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'sweep-iso-'));
  inputDir = await mkdtemp(path.join(os.tmpdir(), 'sweep-iso-in-'));
  net = path.join(inputDir, 'rc_sweep.net');
  await writeFile(net, SWEEP_NET, 'utf8');
  cfg = path.join(tmp, 'spicehappy.json');
  await writeFile(cfg, JSON.stringify({ solvers: {} }), 'utf8');
  mockState.override = null;
  mockState.calls = [];
  prevExitCode = process.exitCode;
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(async () => {
  process.exitCode = prevExitCode;
  logSpy.mockRestore();
  for (const d of extraDirs) await rm(d, { recursive: true, force: true });
  extraDirs.length = 0;
  await rm(tmp, { recursive: true, force: true });
  await rm(inputDir, { recursive: true, force: true });
});

function okResult(logFile: string): RunResult {
  return {
    solverId: 'ltspice', ok: true, exitCode: 0, timedOut: false, durationMs: 1,
    workDir: path.dirname(logFile), netlistPath: logFile,
    rawPath: null, logPath: logFile, stdout: '', stderr: '', deps: [],
  };
}

describe('native .step 隔离（审计 §5.5）', () => {
  it('注入网表写临时 workRoot：输入目录零新增文件，注入内容含 .step 行', async () => {
    const before = readdirSync(inputDir).sort();
    const log = path.join(tmp, 'sweep.log');
    mockState.override = async () => {
      await writeFile(log, STEP_LOG, 'utf8');
      return okResult(log);
    };

    const res = await runSweep(net, { solver: 'ltspice', sweeps: SWEEPS });

    expect(res.mode).toBe('native-step');
    expect(res.accounting).toEqual({ requested: 2, completed: 2, failed: 0, noMeasures: 0 });
    // 输入目录纯净（修复前会多出 rc_sweep__sweep.cir/.raw/.log）
    expect(readdirSync(inputDir).sort()).toEqual(before);
    // 注入网表不在输入目录，而在工具临时根里
    expect(mockState.calls).toHaveLength(1);
    const call = mockState.calls[0]!;
    expect(path.dirname(path.resolve(call.netlistPath))).not.toBe(path.resolve(inputDir));
    // 走 runNetlist 常规机制：workDir 指向临时根，依赖解析根指向原输入目录
    expect(call.opts['workDir']).toBe(res.workRoot);
    expect(call.opts['includeRoot']).toBe(path.resolve(inputDir));
    // 注入内容：.step 注入行 + 原 .meas 保留
    const injected = await (await import('node:fs/promises')).readFile(call.netlistPath, 'utf8');
    expect(injected).toMatch(/^\.step param Rval list 1k 10k$/m);
    expect(injected).toContain('.meas ac f3db');
    // 临时根已登记：cleanupWorkDir 可删
    expect(res.workRoot).not.toBe(inputDir);
    expect(await cleanupWorkDir({ workDir: res.workRoot })).toBe(true);
    expect(existsSync(res.workRoot)).toBe(false);
  });

  it('同一输入目录两次并发/先后 native 扫描：注入文件互不干扰（不同临时根）', async () => {
    const log = path.join(tmp, 'sweep.log');
    mockState.override = async () => {
      await writeFile(log, STEP_LOG, 'utf8');
      return okResult(log);
    };
    const res1 = await runSweep(net, { solver: 'ltspice', sweeps: SWEEPS });
    const res2 = await runSweep(net, { solver: 'ltspice', sweeps: SWEEPS });
    expect(res1.workRoot).not.toBe(res2.workRoot);
    expect(mockState.calls[0]!.netlistPath).not.toBe(mockState.calls[1]!.netlistPath);
    expect(readdirSync(inputDir)).toHaveLength(1); // 只有 rc_sweep.net
    await cleanupWorkDir({ workDir: res1.workRoot });
    await cleanupWorkDir({ workDir: res2.workRoot });
  });

  it('native 运行失败抛错：临时根被 runSweep 自行清理（不留垃圾）', async () => {
    mockState.override = async () => ({
      ...okResult(path.join(tmp, 'x.log')),
      ok: false, exitCode: 1, stderr: 'boom',
    });
    await expect(runSweep(net, { solver: 'ltspice', sweeps: SWEEPS })).rejects.toThrow(/sweep run failed/);
    const workRoot = mockState.calls[0]!.opts['workDir'] as string;
    expect(existsSync(workRoot)).toBe(false); // 抛错路径已清理
    expect(await cleanupWorkDir({ workDir: workRoot })).toBe(false); // 已注销登记
  });

  it('CLI sweep：消费完报告后 finally 清理临时根；--keep 则保留', async () => {
    const log = path.join(tmp, 'sweep.log');
    mockState.override = async () => {
      await writeFile(log, STEP_LOG, 'utf8');
      return okResult(log);
    };
    await sweepCommand(net, { solver: 'ltspice', sweep: ['Rval=list:1k,10k'], json: true, config: cfg });
    const printed = JSON.parse(logSpy.mock.calls[0]?.[0] as string) as { workRoot: string };
    expect(printed.workRoot).toBeTruthy();
    expect(existsSync(printed.workRoot)).toBe(false); // finally 已清理

    // --keep：保留
    await sweepCommand(net, { solver: 'ltspice', sweep: ['Rval=list:1k,10k'], json: true, keep: true, config: cfg });
    const printed2 = JSON.parse(logSpy.mock.calls[1]?.[0] as string) as { workRoot: string };
    expect(existsSync(printed2.workRoot)).toBe(true);
    extraDirs.push(printed2.workRoot);
  });
});

describe('外部展开：依赖按原输入目录解析随行（真实 runNetlist + node 假求解器）', () => {
  it('相对 .include 依赖复制进逐组合 run 目录；输入目录零新增', async () => {
    await writeFile(path.join(inputDir, 'model.lib'), '* model library\n', 'utf8');
    await writeFile(net, `${SWEEP_NET.split('\n').slice(0, -1).join('\n')}\n.include model.lib\n.end\n`, 'utf8');
    const before = readdirSync(inputDir).sort();

    const res = await runSweep(net, {
      solver: 'ngspice', // nativeStep:false → 外部展开
      sweeps: [{ param: 'Rval', kind: 'list', values: [1000] }],
      timeoutMs: 10_000,
    });

    expect(res.mode).toBe('external');
    expect(res.accounting.failed).toBe(1); // node 假求解器失败，但复制发生在 spawn 前
    expect(readdirSync(inputDir).sort()).toEqual(before);
    const dep = path.join(res.workRoot, 'run_1', 'model.lib');
    expect(existsSync(dep)).toBe(true);
    await cleanupWorkDir({ workDir: res.workRoot });
  }, 20_000);
});
