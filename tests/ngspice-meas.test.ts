/**
 * 审计 §3.3 回归：ngspice 原生测量的调用方式与方言日志解析。
 *
 * 修复前行为（2026-10-08 实测复现，仓库内置 ngspice 46）：
 *  - runner 固定 `-b -o log -r raw net`：log 明示
 *    "No .measure possible in batch mode (-b) with -r rawfile set!"，
 *    .meas 结果全部丢失；parseSweepLog 又只认 LTspice 格式 → sweep 全部 no-measures
 *  - `sweep rc_sweep.net -s ngspice`：7/7 组合 "solver exited 0 but no measurements
 *    parsed from log"，report.samples 为空
 *
 * 修复契约：
 *  - parseNgspiceMeasLog 独立解析 ngspice 方言（`name = value` 行，排除 failed!）
 *  - buildNgspiceControlNetlist 把含 .meas 的网表改写为 .control 控制流
 *    （分析 → write raw → meas），无 .meas / 已有 .control 时返回 null 不改写
 *  - 真实 ngspice 端到端：一次运行同时拿到波形（raw 可解析）与测量（log 可解析）
 *
 * 真实二进制测试：仓库内置 tools/ngspice 缺失时整组 skip（无 ngspice 的机器仍全绿）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildNgspiceControlNetlist } from '../src/core/sim/ngspice-control.js';
import { runNetlist } from '../src/core/sim/run.js';
import { parseNgspiceMeasLog } from '../src/core/sweep/stats.js';
import { runSweep } from '../src/core/sweep/run-sweep.js';
import { parseRaw } from '../src/core/raw/parse.js';

// ---- 真实二进制定位与可执行性探测（缺失/不可执行 → skip） ----
// CI 首跑教训（2026-10-09）：vendored ngspice 是 Windows PE，在 ubuntu runner 上
// 文件存在但无法执行——只查存在会导致假失败。skip 条件必须含真实执行探测。
const NGSPICE_CANDIDATES = [
  path.resolve('tools/ngspice/Spice64/bin/ngspice_con.exe'),
  path.resolve('tools/ngspice/bin/ngspice_con.exe'),
];
const NGSPICE = await (async () => {
  for (const p of NGSPICE_CANDIDATES) {
    if (!existsSync(p)) continue;
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    try {
      await promisify(execFile)(p, ['-v'], { timeout: 15_000 });
      return p; // 能执行且报版本 → 本机真实可用
    } catch {
      // 文件在但跑不了（跨平台 PE 等）→ 继续找下一个候选
    }
  }
  return null;
})();
const maybeDescribeReal = NGSPICE ? describe : describe.skip;

// 真实日志样本（2026-10-08 实测 ngspice 46，RC 1k/1u AC，两条例子 .meas）
const REAL_LOG = [
  '',
  'Note: No compatibility mode selected!',
  '',
  'Circuit: * RC lowpass AC — .meas experiment (current runner form)',
  '',
  'Doing analysis at TEMP = 27.000000 and TNOM = 27.000000',
  '',
  'Using SPARSE 1.3 as Direct Linear Solver',
  '',
  'No. of Data Rows : 121',
  'f3db                =  1.58808e+02',
  'gain_dc             =  9.99980e-01',
  '',
  'ASCII raw file "rc.raw"',
  'ngspice-46 done',
  '',
  'Total analysis time (seconds) = 0.0010291',
  '',
  'Total elapsed time (seconds) = 0.624 ',
  '',
  'Total DRAM available = 32454.801 MB.',
  'DRAM currently available = 11303.375 MB.',
  'Maximum ngspice program size =   10.129 MB.',
  'Current ngspice program size =   10.129 MB.',
  '',
].join('\n');

// 失败形态实测样本：WHEN 找不到穿越点 / FIND 的 AT 越界
const FAILED_LOG = [
  'No. of Data Rows : 121',
  'f3db                =  1.58808e+02',
  '',
  'Error: measure  never  when(WHEN) : out of interval',
  '',
  'Error: measure  g_at_bad  find(AT) : out of interval',
  ' meas ac never when __shm1=99 failed!',
  '',
  'gain_dc             =  9.99980e-01',
  ' meas ac g_at_bad find __shm1 at=1e9 failed!',
  '',
].join('\n');

// PARAM 翻译载体：let + print 的输出（实测 print 亦为 name = value 形态）
const PRINT_LOG = ['f3db = 1.588080e+02', 'ratio = 1.022079e+01', ''].join('\n');

describe('parseNgspiceMeasLog：ngspice 方言日志解析', () => {
  it('解析 name = value 行为单样本（实测日志）', () => {
    const rep = parseNgspiceMeasLog(REAL_LOG);
    expect(rep.samples).toHaveLength(1);
    expect(rep.samples[0]!.measures['f3db']).toBeCloseTo(158.808, 3);
    expect(rep.samples[0]!.measures['gain_dc']).toBeCloseTo(0.99998, 7);
    expect(rep.stats['f3db']!.n).toBe(1);
    expect(rep.stats['gain_dc']!.mean).toBeCloseTo(0.99998, 7);
  });

  it('failed! 与 Error: measure 行对应的名称被排除，不产出假样本', () => {
    const rep = parseNgspiceMeasLog(FAILED_LOG);
    expect(rep.samples).toHaveLength(1);
    expect(rep.samples[0]!.measures['f3db']).toBeCloseTo(158.808, 3);
    expect(rep.samples[0]!.measures['gain_dc']).toBeCloseTo(0.99998, 7);
    expect(rep.samples[0]!.measures['never']).toBeUndefined();
    expect(rep.samples[0]!.measures['g_at_bad']).toBeUndefined();
  });

  it('ngspice 日志的统计/内存行不会被误认为测量值', () => {
    const rep = parseNgspiceMeasLog(REAL_LOG);
    const names = Object.keys(rep.samples[0]!.measures);
    expect(names.sort()).toEqual(['f3db', 'gain_dc']);
  });

  it('print 输出（PARAM 翻译载体）同格式可解析', () => {
    const rep = parseNgspiceMeasLog(PRINT_LOG);
    expect(rep.samples[0]!.measures['ratio']).toBeCloseTo(10.22079, 4);
  });

  it('空日志 / 无测量日志 → 零样本（不再回落到 LTspice 格式猜测）', () => {
    expect(parseNgspiceMeasLog('').samples).toHaveLength(0);
    // LTspice 冒号格式不是 ngspice 方言，必须返回空而非误读
    expect(parseNgspiceMeasLog('f3db: mag(v(out))=0.7079 AT 159.155\n').samples).toHaveLength(0);
  });
});

const RC_SWEEP_NET = [
  '* RC lowpass sweep demo',
  '.param Rval=1k Cval=1u',
  'Vin in 0 DC 0 AC 1',
  'R1 in out {Rval}',
  'C1 out 0 {Cval}',
  '.ac dec 20 1 1Meg',
  '.meas ac f3db WHEN mag(v(out))=0.7079',
  '.meas ac gain_dc FIND mag(v(out)) AT=1',
  '.end',
].join('\n');

describe('buildNgspiceControlNetlist：.control 控制流改写', () => {
  it('含 .meas 的网表改写为控制流：分析→write raw→let+meas，.meas 行从正文移除', () => {
    const out = buildNgspiceControlNetlist(RC_SWEEP_NET, 'rc__ngmeas.raw');
    expect(out).not.toBeNull();
    // .meas 行移出正文（实测 E10：留着会双重执行且产出假 0 值行）
    expect(out!.split(/\r?\n/).some((l) => /^\s*\.meas/i.test(l))).toBe(false);
    // 控制流骨架
    expect(out).toContain('.control');
    expect(out).toContain('set filetype=ascii');
    expect(out).toContain('set appendwrite');
    expect(out).toContain('ac dec 20 1 1Meg');
    expect(out).toContain('write rc__ngmeas.raw all');
    expect(out).toContain('quit');
    expect(out).toContain('.endc');
    // 表达式翻译：mag(v(out)) 不再出现在 meas 命令里，替换为 let 向量
    const measLines = out!.split(/\r?\n/).filter((l) => /^\s*meas\b/i.test(l));
    expect(measLines).toHaveLength(2);
    expect(out).toMatch(/^let __shm\d+ = mag\(v\(out\)\)$/m);
    expect(out).toMatch(/^meas ac f3db when __shm\d+=0\.7079$/im);
    expect(out).toMatch(/^meas ac gain_dc find __shm\d+ at=1$/im);
    // epilogue 位于 .end 之前
    expect(out!.indexOf('.control')).toBeLessThan(out!.indexOf('.end'));
    expect(out!.trimEnd().endsWith('.end')).toBe(true);
  });

  it('无 .meas 的网表不改写（保持 -r 直写 raw 的快路径）', () => {
    const net = RC_SWEEP_NET.split(/\r?\n/).filter((l) => !/\.meas/i.test(l)).join('\n');
    expect(buildNgspiceControlNetlist(net, 'x.raw')).toBeNull();
  });

  it('已有 .control 的网表不改写（用户控制流优先，实测 -r 会被 ngspice 忽略）', () => {
    const net = `${RC_SWEEP_NET}\n.control\nquit\n.endc\n`;
    expect(buildNgspiceControlNetlist(net, 'x.raw')).toBeNull();
  });

  it('多分析网表：meas 紧跟所属分析执行（后续分析会顶掉当前 plot，实测 E8）', () => {
    const net = [
      'Vin in 0 DC 0 AC 1 PULSE(0 1 0 1u 1u 5m 10m)',
      'R1 in out 1k',
      'C1 out 0 1u',
      '.ac dec 10 1 100k',
      '.tran 10u 10m',
      '.meas ac f3db WHEN mag(v(out))=0.7079',
      '.meas tran t50 WHEN v(out)=0.5',
      '.end',
    ].join('\n');
    const out = buildNgspiceControlNetlist(net, 'm.raw')!;
    const lines = out.split(/\r?\n/);
    const idx = (pred: (l: string) => boolean): number => lines.findIndex(pred);
    const iAc = idx((l) => /^ac dec 10 1 100k$/.test(l));
    const iTran = idx((l) => /^tran 10u 10m$/.test(l));
    const iAcMeas = idx((l) => /^meas ac f3db/.test(l));
    const iTranMeas = idx((l) => /^meas tran t50/.test(l));
    expect(iAc).toBeGreaterThanOrEqual(0);
    expect(iTran).toBeGreaterThan(iAc);
    expect(iAcMeas).toBeGreaterThan(iAc);
    expect(iAcMeas).toBeLessThan(iTran); // ac 的 meas 必须在 tran 启动前
    expect(iTranMeas).toBeGreaterThan(iTran);
    // 每个分析各 write 一次（appendwrite 拼接多 plot）
    expect(lines.filter((l) => /^write m\.raw all$/.test(l))).toHaveLength(2);
  });

  it('TRIG/TARG 多表达式全部 let 绑定；PARAM 翻译为 let+print', () => {
    const net = [
      'Vin in 0 PULSE(0 1 0 1u 1u 5m 10m)',
      'R1 in out 1k',
      'C1 out 0 1u',
      '.tran 10u 10m',
      '.meas tran tdiff TRIG v(in)=0.5 RISE=1 TARG v(out)=0.5 FALL=1',
      '.meas tran trise PARAM "tdiff*2"',
      '.end',
    ].join('\n');
    const out = buildNgspiceControlNetlist(net, 'p.raw')!;
    expect(out).toMatch(/^let __shm\d+ = v\(in\)$/m);
    expect(out).toMatch(/^let __shm\d+ = v\(out\)$/m);
    expect(out).toMatch(
      /^meas tran tdiff trig __shm\d+=0\.5 rise=1 targ __shm\d+=0\.5 fall=1$/im,
    );
    // PARAM：表达式求值由 let 完成，结果经 print 以 name = value 落进 log
    expect(out).toMatch(/^let trise = \(tdiff\*2\)$/m);
    expect(out).toMatch(/^print trise$/m);
  });

  it('.measure 长拼写同样识别', () => {
    const net = RC_SWEEP_NET.replace('.meas ac f3db', '.MEASURE ac f3db');
    expect(buildNgspiceControlNetlist(net, 'x.raw')).not.toBeNull();
  });
});

// ---- 真实 ngspice 端到端（二进制缺失则整组 skip） ----
let tmpDirs: string[] = [];
afterEach(async () => {
  for (const d of tmpDirs) await rm(d, { recursive: true, force: true });
  tmpDirs = [];
});

async function newTmp(prefix: string): Promise<string> {
  const d = await mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

const AC_NET = RC_SWEEP_NET; // 1k/1u：f3db 理论 159.155 Hz

maybeDescribeReal('真实 ngspice：一次运行同时产出波形与测量（审计 §3.3）', () => {
  it('runNetlist：AC + .meas → raw 可解析 + log 有 f3db/gain_dc，log 无 -b 批量模式拒测声明', async () => {
    const work = await newTmp('ngmeas-run-');
    const net = path.join(work, 'rc.net');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(net, AC_NET, 'utf8');

    const r = await runNetlist('ngspice', NGSPICE!, net, { workDir: work, timeoutMs: 30_000 });
    expect(r.ok).toBe(true);
    expect(r.rawPath).not.toBeNull();
    expect(r.logPath).not.toBeNull();
    // 修复前（-b -r 组合）log 里是这句拒测声明，测量全丢
    const logText = readFileSync(r.logPath!, 'utf8');
    expect(logText).not.toContain('No .measure possible in batch mode');
    const rep = parseNgspiceMeasLog(logText);
    expect(rep.samples[0]!.measures['f3db']).toBeCloseTo(159.155, 0); // 网格分辨率内
    expect(rep.samples[0]!.measures['gain_dc']).toBeCloseTo(1.0, 3);
    // 波形同样完整（v(out) 复数序列，121 点）
    const raw = parseRaw(readFileSync(r.rawPath!));
    expect(raw.dialect).toBe('ngspice');
    const plot = raw.plots.find((p) => p.plotname === 'AC Analysis');
    expect(plot).toBeDefined();
    expect(plot!.nPoints).toBeGreaterThan(100);
    expect(plot!.variables.map((v) => v.name)).toContain('v(out)');
  }, 60_000);

  it('runNetlist：tran + .meas（FIND AT / WHEN）→ 与 RC 理论值一致', async () => {
    const work = await newTmp('ngmeas-tran-');
    const net = path.join(work, 'rc.net');
    const { writeFile } = await import('node:fs/promises');
    // τ = 1k×1u = 1ms；5ms 时 1-e^-5 = 0.99326；v=0.5 时刻 τ·ln2 = 693.1us
    await writeFile(
      net,
      [
        '* RC step response',
        'Vin in 0 PULSE(0 1 0 1u 1u 5m 10m)',
        'R1 in out 1k',
        'C1 out 0 1u',
        '.tran 10u 6m',
        '.meas tran vfinal FIND v(out) AT=5m',
        '.meas tran t50 WHEN v(out)=0.5',
        '.end',
      ].join('\n'),
      'utf8',
    );
    const r = await runNetlist('ngspice', NGSPICE!, net, { workDir: work, timeoutMs: 30_000 });
    expect(r.ok).toBe(true);
    const rep = parseNgspiceMeasLog(readFileSync(r.logPath!, 'utf8'));
    const m = rep.samples[0]!.measures;
    expect(m['vfinal']).toBeCloseTo(0.99326, 3);
    // when 在 10us 网格内线性插值：τ·ln2 = 693.1us，实测 693.6us（<0.1% 偏差）
    expect(m['t50']).toBeCloseTo(693.1e-6, 4);
    const raw = parseRaw(readFileSync(r.rawPath!));
    expect(raw.plots[0]!.variables.map((v) => v.name)).toContain('v(out)');
  }, 60_000);

  it('runSweep：ngspice 外部展开 3 点 → completed=3，f3db 随 R 反比（修复前 7/7 no-measures）', async () => {
    const work = await newTmp('ngmeas-sweep-');
    const net = path.join(work, 'rc_sweep.net');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(net, AC_NET, 'utf8');
    const res = await runSweep(net, {
      solver: 'ngspice',
      sweeps: [{ param: 'Rval', kind: 'list', values: [1000, 10000] }],
      timeoutMs: 30_000,
    });
    expect(res.accounting).toEqual({ requested: 2, completed: 2, failed: 0, noMeasures: 0 });
    expect(res.warnings).toHaveLength(0);
    const f1k = res.report.samples[0]!.measures['f3db']!;
    const f10k = res.report.samples[1]!.measures['f3db']!;
    expect(f1k).toBeCloseTo(159.155, 0);
    // f3db ∝ 1/R：R=10k → 15.9 Hz（修复前 ngspice 全组合 no-measures）
    expect(f10k).toBeCloseTo(15.9155, 0);
    expect(f1k / f10k).toBeCloseTo(10, 1);
  }, 120_000);
});
