/**
 * native `.ic` / `.nodeset` —— 初始条件实现与振荡器起振验证（task-46）。
 *
 * 契约：
 *  - `.ic v(node)=x` / `.ic i(Lname)=y`：UIC 瞬态初始条件（电容初压/电感初流）；
 *    `.nodeset v(node)=x`：DC 工作点 Newton 初值猜测（只影响收敛路径/多解选择）。
 *  - 未知节点/电感、非法语法、`.ic` 无 UIC 均 fail-closed；不静默忽略。
 *  - 验证两个由**外部** L/C 决定频率的振荡器：LC tank 与 RC 相移（理想 VCVS 增益），
 *    频率与解析值/ngspice 对拍；无 `.ic` 的 UIC 对照保持零解。
 *
 * 范围声明：native 器件仍无结电容/电荷模型，本套件只验证"外部 LC/RC + 简化器件"
 * 下的起振与频率，不代表真实晶体管振荡器（依赖器件寄生参数）可用。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { NativeCircuit } from '../src/core/native/circuit.js';
import { parseNativeNetlist } from '../src/core/native/netlist.js';
import { runNativeAnalysis } from '../src/core/native/analyze.js';
import { parseRaw } from '../src/core/raw/parse.js';
import { runNetlist } from '../src/core/sim/run.js';
import { SOLVERS } from '../src/solvers/registry.js';
import type { SpiceHappyConfig } from '../src/config.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const NGSPICE = SOLVERS.ngspice;
const ngspiceInfo = await NGSPICE.detect({} as SpiceHappyConfig);
const realNgspice = ngspiceInfo.available && ngspiceInfo.exePath ? it : it.skip;

const TITLE = '* native .ic / .nodeset regression';

// ---------------------------------------------------------------- helpers

interface TranPlot {
  t: Float64Array;
  node: (name: string) => Float64Array;
}

function runNativeTran(netlist: string, card: string): { plot: TranPlot; warnings: string[] } {
  const result = runNativeAnalysis(netlist, card);
  const plot = result.raw.plots[0]!;
  const t = (plot.series[0] as { data: Float64Array }).data;
  return {
    warnings: result.warnings,
    plot: {
      t,
      node: (name) => {
        const idx = plot.variables.findIndex((v) => v.name.toLowerCase() === name.toLowerCase());
        if (idx < 0) throw new Error(`node ${name} not in raw plot`);
        return (plot.series[idx] as { data: Float64Array }).data;
      },
    },
  };
}

function maxAbs(data: ArrayLike<number>): number {
  let m = 0;
  for (let i = 0; i < data.length; i++) m = Math.max(m, Math.abs(data[i]!));
  return m;
}

/**
 * 振荡频率估计：在 25%–95% 窗口内找"高于窗口均值的局部极大值"，用峰间距求平均周期。
 *
 * 用峰而不是过零：初值相位任意（LC 可 0°/90° 起步），过零窗口内可能少于 2 次；
 * 峰值检测对相位不敏感，且窗口足够长（≥2 个周期）时误差 < 1/(周期数·精度)。
 */
function oscillationFrequency(t: Float64Array, v: Float64Array): number {
  const i0 = Math.floor(t.length * 0.25);
  const i1 = Math.floor(t.length * 0.95);
  let mean = 0;
  for (let i = i0; i < i1; i++) mean += v[i]!;
  mean /= i1 - i0;
  const peaks: number[] = [];
  for (let i = i0 + 1; i < i1 - 1; i++) {
    if (v[i]! > v[i - 1]! && v[i]! >= v[i + 1]! && v[i]! > mean) peaks.push(t[i]!);
  }
  if (peaks.length < 2) throw new Error('oscillationFrequency: fewer than 2 peaks in window (not oscillating?)');
  const period = (peaks[peaks.length - 1]! - peaks[0]!) / (peaks.length - 1);
  return 1 / period;
}

