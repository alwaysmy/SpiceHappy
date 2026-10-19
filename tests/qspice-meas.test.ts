/**
 * QSPICE .meas 链路回归（2026-10-09 实测修复）。
 *
 * 背景：QSPICE 的 .meas 不由 QSPICE64 仿真内核执行（只把语句嵌入 .qraw 作
 * plot suggestion）；真正测量由同目录 QPOST.exe 后处理完成（QSPICE.chm
 * "Measure Statements" 节）。且 QPOST 把结果写到 **stderr** 管道（终端手动跑
 * 时 stdout/stderr 混流不可辨，node 管道下现形）。
 *
 * 修复链路：runner 仿真成功后追加 QPOST（`QPOST.exe <netlist> -r <qraw>`，
 * 网表为位置参数必须在前），stdout+stderr 并入 log；sweep 按 qspice 方言
 * 分派 parseQspiceMeasLog。
 *
 * 方言（实测 QSPICE 2026-09 build / QPOST）：
 *   单值：  `.meas ac name ...:` + `     (   158.808,         0)`
 *   多步：  语句行 + `   1 (   158.808,         0)`（step 号前缀，每步一行）
 *   失败：  值位置为 nan（如 when 无穿越）
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseQspiceMeasLog } from '../src/core/sweep/stats.js';
import { runNetlist } from '../src/core/sim/run.js';
import { probeQspiceRunnable } from '../src/solvers/qspice.js';

const QSPICE = 'C:\\Program Files\\QSPICE\\QSPICE64.exe';
const QPOST = 'C:\\Program Files\\QSPICE\\QPOST.exe';
// 真实性门禁：exe 存在 ≠ 能跑。QSPICE 免费 beta 到期后仍能启动，但对任何网表
// 立刻退非零并打印 "This beta software has expired."（2026-10-20 本机实测），
// 因此这里跑一次最小 .op 网表探针；不可用则整组 skip（而不是 FAIL）。
const qspiceProbe = await (async () => {
  if (!existsSync(QSPICE) || !existsSync(QPOST)) {
    return { ok: false, reason: 'QSPICE64.exe 或 QPOST.exe 不存在' };
  }
  return probeQspiceRunnable(QSPICE, { timeoutMs: 30_000 });
})();
const haveQspice = qspiceProbe.ok;
if (!haveQspice) {
  // 让 CI/本机日志能看出是"环境不可用"而不是"链路坏了"。
  console.info(`[qspice-meas] 真实链路整组 skip：${qspiceProbe.reason ?? 'QSPICE unavailable'}`);
}

describe('parseQspiceMeasLog 方言（纯函数）', () => {
  it('单值形态：语句回显 + (value, phase)', () => {
    const log = [
      '.meas ac f3db when mag(v(out))=0.7079:',
      '     (   158.808,         0)',
    ].join('\n');
    const r = parseQspiceMeasLog(log);
    expect(r.samples).toHaveLength(1);
    expect(r.samples[0]!.measures['f3db']).toBeCloseTo(158.808, 6);
  });

  it('多步形态：每步一行带 step 号，全部进入样本', () => {
    const log = [
      '.meas ac f3db when mag(v(out))=0.7079:',
      '   1 (   158.808,         0)',
      '   2 (   15.8808,         0)',
      '.meas ac gain_dc find mag(v(out)) at=1:',
      '   1 (   0.99998,         0)',
      '   2 (   0.998032,         0)',
    ].join('\n');
    const r = parseQspiceMeasLog(log);
    expect(r.samples).toHaveLength(2);
    expect(r.samples[0]!.measures['f3db']).toBeCloseTo(158.808, 6);
    expect(r.samples[1]!.measures['f3db']).toBeCloseTo(15.8808, 6);
    expect(r.samples[0]!.measures['gain_dc']).toBeCloseTo(0.99998, 6);
    expect(r.samples[1]!.measures['gain_dc']).toBeCloseTo(0.998032, 6);
    expect(r.stats['f3db']!.n).toBe(2);
  });

  it("失败步（nan）：该步缺失不产生样本，其余步保留", () => {
    const log = [
      '.meas ac never when mag(v(out))=1.5:',
      '   1 (       nan,         0)',
      '   2 (   158.808,         0)',
    ].join('\n');
    const r = parseQspiceMeasLog(log);
    // nan 步不产生样本（与 ngspice/LTspice 的缺失语义一致）；step2 保留
    expect(r.samples).toHaveLength(1);
    expect(r.samples[0]!.step).toBe(2);
    expect(r.samples[0]!.measures['never']).toBeCloseTo(158.808, 6);
  });

  it('空/无关日志：无样本', () => {
    expect(parseQspiceMeasLog('1 of 2 steps: .step rval=1000\n').samples).toHaveLength(0);
    expect(parseQspiceMeasLog('').samples).toHaveLength(0);
  });

  it('与 LTspice 方言互不误吞：LTspice Measurement 表不产出样本', () => {
    const ltLog = [
      'Measurement: f3db',
      '  step\tVALUE',
      '  1\t158.800',
      '  2\t15.800',
    ].join('\n');
    expect(parseQspiceMeasLog(ltLog).samples).toHaveLength(0);
  });
});

describe('QSPICE 真实端到端（缺失自动 skip）', () => {
  it.skipIf(!haveQspice)('含 .meas 的网表：QSPICE64→QPOST 两步链路把测量并入 log', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'qspice-meas-'));
    const net = path.join(tmp, 't.net');
    await writeFile(
      net,
      [
        '* qspice e2e',
        '.param Rval=1k Cval=1u',
        'V1 in 0 AC 1',
        'R1 in out {Rval}',
        'C1 out 0 {Cval}',
        '.ac dec 20 1 1meg',
        '.meas ac f3db when mag(v(out))=0.7079',
        '.end',
        '',
      ].join('\n'),
      'utf8',
    );
    const r = await runNetlist('qspice', QSPICE, net, { keepWorkDir: true, timeoutMs: 60_000 });
    expect(r.ok).toBe(true);
    expect(r.rawPath).toBeTruthy();
    const { readFile } = await import('node:fs/promises');
    const log = r.logPath ? await readFile(r.logPath, 'utf8') : '';
    expect(log).toMatch(/\.meas ac f3db/);
    // RC 低通 -3dB 理论 159.155Hz；QSPICE 实测 158.808（与 LTspice 158.800 一致量级）
    expect(log).toMatch(/\(\s*1\d\d\.\d+,/);
    // 方言解析器能从真实 log 提取样本
    const parsed = parseQspiceMeasLog(log);
    expect(parsed.samples).toHaveLength(1);
    expect(parsed.samples[0]!.measures['f3db']!).toBeGreaterThan(100);
    expect(parsed.samples[0]!.measures['f3db']!).toBeLessThan(200);
  }, 60_000);
});

describe('QSPICE 可用性探针（probeQspiceRunnable）', () => {
  it('不存在的 exe → 不可运行', async () => {
    const { isQspiceRunnable } = await import('../src/solvers/qspice.js');
    expect(await isQspiceRunnable('C:\\nope\\definitely-not-here\\QSPICE64.exe')).toBe(false);
  });

  it('本机 exe 存在时探针给出明确结论（ok 或可读原因；过期 beta 必须被识别）', async () => {
    if (!existsSync(QSPICE)) {
      expect(qspiceProbe.ok).toBe(false);
      return;
    }
    // 顶层探针已跑过一次；这里断言其结论形态（避免再起一次子进程）。
    if (!qspiceProbe.ok) {
      expect(qspiceProbe.reason ?? '').toMatch(/expired|exited|timed out|no probe/i);
    } else {
      expect(qspiceProbe.reason).toBeUndefined();
    }
  });
});
