/**
 * 审计 §5.1/§5.2 回归：runner 的依赖随行与产物归属。
 *
 * 修复前行为（2026-10-03 审计复现，假求解器）：
 *  - .include model.lib 相对引用：网表复制进新 cwd 后依赖不存在（只复制了网表本体）
 *  - 预先放入 workDir 的合法 stale.raw：求解器这次不写 raw 也 ok:true 并读出旧数据
 *
 * 契约：相对 .include/.lib 依赖（含嵌套）随行复制、保持相对路径；复用 workDir 时
 * 预先清掉本次期望路径上的 raw/log——产物要么属于本次调用，要么不存在。
 *
 * 说明：用 node.exe 当假求解器（对求解器形参数报错快退）——复制/清理发生在
 * spawn 之前，不受求解器成败影响；"新生 raw 被接受"的正向路径由 run-semantics
 * 与真实 smoke golden 覆盖。
 */
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runNetlist } from '../src/core/sim/run.js';

const NODE = process.execPath;

describe('依赖随行（审计 §5.1）', () => {
  it('相对 .include 与嵌套依赖复制进 workDir，保持相对路径', async () => {
    const src = await mkdtemp(path.join(os.tmpdir(), 'dep-src-'));
    const work = await mkdtemp(path.join(os.tmpdir(), 'dep-work-'));
    await mkdir(path.join(src, 'sub'), { recursive: true });
    await writeFile(path.join(src, 'model.lib'), '* model library\n.include sub/other.lib\n', 'utf8');
    await writeFile(path.join(src, 'sub', 'other.lib'), '* nested library\n', 'utf8');
    const net = path.join(src, 'rc.net');
    await writeFile(net, 'rc netlist\n.include model.lib\n', 'utf8');

    const r = await runNetlist('ngspice', NODE, net, { workDir: work, timeoutMs: 10_000 });
    // node 对 ngspice 形参报错 → ok:false 预期；但依赖应已随行
    expect(r.deps).toHaveLength(2);
    const copiedMain = await readFile(path.join(work, 'model.lib'), 'utf8');
    expect(copiedMain).toContain('model library');
    const copiedNested = await readFile(path.join(work, 'sub', 'other.lib'), 'utf8');
    expect(copiedNested).toContain('nested library');
  });

  it('绝对路径引用不复制、不报错（交由求解器语义处理）', async () => {
    const src = await mkdtemp(path.join(os.tmpdir(), 'dep-src2-'));
    const work = await mkdtemp(path.join(os.tmpdir(), 'dep-work2-'));
    const net = path.join(src, 'rc.net');
    await writeFile(net, `.include C:/definitely/absolute/model.lib\n`, 'utf8');
    const r = await runNetlist('ngspice', NODE, net, { workDir: work, timeoutMs: 10_000 });
    expect(r.deps).toHaveLength(0);
  });
});

describe('产物归属本次调用（审计 §5.2）', () => {
  it('复用 workDir 时的 stale raw/log 被预清：求解器未产出 → rawPath 为 null', async () => {
    const src = await mkdtemp(path.join(os.tmpdir(), 'stale-src-'));
    const work = await mkdtemp(path.join(os.tmpdir(), 'stale-work-'));
    const net = path.join(src, 'rc.net');
    await writeFile(net, 'rc netlist\n', 'utf8');
    // 伪造上一次运行遗留的"合法"raw 与 log
    await writeFile(path.join(work, 'rc.raw'), 'Title: stale\n', 'utf8');
    await writeFile(path.join(work, 'rc.log'), 'old log\n', 'utf8');

    const r = await runNetlist('ngspice', NODE, net, { workDir: work, timeoutMs: 10_000 });
    expect(r.ok).toBe(false);          // 假求解器失败
    expect(r.rawPath).toBeNull();      // 修复前：读出 stale raw 并 ok:true
    expect(r.logPath).toBeNull();
  });
});
