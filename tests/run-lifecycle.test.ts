/**
 * 审计 §5.5 回归：run 的生命周期——keepWorkDir 消费 + run manifest。
 *
 * 修复前行为（2026-10-03 审计）：
 *  - keepWorkDir 被层层传递但没有任何消费逻辑；默认临时目录从不清理（%TEMP% 无限累积）
 *  - 无 run 身份记录：workDir 里没有 manifest，事后无法审计这次 run 跑了什么、产物哈希是什么
 *
 * 契约：
 *  - workDir 调用方指定 → cleanupWorkDir 绝不删（调用方拥有）
 *  - 默认临时目录 + keepWorkDir !== true → 登记为工具拥有；cleanupWorkDir(result) 删除
 *  - keepWorkDir === true → 不登记 → cleanupWorkDir 对其 no-op（目录保留，--keep 语义兑现）
 *  - 每次运行（含失败/超时/中止）在 workDir 写 spicehappy-run.json，字段含求解器、
 *    退出码/超时/中止、时长、网表 sha256、产物（raw/log/deps）字节大小与 sha256
 *  - 消费方清理接线：runOne / crossValidateByRun / CLI run 消费完产物后清理默认临时目录
 *
 * 说明：用 node.exe 当假求解器（对求解器形参报错快退）——manifest 在 spawn 之后写出，
 * 失败运行同样有完整记录；成功形态的产物字段由 buildManifest 纯函数单测覆盖。
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunResult } from '../src/core/sim/run.js';
import { runNetlist } from '../src/core/sim/run.js';
import { cleanupWorkDir } from '../src/core/sim/workdir.js';
import { buildManifest, readRunManifest } from '../src/core/sim/manifest.js';
import { crossValidateByRun, runOne } from '../src/core/validate/run-compare.js';
import { runCommand } from '../src/cli/run.js';
import type { SpiceHappyConfig } from '../src/config.js';

const NODE = process.execPath;

// ---- mock：注册表（detect 恒可用，exe 指向 node）；runNetlist 包一层记录 workDir，行为全真实 ----
const recorded = vi.hoisted(() => ({ workDirs: [] as string[] }));
vi.mock('../src/solvers/registry.js', () => ({
  SOLVERS: {
    ngspice: {
      detect: async () => ({
        id: 'ngspice', name: 'ngspice', exePath: process.execPath,
        version: 'ngspice-46', available: true, problems: [],
      }),
    },
    ltspice: {
      detect: async () => ({
        id: 'ltspice', name: 'LTspice', exePath: process.execPath,
        version: '26.0.2.1', available: true, problems: [],
      }),
    },
  },
}));
vi.mock('../src/core/sim/run.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    runNetlist: async (
      id: unknown, exe: unknown, netlistPath: string, opts?: Record<string, unknown>,
    ): Promise<RunResult> => {
      const r = await (actual['runNetlist'] as typeof runNetlist)(id, exe, netlistPath, opts);
      recorded.workDirs.push(r.workDir);
      return r;
    },
  };
});

const sha = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

let tmp: string;
let src: string;
let net: string;
let prevExitCode: number | string | undefined;
let logSpy: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'runlife-'));
  src = await mkdtemp(path.join(os.tmpdir(), 'runlife-src-'));
  net = path.join(src, 'rc.net');
  await writeFile(net, 'RC netlist\n.include model.lib\n', 'utf8');
  await writeFile(path.join(src, 'model.lib'), '* model library\n', 'utf8');
  recorded.workDirs = [];
  prevExitCode = process.exitCode;
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(async () => {
  process.exitCode = prevExitCode;
  logSpy.mockRestore();
  await rm(tmp, { recursive: true, force: true });
  await rm(src, { recursive: true, force: true });
});

describe('cleanupWorkDir 所有权语义（审计 §5.5）', () => {
  it('默认临时目录：cleanupWorkDir 删除并返回 true；重复调用 no-op', async () => {
    const r = await runNetlist('ngspice', NODE, net, { timeoutMs: 10_000 });
    expect(existsSync(r.workDir)).toBe(true);
    expect(await cleanupWorkDir(r)).toBe(true);
    expect(existsSync(r.workDir)).toBe(false);
    expect(await cleanupWorkDir(r)).toBe(false); // 已删除/未登记 → no-op
  }, 15_000);

  it('keepWorkDir: true → 不登记清理（--keep 兑现：目录保留）', async () => {
    const r = await runNetlist('ngspice', NODE, net, { timeoutMs: 10_000, keepWorkDir: true });
    expect(await cleanupWorkDir(r)).toBe(false);
    expect(existsSync(r.workDir)).toBe(true);
    await rm(r.workDir, { recursive: true, force: true });
  });

  it('调用方指定 workDir → 绝不删除（清理逻辑不碰调用方目录）', async () => {
    const work = path.join(tmp, 'caller-owned');
    const r = await runNetlist('ngspice', NODE, net, { workDir: work, timeoutMs: 10_000 });
    expect(r.workDir).toBe(work);
    expect(await cleanupWorkDir(r)).toBe(false);
    expect(existsSync(work)).toBe(true); // tmp 由 afterEach 清
  });

  it('未登记路径（伪造 result）→ no-op 不抛错', async () => {
    expect(await cleanupWorkDir({ workDir: path.join(tmp, 'never-existed') })).toBe(false);
  });
});

describe('run manifest（真实 node 假求解器：失败/超时/中止运行同样记录）', () => {
  it('失败运行写出 manifest：字段齐全、网表与依赖哈希正确、raw/log 为 null', async () => {
    const work = path.join(tmp, 'mfail');
    const netContent = await readFile(net, 'utf8');
    await runNetlist('ngspice', NODE, net, { workDir: work, timeoutMs: 10_000 });

    const m = await readRunManifest(work);
    expect(m.manifestVersion).toBe(1);
    expect(m.solverId).toBe('ngspice');
    expect(m.solverExe).toBe(NODE);
    expect(m.ok).toBe(false);
    expect(m.exitCode).not.toBeNull();
    expect(m.exitCode ?? 0).not.toBe(0); // node 对求解器形参报错退出
    expect(m.timedOut).toBe(false);
    expect(m.aborted).toBeUndefined();
    expect(m.durationMs).toBeGreaterThanOrEqual(0);
    expect(Number.isNaN(Date.parse(m.createdAt))).toBe(false);
    // 网表：basename + 内容 sha256（无 .meas → 未做 ngspice 控制流改写，即原内容）
    expect(m.netlist.name).toBe('rc.net');
    expect(m.netlist.sha256).toBe(sha(netContent));
    // 失败运行没有产物
    expect(m.raw).toBeNull();
    expect(m.log).toBeNull();
    // 依赖随行后的记录：basename + 字节数 + sha256
    expect(m.deps).toHaveLength(1);
    expect(m.deps[0]!.name).toBe('model.lib');
    expect(m.deps[0]!.bytes).toBe('* model library\n'.length);
    expect(m.deps[0]!.sha256).toBe(sha('* model library\n'));
  });

  it('超时运行：timedOut=true / ok=false（exitCode 与杀树竞态，纯函数形态由 buildManifest 锁定）', async () => {
    const work = path.join(tmp, 'mtimeout');
    await runNetlist('ngspice', NODE, net, { workDir: work, timeoutMs: 1 });
    const m = await readRunManifest(work);
    expect(m.timedOut).toBe(true);
    expect(m.ok).toBe(false);
    // 竞态说明：node 对形参报错退出（code 9）与 1ms 杀树并发，spawnBounded 可能
    // 同时报 timedOut 与退出码——manifest 忠实记录 spawn 结果，不虚构 null。
  }, 10_000);

  it('中止运行（AbortSignal 预触发）：aborted=true', async () => {
    const work = path.join(tmp, 'mabort');
    await runNetlist('ngspice', NODE, net, {
      workDir: work, timeoutMs: 10_000, signal: AbortSignal.abort(),
    });
    const m = await readRunManifest(work);
    expect(m.aborted).toBe(true);
    expect(m.ok).toBe(false);
  });

  it('复用 workDir：stale manifest 被覆盖（不会把上一次的记录当成本次）', async () => {
    const work = path.join(tmp, 'mstale');
    await mkdir(work, { recursive: true });
    await writeFile(
      path.join(work, 'spicehappy-run.json'),
      JSON.stringify({ manifestVersion: 1, solverId: 'ngspice', ok: true }),
      'utf8',
    );
    await runNetlist('ngspice', NODE, net, { workDir: work, timeoutMs: 10_000 });
    const m = await readRunManifest(work);
    expect(m.ok).toBe(false); // 本次失败运行覆盖了旧的 ok:true
    expect(m.raw).toBeNull();
  });

  it('readRunManifest：缺失 → 抛错带路径；损坏 JSON / 缺字段 → 抛错', async () => {
    const empty = path.join(tmp, 'mempty');
    await mkdir(empty, { recursive: true });
    await expect(readRunManifest(empty)).rejects.toThrow(/no run manifest/);
    const corrupt = path.join(tmp, 'mcorrupt');
    await mkdir(corrupt, { recursive: true });
    await writeFile(path.join(corrupt, 'spicehappy-run.json'), '{not json', 'utf8');
    await expect(readRunManifest(corrupt)).rejects.toThrow(/invalid run manifest/);
    const badShape = path.join(tmp, 'mbadshape');
    await mkdir(badShape, { recursive: true });
    await writeFile(path.join(badShape, 'spicehappy-run.json'), JSON.stringify({ hello: 1 }), 'utf8');
    await expect(readRunManifest(badShape)).rejects.toThrow(/invalid run manifest/);
  });
});

describe('buildManifest 纯函数（成功产物形态）', () => {
  it('成功运行：raw/log/deps 产物字段齐全、ok=true、无 aborted', () => {
    const m = buildManifest({
      solverId: 'ltspice',
      solverExe: 'C:/LTspice/LTspice.exe',
      netlist: { name: 'rc.cir', sha256: 'a'.repeat(64) },
      ok: true,
      exitCode: 0,
      timedOut: false,
      durationMs: 1234,
      raw: { name: 'rc.raw', bytes: 4096, sha256: 'b'.repeat(64) },
      log: { name: 'rc.log', bytes: 512, sha256: 'c'.repeat(64) },
      deps: [{ name: 'sub/model.lib', bytes: 64, sha256: 'd'.repeat(64) }],
    });
    expect(m.manifestVersion).toBe(1);
    expect(m.ok).toBe(true);
    expect(m.raw).toEqual({ name: 'rc.raw', bytes: 4096, sha256: 'b'.repeat(64) });
    expect(m.log).toEqual({ name: 'rc.log', bytes: 512, sha256: 'c'.repeat(64) });
    expect(m.deps[0]!.name).toBe('sub/model.lib'); // 嵌套依赖保留相对子路径
    expect(m.aborted).toBeUndefined();
    expect(Number.isNaN(Date.parse(m.createdAt))).toBe(false);
  });

  it('失败形态：exitCode=null + timedOut/aborted 透传', () => {
    const m = buildManifest({
      solverId: 'ngspice',
      solverExe: 'ngspice',
      netlist: { name: 'x.cir', sha256: '0'.repeat(64) },
      ok: false,
      exitCode: null,
      timedOut: true,
      aborted: true,
      durationMs: 5,
      raw: null,
      log: null,
      deps: [],
    });
    expect(m.exitCode).toBeNull();
    expect(m.timedOut).toBe(true);
    expect(m.aborted).toBe(true);
  });
});

describe('消费方清理接线（审计 §5.5：消费完产物后清理）', () => {
  it('runOne：默认临时目录在返回前已清理；keep:true 则保留', async () => {
    await runOne(net, 'ngspice', {} as SpiceHappyConfig);
    expect(recorded.workDirs.length).toBeGreaterThan(0);
    for (const w of recorded.workDirs) expect(existsSync(w)).toBe(false);

    recorded.workDirs = [];
    await runOne(net, 'ngspice', {} as SpiceHappyConfig, { keep: true });
    for (const w of recorded.workDirs) expect(existsSync(w)).toBe(true);
    for (const w of recorded.workDirs) await rm(w, { recursive: true, force: true });
  }, 20_000);

  it('crossValidateByRun：每个求解器的默认临时目录消费后清理', async () => {
    await crossValidateByRun(net, ['ngspice', 'ltspice'], {} as SpiceHappyConfig);
    expect(recorded.workDirs).toHaveLength(2);
    for (const w of recorded.workDirs) expect(existsSync(w)).toBe(false);
  }, 30_000);

  it('CLI run：命令返回后默认临时目录已清理（打印的 workDir 是溯源记录）', async () => {
    const cfg = path.join(tmp, 'spicehappy.json');
    await writeFile(cfg, JSON.stringify({ solvers: {} }), 'utf8');
    const reports = await runCommand(net, { solver: 'ngspice', json: true, config: cfg });
    const printed = JSON.parse(logSpy.mock.calls[0]?.[0] as string) as Array<{ workDir: string }>;
    expect(printed).toEqual(reports);
    expect(existsSync(reports[0]!.workDir)).toBe(false);
  }, 20_000);

  it('CLI run --keep：目录保留', async () => {
    const cfg = path.join(tmp, 'spicehappy.json');
    await writeFile(cfg, JSON.stringify({ solvers: {} }), 'utf8');
    const reports = await runCommand(net, { solver: 'ngspice', json: true, keep: true, config: cfg });
    expect(existsSync(reports[0]!.workDir)).toBe(true);
    await rm(reports[0]!.workDir, { recursive: true, force: true });
  }, 20_000);
});