/** 用产品同一路径（runNetlist + raw 解析）跑一次 ngspice 瞬态并取节点波形。 */
async function runNgspiceTran(netlist: string, name: string, nodeName: string): Promise<{ t: Float64Array; v: Float64Array }> {
  const dir = path.join(ROOT, 'tests', '.tmp-native-ic', name);
  const { mkdir, writeFile, rm } = await import('node:fs/promises');
  await mkdir(dir, { recursive: true });
  const netlistPath = path.join(dir, 'case.cir');
  await writeFile(netlistPath, netlist, 'utf8');
  const run = await runNetlist('ngspice', ngspiceInfo.exePath!, netlistPath, { workDir: dir, timeoutMs: 120_000 });
  try {
    if (!run.ok || !run.rawPath) throw new Error(`ngspice run failed (exit ${run.exitCode})`);
    const raw = parseRaw(readFileSync(run.rawPath), 'ngspice');
    const plot = raw.plots[0]!;
    const t = (plot.series[0] as { data: Float64Array }).data;
    const idx = plot.variables.findIndex((v) => v.name.toLowerCase() === nodeName.toLowerCase());
    if (idx < 0) throw new Error(`node ${nodeName} not in ngspice raw`);
    return { t, v: (plot.series[idx] as { data: Float64Array }).data };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- parsing

describe('native .ic / .nodeset: 解析与 fail-closed', () => {
  it('解析多条目/大小写/空格（多行 `.ic` 累加）', () => {
    const nl = parseNativeNetlist(
      [
        TITLE,
        'L1 out 0 1m',
        'C1 out 0 1u',
        '.ic V(OUT) = 2.5',
        '.ic i(l1) = 1m',
        '',
      ].join('\n'),
    );
    expect(nl.ic.nodeVoltages.get('out')).toBe(2.5);
    expect(nl.ic.inductorCurrents.get('L1')).toBe(1e-3);
    expect(nl.warnings).toEqual([]);
  });

  it('解析 `.nodeset v(node)=x`（多项、大小写/空格）', () => {
    const nl = parseNativeNetlist(
      [TITLE, 'R1 a 0 1k', 'R2 b 0 1k', 'C1 a 0 1u', '.nodeset V(A) = 1 v(b)=0.5', ''].join('\n'),
    );
    expect([...nl.nodeset.entries()]).toEqual([
      ['a', 1],
      ['b', 0.5],
    ]);
  });

  it('未知节点 / 未知电感 / 地节点 → fail-closed', () => {
    expect(() => parseNativeNetlist(`${TITLE}\nR1 a 0 1k\n.ic v(nosuch)=1\n`)).toThrow(/unknown node 'nosuch'/);
    expect(() => parseNativeNetlist(`${TITLE}\nR1 a 0 1k\n.nodeset v(nosuch)=1\n`)).toThrow(/unknown node 'nosuch'/);
    expect(() => parseNativeNetlist(`${TITLE}\nR1 a 0 1k\n.ic i(L1)=1m\n`)).toThrow(/unknown inductor 'L1'/);
    expect(() => parseNativeNetlist(`${TITLE}\nR1 a 0 1k\n.ic v(0)=1\n`)).toThrow(/ground node/);
    expect(() => parseNativeNetlist(`${TITLE}\nR1 a 0 1k\n.nodeset v(gnd)=1\n`)).toThrow(/ground node/);
  });

  it('非法语法 / 差分 v(a,b) / `.nodeset i(L)` → fail-closed', () => {
    expect(() => parseNativeNetlist(`${TITLE}\nR1 a 0 1k\n.ic v(a) 1\n`)).toThrow(/malformed \.ic/);
    expect(() => parseNativeNetlist(`${TITLE}\nR1 a 0 1k\n.ic v(a)=bad\n`)).toThrow(/unsupported numeric value/);
    expect(() => parseNativeNetlist(`${TITLE}\nR1 a 0 1k\nR2 b 0 1k\n.nodeset v(a,b)=1\n`)).toThrow(/differential/);
    expect(() => parseNativeNetlist(`${TITLE}\nL1 a 0 1m\n.nodeset i(L1)=1\n`)).toThrow(/only supports v\(node\)/);
  });

  it('.ic v(node)=x 无 UIC → SPICE3 Norton 钳位 DC OP 后释放进入瞬态', () => {
    const net = `${TITLE}\nR1 out 0 1k\nC1 out 0 1u\n.ic v(out)=3\n`;
    const res = runNativeAnalysis(net, '.tran 10u 100u');
    const plot = res.raw.plots[0]!;
    const vIdx = plot.variables.findIndex((v) => v.name.toLowerCase() === 'v(out)');
    expect(plot.series[vIdx]!.data[0]!).toBeCloseTo(3.0, 2);
  });

  it('.ic i(L) 没有 UIC → fail-closed（电感初流仅支持 UIC）', () => {
    const net = `${TITLE}\nL1 out 0 1m\nC1 out 0 1u\n.ic i(L1)=1\n`;
    expect(() => runNativeAnalysis(net, '.tran 10n 1u')).toThrow(/requires UIC/);
  });

  it('.ic 用于非瞬态分析 → warning；.nodeset + UIC → warning', () => {
    const icNet = `${TITLE}\nR1 in 0 1k\nR2 in out 1k\nC1 out 0 1u\n.ic v(out)=1\n`;
    const op = runNativeAnalysis(icNet, '.op');
    expect(op.warnings.some((w) => /\.ic ignored: only a transient/.test(w))).toBe(true);

    const nsNet = `${TITLE}\nR1 in 0 1k\nC1 in 0 1u\n.nodeset v(in)=1\n`;
    const tran = runNativeAnalysis(nsNet, '.tran 10n 1u UIC');
    expect(tran.warnings.some((w) => /\.nodeset ignored: UIC transient/.test(w))).toBe(true);
  });
});

// ---------------------------------------------------------------- behavior

describe('native .ic: 初始条件真正生效', () => {
  it('RC：`.ic v(out)=2.5` 使 UIC 起点为 2.5 V，然后按 RC 放电；无 .ic 时保持 0', () => {
    const net = `${TITLE}\nR1 out 0 1k\nC1 out 0 1u\n.ic v(out)=2.5\n`;
    const { plot } = runNativeTran(net, '.tran 10u 2m uic');
    const v = plot.node('v(out)');
    expect(v[0]).toBeCloseTo(2.5, 12);
    // 1 tau = 1 ms：2 ms 后约 2.5*exp(-2) = 0.338 V
    expect(v[v.length - 1]!).toBeCloseTo(2.5 * Math.exp(-2), 2);
    // 单调下降（无源）
    expect(v[Math.floor(v.length / 2)]!).toBeLessThan(v[0]!);
    expect(v[Math.floor(v.length / 2)]!).toBeGreaterThan(0);

    const noIc = runNativeTran(net.replace('.ic v(out)=2.5\n', ''), '.tran 10u 2m uic');
    expect(maxAbs(noIc.plot.node('v(out)'))).toBe(0);
  });

  it('RL：`.ic i(L1)=1m` 设定电感初流（正方向首节点→第二节点）并影响 t=0 节点电压', () => {
    const net = `${TITLE}\nV1 in 0 5\nR1 in out 1k\nL1 out 0 1m\n.ic i(L1)=1m\n`;
    const { plot } = runNativeTran(net, '.tran 10n 100n uic');
    // 初始状态求解：V1 钉 in=5，L 的 1 mA 从 out 流向 0 ⇒ v(out)=5-1mA*1k=4 V
    expect(plot.node('v(out)')[0]).toBeCloseTo(4, 9);
    expect(plot.node('i(l1)')[0]).toBeCloseTo(1e-3, 12);

    const noIc = runNativeTran(net.replace('.ic i(L1)=1m\n', ''), '.tran 10n 100n uic');
    expect(noIc.plot.node('v(out)')[0]).toBeCloseTo(5, 9);
    expect(noIc.plot.node('i(l1)')[0]).toBeCloseTo(0, 12);
  });
});

describe('native .nodeset: DC 初值猜测真正生效', () => {
  it('好初值减少 Newton 迭代次数（最终解不变）', () => {
    // 1 A 强制流过二极管 ⇒ v(d) ≈ 0.833 V；初值 0.83 应显著少于默认 0 V 的迭代。
    const base = `${TITLE}\nI1 0 d 1\nD1 d 0 DM\n.model DM D (IS=1e-14 N=1)\n`;
    const make = (nodeset: string) => {
      const c = new NativeCircuit(parseNativeNetlist(`${base}${nodeset}\n`));
      const dc = c.solveDc();
      c.dispose();
      return dc;
    };
    const plain = make('');
    const seeded = make('.nodeset v(d)=0.83');
    expect(seeded.voltages['d']!).toBeCloseTo(plain.voltages['d']!, 9);
    expect(seeded.iterations).toBeLessThan(plain.iterations);
    expect(seeded.iterations).toBeLessThanOrEqual(5);
  });

  it('多解电路：nodeset 选择不同的 DC 解（交叉耦合 BJT 锁存器）', () => {
    const base = [
      TITLE,
      '.model QN NPN (IS=1e-15 BF=100)',
      'VCC vcc 0 5',
      'RC1 vcc c1 1k',
      'RC2 vcc c2 1k',
      'Q1 c1 b1 0 QN',
      'Q2 c2 b2 0 QN',
      'RB1 c2 b1 10k',
      'RB2 c1 b2 10k',
      '',
    ].join('\n');
    const solve = (nodeset: string) => {
      const c = new NativeCircuit(parseNativeNetlist(`${base}${nodeset}\n`));
      const dc = c.solveDc();
      c.dispose();
      return dc.voltages;
    };
    const symmetric = solve('');
    expect(symmetric['c1']!).toBeCloseTo(symmetric['c2']!, 3); // 对称解（两管都导通）

    const setA = solve('.nodeset v(c1)=5 v(c2)=0.2 v(b1)=0.8 v(b2)=0');
    const setB = solve('.nodeset v(c1)=0.2 v(c2)=5 v(b1)=0 v(b2)=0.8');
    expect(setA['c1']!).toBeLessThan(1);
    expect(setA['c2']!).toBeGreaterThan(4);
    expect(setB['c1']!).toBeGreaterThan(4);
    expect(setB['c2']!).toBeLessThan(1);
    // 两个解是彼此的镜像（对称电路）
    expect(setA['c1']!).toBeCloseTo(setB['c2']!, 2);
    expect(setA['c2']!).toBeCloseTo(setB['c1']!, 2);
  });
});

// ---------------------------------------------------------------- oscillators

const LC_TANK = (ic: string): string => [TITLE, '* LC tank: f0 = 1/(2*pi*sqrt(LC))', 'L1 out 0 1m', 'C1 out 0 1u', ic, ''].join('\n');
const LC_F0 = 1 / (2 * Math.PI * Math.sqrt(1e-3 * 1e-6));

const RC_PHASE = (ic: string): string =>
  [
    TITLE,
    '* RC phase-shift oscillator: 3-section ladder (R=1k, C=10n) + inverting ideal gain 29',
    'E1 out 0 n3 0 -29',
    'R1 out n1 1k',
    'C1 n1 0 10n',
    'R2 n1 n2 1k',
    'C2 n2 0 10n',
    'R3 n2 n3 1k',
    'C3 n3 0 10n',
    ic,
    '',
  ].join('\n');
const RC_ANALYTIC = Math.sqrt(6) / (2 * Math.PI * 1e3 * 10e-9);

describe('native 振荡器验证（仅外部 LC/RC + 简化器件）', () => {
  it('LC tank：`.ic v(out)=1` 起振，频率与解析/ngspice 一致；无 .ic 保持零解', () => {
    const { plot } = runNativeTran(LC_TANK('.ic v(out)=1'), '.tran 10n 500u uic');
    const v = plot.node('v(out)');
    expect(maxAbs(v)).toBeCloseTo(1, 2);
    const f = oscillationFrequency(plot.t, v);
    expect(Math.abs(f - LC_F0) / LC_F0).toBeLessThan(5e-4);
    // 无 .ic 的 UIC 对照：没有初始能量，波形恒为 0
    const control = runNativeTran(LC_TANK(''), '.tran 10n 500u uic');
    expect(maxAbs(control.plot.node('v(out)'))).toBe(0);
  });

  it('LC tank：`.ic i(L1)=1` 设定电感初流，幅度 = I*sqrt(L/C)，频率同解析值', () => {
    const { plot } = runNativeTran(LC_TANK('.ic i(L1)=1'), '.tran 10n 500u uic');
    const v = plot.node('v(out)');
    expect(v[0]).toBeCloseTo(0, 12);
    expect(maxAbs(v)).toBeCloseTo(Math.sqrt(1e-3 / 1e-6), 1); // 31.62 V
    expect(plot.node('i(l1)')[0]).toBeCloseTo(1, 12);
    const f = oscillationFrequency(plot.t, v);
    expect(Math.abs(f - LC_F0) / LC_F0).toBeLessThan(5e-4);
  });

  realNgspice('LC tank：native 频率与 ngspice 对拍（同一网表 + UIC）', async () => {
    const text = `${LC_TANK('.ic v(out)=1')}.tran 10n 500u uic\n.end\n`;
    const native = runNativeTran(text, '.tran 10n 500u uic');
    const fNative = oscillationFrequency(native.plot.t, native.plot.node('v(out)'));
    const ng = await runNgspiceTran(text, 'lc', 'v(out)');
    const fNg = oscillationFrequency(ng.t, ng.v);
    expect(Math.abs(fNative - fNg) / fNg).toBeLessThan(1e-3);
  });

  it('RC 相移振荡器：`.ic v(n1)=0.1` 起振，频率 = sqrt(6)/(2*pi*R*C)；无 .ic 保持零解', () => {
    const { plot } = runNativeTran(RC_PHASE('.ic v(n1)=0.1'), '.tran 50n 1m uic');
    const v = plot.node('v(n3)');
    expect(maxAbs(v)).toBeGreaterThan(1e-3);
    const f = oscillationFrequency(plot.t, v);
    expect(Math.abs(f - RC_ANALYTIC) / RC_ANALYTIC).toBeLessThan(5e-4);

    const control = runNativeTran(RC_PHASE(''), '.tran 50n 1m uic');
    expect(maxAbs(control.plot.node('v(n3)'))).toBe(0);
  });

  realNgspice('RC 相移振荡器：native 频率与 ngspice 对拍', async () => {
    const text = `${RC_PHASE('.ic v(n1)=0.1')}.tran 50n 1m uic\n.end\n`;
    const native = runNativeTran(text, '.tran 50n 1m uic');
    const fNative = oscillationFrequency(native.plot.t, native.plot.node('v(n3)'));
    const ng = await runNgspiceTran(text, 'rcphase', 'v(n3)');
    const fNg = oscillationFrequency(ng.t, ng.v);
    expect(Math.abs(fNative - fNg) / fNg).toBeLessThan(2e-3);
  });
});
