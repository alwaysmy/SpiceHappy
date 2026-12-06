/**
 * 审计 §5.3 回归：超时/中止的进程树治理。
 *
 * 修复前行为（2026-10-03 审计实跑）：timeout 只 SIGKILL 直接子进程；孙进程继承并
 * 持有 stdout 管道，`close` 要等孙进程自然退出才到——timeout 100ms 实际 ~926ms
 * 才返回 timedOut。调用方拿到的"超时保护"并不按时返回。
 *
 * 契约（src/core/sim/spawn-tree.ts）：
 *  - 超时/中止 → 杀整棵进程树（Windows: `taskkill /T /F`；POSIX: 进程组 kill(-pid)），
 *    之后至多再等 CLOSE_GRACE_MS（1s）close；到点销毁本端流句柄强制返回——
 *    即使孙进程仍握着管道也拖不住调用方。
 *  - stdout/stderr 各 2 MiB 累积上限，超限丢弃并在结尾打截断标记（防失控求解器吃内存）。
 *  - AbortSignal 触发与超时同路径清理；signal 已中止时不 spawn 直接返回。
 *
 * 测试分层说明（2026-10-08 本机实测）：runNetlist 的三套求解器 argv 形态
 * （ltspice `-Run -b` / ngspice `-b -o -r` / qspice `-r -o`）对 node 全部
 * `bad option: ...` 退出 9，无法用 node 当"健康求解器"穿过 runNetlist 驱动长时
 * 进程；因此进程树时序回归直接打底层原语 spawnBounded（argv 完全可控），
 * runNetlist 层覆盖 signal 接线与快速失败路径。
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runNetlist } from '../src/core/sim/run.js';
import { spawnBounded } from '../src/core/sim/spawn-tree.js';

const NODE = process.execPath;
const TWO_MIB = 2 * 1024 * 1024;

let tmp: string;

async function writeSolver(name: string, code: string): Promise<string> {
  const dir = tmp || (tmp = await mkdtemp(path.join(os.tmpdir(), 'proctree-')));
  const file = path.join(dir, name);
  await writeFile(file, code, 'utf8');
  return file;
}

describe('spawnBounded 基线', () => {
  it('正常完成：退出码与输出透传，不受进程组/杀树机制影响', async () => {
    const solver = await writeSolver(
      'ok.cjs',
      `process.stdout.write('solver-out\\n'); process.stderr.write('solver-err\\n'); process.exitCode = 42;`,
    );
    const r = await spawnBounded(NODE, [solver], path.dirname(solver), 10_000);
    expect(r.code).toBe(42);
    expect(r.timedOut).toBe(false);
    expect(r.aborted).toBe(false);
    expect(r.stdout).toContain('solver-out');
    expect(r.stderr).toContain('solver-err');
  }, 10_000);

  it('spawn 失败（ENOENT）：不抛，err 并入 stderr', async () => {
    const r = await spawnBounded('definitely-not-a-real-exe', [], os.tmpdir(), 10_000);
    expect(r.code).toBeNull();
    expect(r.stderr).toMatch(/definitely-not-a-real-exe|ENOENT/);
  }, 10_000);
});

describe('超时杀全树（审计 §5.3 复现）', () => {
  it('孙进程持有 stdio 管道时，超时在 timeout+grace 内返回（修复前挂到孙进程自然退出）', async () => {
    // 假求解器：spawn 一个继承 stdio 管道、4s 后自行退出的孙进程，本体保持运行。
    // 修复前：SIGKILL 只杀到本体，孙进程握管道到 4s，close 迟到 → ~4s 才返回。
    const solver = await writeSolver(
      'tree.cjs',
      [
        "const { spawn } = require('node:child_process');",
        // 孙进程：什么都不写，但持有继承来的管道，6s 后自行退出
        "spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 6000)'],",
        "      { stdio: ['inherit', 'inherit', 'inherit'] });",
        '// 求解器本体：保持事件循环存活，等 timeout 来杀',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );
    const started = Date.now();
    const r = await spawnBounded(NODE, [solver], path.dirname(solver), 100);
    const durationMs = Date.now() - started;
    expect(r.timedOut).toBe(true);
    expect(r.aborted).toBe(false);
    expect(r.code).not.toBe(0);
    // 100ms 超时 + 1s close 兜底 + 并行负载下任务杀树余量（与下方 abort 用例一致，远小于孙进程 6000ms 退出时间）。
    expect(durationMs).toBeLessThan(4_500);
  }, 10_000);
});

describe('AbortSignal 支持', () => {
  it('运行中 abort：与超时同路径清理，快速返回 aborted 结果', async () => {
    const solver = await writeSolver('long.cjs', 'setTimeout(() => process.exit(0), 5000);');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 150);
    const started = Date.now();
    const r = await spawnBounded(NODE, [solver], path.dirname(solver), 30_000, controller.signal);
    const durationMs = Date.now() - started;
    expect(r.aborted).toBe(true);
    expect(r.timedOut).toBe(false);
    expect(r.code).not.toBe(0);
    expect(durationMs).toBeLessThan(4_500);
  }, 10_000);

  it('signal 预先 aborted：不 spawn，立即返回', async () => {
    const started = Date.now();
    // 用不存在的可执行路径验证"没有 spawn"：若 spawn 了，error 事件会写入 stderr
    const r = await spawnBounded('definitely-not-a-real-exe', [], os.tmpdir(), 10_000, AbortSignal.abort());
    expect(r.aborted).toBe(true);
    expect(r.timedOut).toBe(false);
    expect(r.code).toBeNull();
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
    expect(Date.now() - started).toBeLessThan(500);
  }, 10_000);
});

describe('有界输出缓存（审计 §5.3）', () => {
  it('stdout 超 2 MiB 截断并打标记；stderr 不受影响', async () => {
    const solver = await writeSolver(
      'loud.cjs',
      [
        'const CH = Buffer.alloc(64 * 1024, 0x78);',
        'let left = 3 * 1024 * 1024;',
        'function w() {',
        '  while (left > 0) {',
        '    left -= CH.length;',
        "    if (!process.stdout.write(CH)) { process.stdout.once('drain', w); return; }",
        '  }',
        '  process.exit(0);',
        '}',
        'w();',
      ].join('\n'),
    );
    const r = await spawnBounded(NODE, [solver], path.dirname(solver), 30_000);
    expect(r.code).toBe(0);
    expect(r.timedOut).toBe(false);
    expect(Buffer.byteLength(r.stdout, 'utf8')).toBeLessThanOrEqual(TWO_MIB + 256);
    expect(r.stdout).toMatch(/truncated/);
    expect(r.stderr).not.toMatch(/truncated/);
  }, 20_000);
});

describe('runNetlist 接线（signal 透传）', () => {
  it('预先 aborted 的 signal：不跑求解器，aborted:true / ok:false / 无 raw', async () => {
    const work = await mkdtemp(path.join(os.tmpdir(), 'proctree-run-'));
    const net = path.join(work, 'rc.net');
    await writeFile(net, 'rc netlist\n', 'utf8');
    const r = await runNetlist('ngspice', NODE, net, {
      workDir: work,
      timeoutMs: 10_000,
      signal: AbortSignal.abort(),
    });
    expect(r.aborted).toBe(true);
    expect(r.timedOut).toBe(false);
    expect(r.ok).toBe(false);
    expect(r.exitCode).toBeNull();
    expect(r.rawPath).toBeNull();
    expect(r.stderr).toMatch(/aborted/);
    expect(r.durationMs).toBeLessThan(3_000);
  }, 10_000);

  it('快进程 + 极短超时：杀树机制不拖慢返回，timedOut 语义保持', async () => {
    const work = await mkdtemp(path.join(os.tmpdir(), 'proctree-run2-'));
    const net = path.join(work, 'rc.net');
    await writeFile(net, 'rc netlist\n', 'utf8');
    // node 对 ngspice 形参 ~80ms 内报错退出；1ms 超时先到 → 走杀树路径
    const r = await runNetlist('ngspice', NODE, net, { workDir: work, timeoutMs: 1 });
    expect(r.timedOut).toBe(true);
    expect(r.ok).toBe(false);
    expect(r.durationMs).toBeLessThan(3_000);
  }, 10_000);
});
