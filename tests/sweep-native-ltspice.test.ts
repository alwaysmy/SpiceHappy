/**
 * 审计 §5.5 真实端到端：LTspice 原生 .step 扫描的目录隔离 + run manifest。
 *
 * 实测机器：LTspice 26.0.2.1（known-path 探测）。LTspice 缺失时整组 skip
 * （无 LTspice 的机器仍全绿；mock 版隔离断言见 tests/sweep-isolation.test.ts）。
 *
 * 验证点：
 *  - native .step 注入网表与 raw/log/manifest 全部落在工具临时 workRoot，输入目录零新增
 *  - manifest 记录成功运行：ok:true / exitCode:0 / raw 产物的字节大小与 sha256 与实际文件一致
 *  - sweep 功能本身可用：f3db 随 R 反比（RC 一阶低通，f3db = 1/(2πRC)）
 */
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupWorkDir } from '../src/core/sim/workdir.js';
import { readRunManifest } from '../src/core/sim/manifest.js';
import { runSweep } from '../src/core/sweep/run-sweep.js';
import { SOLVERS } from '../src/solvers/registry.js';
import type { SpiceHappyConfig } from '../src/config.js';

const ltspiceInfo = await SOLVERS.ltspice.detect({} as SpiceHappyConfig);
const maybeDescribeReal = ltspiceInfo.available && ltspiceInfo.exePath ? describe : describe.skip;

const sha = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

let tmp: string;
const created: string[] = [];
afterEach(async () => {
  for (const d of created) await rm(d, { recursive: true, force: true });
  created.length = 0;
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

const RC_NET = [
  '* RC lowpass sweep (native .step e2e)',
  '.options plotwinsize=0',
  '.param Rval=1k Cval=1u',
  'Vin in 0 DC 0 AC 1',
  'R1 in out {Rval}',
  'C1 out 0 {Cval}',
  '.ac dec 20 1 1Meg',
  '.meas ac f3db WHEN mag(v(out))=0.7079',
  '.end',
].join('\n');

maybeDescribeReal('真实 LTspice native .step：隔离 + manifest（审计 §5.5）', () => {
  it('输入目录零新增；注入/raw/manifest 落临时 workRoot；manifest 哈希与实际文件一致', async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'nativelt-in-'));
    const net = path.join(tmp, 'rc_sweep.net');
    await writeFile(net, RC_NET, 'utf8');
    const before = readdirSync(tmp).sort();

    const res = await runSweep(net, {
      solver: 'ltspice',
      sweeps: [{ param: 'Rval', kind: 'list', values: [1000, 10000] }],
      timeoutMs: 120_000,
      config: {} as SpiceHappyConfig,
    });
    created.push(res.workRoot);

    // sweep 功能可用：2/2 完成，f3db ∝ 1/R（1k→159Hz，10k→15.9Hz）
    expect(res.accounting).toEqual({ requested: 2, completed: 2, failed: 0, noMeasures: 0 });
    const f1k = res.report.samples[0]!.measures['f3db']!;
    const f10k = res.report.samples[1]!.measures['f3db']!;
    expect(f1k / f10k).toBeCloseTo(10, 1);

    // 输入目录零污染（修复前这里会多出 rc_sweep__sweep.net/.raw/.log）
    expect(readdirSync(tmp).sort()).toEqual(before);

    // 注入网表与产物都在工具临时根
    expect(existsSync(path.join(res.workRoot, 'rc_sweep__sweep.net'))).toBe(true);
    expect(existsSync(path.join(res.workRoot, 'rc_sweep__sweep.raw'))).toBe(true);
    expect(existsSync(path.join(res.workRoot, 'rc_sweep__sweep.log'))).toBe(true);

    // manifest：成功运行记录 + 产物哈希与实际文件一致
    const m = await readRunManifest(res.workRoot);
    expect(m.ok).toBe(true);
    expect(m.exitCode).toBe(0);
    expect(m.solverId).toBe('ltspice');
    expect(m.solverExe).toBe(ltspiceInfo.exePath);
    expect(m.timedOut).toBe(false);
    expect(m.netlist.name).toBe('rc_sweep__sweep.net');
    expect(m.netlist.sha256).toBe(sha(await readFile(path.join(res.workRoot, 'rc_sweep__sweep.net'), 'utf8')));
    expect(m.raw).not.toBeNull();
    const rawBuf = await readFile(path.join(res.workRoot, 'rc_sweep__sweep.raw'));
    expect(m.raw!.bytes).toBe(rawBuf.byteLength);
    expect(m.raw!.sha256).toBe(sha(rawBuf));

    // 临时根已登记，消费完可清理
    expect(await cleanupWorkDir({ workDir: res.workRoot })).toBe(true);
    expect(existsSync(res.workRoot)).toBe(false);
  }, 180_000);
});
