/**
 * 审计 §3.1/§3.2 回归：外部展开不得破坏网表。
 *
 * 修复前行为（2026-10-03 审计实跑复现）：
 *  - 多字母 .param 名被拆散：`.param Rval=1k Cval=1u` → `.param R v a l=1k  C v a l=1u`
 *    （前瞻正则在标识符内部每个可到达 '=' 的后缀位置都切分）
 *  - 表达式引用被悬空：`.param R=1k` + `R1 1 0 {R*2}` 扫 R 后，定义被删、
 *    只剩 `{R*2}`，替换层也不注入新的 `.param R=...`
 *
 * 契约：覆盖目标 .param 赋值（保留定义行与其余赋值），{name} 引用按名替换
 * （大小写不敏感），表达式原样保留交给求解器求值。
 */
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { instantiateNetlist } from '../src/core/sweep/sweep.js';
import { runSweep } from '../src/core/sweep/run-sweep.js';

describe('instantiateNetlist 网表改写契约', () => {
  it('场景3.1：多字母参数名不被拆散，同行其余赋值保留', () => {
    const net = '.param Rval=1k Cval=1u\nR1 a b {Rval}\nC1 b 0 {Cval}\n';
    const out = instantiateNetlist(net, { Rval: 2000 });
    expect(out.split('\n')[0]).toBe('.param Rval=2k Cval=1u');
    expect(out).toContain('R1 a b 2k');
    expect(out).toContain('C1 b 0 {Cval}');
    expect(out).not.toMatch(/R v a l/);
  });

  it('场景3.2：表达式引用不悬空——定义被覆盖而非删除', () => {
    const net = '.param R=1k\nR1 1 0 {R*2}\n';
    const out = instantiateNetlist(net, { R: 2000 });
    expect(out).toContain('.param R=2k');
    expect(out).toContain('R1 1 0 {R*2}');
  });

  it('大小写不敏感：{RVAL} 引用与 .param rval= 定义都被覆盖', () => {
    const net = '.param rval=1k\nR1 a b {RVAL}\n';
    const out = instantiateNetlist(net, { Rval: 4700 });
    expect(out).toContain('.param rval=4.7k');
    expect(out).toContain('R1 a b 4.7k');
  });

  it('赋值等号两侧空格：.param Rval = 1k 正确覆盖且保留空格风格', () => {
    const net = '.param Rval = 1k Cval = 1u\nR1 a b {Rval}\n';
    const out = instantiateNetlist(net, { Rval: 3000 });
    expect(out.split('\n')[0]).toBe('.param Rval = 3k Cval = 1u');
  });

  it('非目标参数与无 .param 网表原样保留', () => {
    const net = 'R1 a b 1k\nC1 b 0 1u\n';
    expect(instantiateNetlist(net, { Rval: 2000 })).toBe(net);
  });
});

describe('runSweep 外部展开集成（写入求解器的网表）', () => {
  const captured = vi.hoisted(() => ({ paths: [] as string[] }));
  vi.mock('../src/solvers/registry.js', () => ({
    SOLVERS: {
      ngspice: {
        detect: async () => ({ id: 'ngspice', name: 'ngspice', exePath: 'fake', version: 'ngspice-46', available: true, problems: [] }),
        capabilities: { nativeStep: false },
      },
    },
  }));
  vi.mock('../src/core/sim/run.js', () => ({
    runNetlist: async (_id: unknown, _exe: unknown, netlistPath: string) => {
      captured.paths.push(netlistPath);
      return {
        solverId: 'ngspice', ok: false, exitCode: 2, timedOut: false, durationMs: 1,
        workDir: 'X:\\w', netlistPath, rawPath: null, logPath: null, stdout: '', stderr: '',
      };
    },
  }));

  it('写入的网表：.param 完整不拆散、.step 剥离、表达式保留', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'nw-'));
    const netlist = path.join(tmp, 'rc.net');
    await writeFile(
      netlist,
      '.step param Rval list 1k 2k\n.param Rval=1k Cval=1u\nR1 a b {Rval}\nC1 b 0 {Cval*Rval}\n',
      'utf8',
    );
    const res = await runSweep(netlist, {
      solver: 'ngspice',
      sweeps: [{ param: 'Rval', kind: 'list', values: [2000] }],
    });
    expect(res.accounting.failed).toBe(1); // 假 runner 失败——但网表已写出
    expect(captured.paths).toHaveLength(1);
    const written = await readFile(captured.paths[0]!, 'utf8');
    expect(written.split('\n').find((l) => l.startsWith('.param'))).toBe('.param Rval=2k Cval=1u');
    expect(written).toContain('R1 a b 2k');
    expect(written).toContain('C1 b 0 {Cval*Rval}');
    expect(written).not.toMatch(/\.step/);
    expect(written).not.toMatch(/R v a l/);
  });
});
