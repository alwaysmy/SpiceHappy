/**
 * HSPICE → ngspice 路由编排回归（task-14 第 3 项）。
 *
 * 请求 `solver: ['hspice']` 时：
 *  1. 检测 HSPICE 方言（core/compat/hspice.ts）；不是 HSPICE → fail-closed，
 *     不能静默换后端跑；
 *  2. 预处理可映射差异（`.OPTION`→`.OPTIONS`、剔 `.PROBE`/`.WIDTH`、整行 `$`→`*`）；
 *  3. `.ALTER` / `.PROT` / `.TRAN ... SWEEP` 无 ngspice 等价语义 → fail-closed；
 *  4. 交给 ngspice 执行，结果 run.solver='ngspice' 且带 `routedFrom:'hspice'`。
 *
 * 实测依据（本机 ngspice-46）：HSPICE 风格网表会被 ngspice 自动选择
 * "Compatibility modes selected: hs"；`$` 注释与 `.option`/`.probe` 可运行，
 * 因此路由层只做确定性预处理并把不支持的指令挡在前面。
 */
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { detectHspiceDialect, routeHspiceToNgspice } from '../src/core/compat/hspice.js';
import { simulate } from '../src/core/sim/execute.js';
import type { SpiceHappyConfig } from '../src/config.js';
import { SOLVERS } from '../src/solvers/registry.js';

const HSPICE_NET = [
  '* hspice rc filter (routed to ngspice)',
  '.option post',
  '.probe v(out)',
  '$ hspice-style comment line',
  'V1 in 0 PULSE(0 1 0 1n 1n 1m 2m)',
  'R1 in out 1k',
  'C1 out 0 1u',
  '.tran 1u 1m',
  '.end',
  '',
].join('\n');

const LTSPICE_NET = ['* plain ltspice net', 'V1 in 0 5', 'R1 in out 1k', 'C1 out 0 1u', '.tran 10u 1m', '.end', ''].join('\n');

describe('routeHspiceToNgspice 预处理', () => {
  it('HSPICE 方言 → routed，改写 .OPTION、剔除 .PROBE、转换 $ 注释并留 warning', () => {
    const r = routeHspiceToNgspice(HSPICE_NET);
    expect(r.routed).toBe(true);
    expect(r.target).toBe('ngspice');
    expect(r.errors).toEqual([]);
    expect(r.netlist).toMatch(/\.options post/i);
    expect(r.netlist).not.toMatch(/^\s*\.probe/m);
    expect(r.netlist).toContain('* hspice-style comment line');
    expect(r.netlist).not.toMatch(/^\s*\$/m);
    expect(r.warnings.some((w) => /stripped 1 \.PROBE/.test(w))).toBe(true);
    expect(r.warnings.some((w) => /rewrote 1 \.OPTION/.test(w))).toBe(true);
    expect(r.warnings.some((w) => /HSPICE dialect detected/.test(w))).toBe(true);
  });

  it('非 HSPICE 网表请求 hspice → fail-closed（不静默换后端）', () => {
    const r = routeHspiceToNgspice(LTSPICE_NET);
    expect(r.routed).toBe(false);
    expect(r.errors.some((e) => /not HSPICE dialect/.test(e))).toBe(true);
  });

  it('.ALTER 无 ngspice 等价语义 → fail-closed', () => {
    const net = `${HSPICE_NET}\n.alter\nV1 in 0 PULSE(0 2 0 1n 1n 1m 2m)\n`;
    const r = routeHspiceToNgspice(net);
    expect(r.routed).toBe(false);
    expect(r.errors.some((e) => /\.ALTER/.test(e))).toBe(true);
  });

  it('.PROT 保护段无法展开 → fail-closed', () => {
    const net = `${HSPICE_NET}\n.prot\nR2 in out 2k\n.unprot\n`;
    const r = routeHspiceToNgspice(net);
    expect(r.routed).toBe(false);
    expect(r.errors.some((e) => /protected section/.test(e))).toBe(true);
  });

  it('.TRAN ... SWEEP 无 ngspice 等价语义 → fail-closed', () => {
    const net = ".lib 'models.lib' tt\nV1 in 0 1\nR1 in out 1k\nC1 out 0 1u\n.tran 1u 1m sweep\n.end\n";
    const r = routeHspiceToNgspice(net);
    expect(r.routed).toBe(false);
    expect(r.errors.some((e) => /SWEEP/.test(e))).toBe(true);
  });

  it('HSPICE 蒙特卡洛分布（AGAUSS）无确定性映射 → fail-closed', () => {
    const net = '.model res R RSH=1k AGAUSS=1 0.1\nV1 in 0 1\nR1 in out 1k\n.tran 1u 1m\n.end\n';
    const r = routeHspiceToNgspice(net);
    expect(r.routed).toBe(false);
    expect(r.errors.some((e) => /Monte-Carlo distribution/.test(e))).toBe(true);
  });

  it('检测器与路由信号一致（.lib corner 也是 HSPICE 信号）', () => {
    const net = ".lib 'models.lib' ss\nM1 d g s b NMOS\n";
    expect(detectHspiceDialect(net).signals.some((s) => s.includes('corner'))).toBe(true);
    const r = routeHspiceToNgspice(net);
    expect(r.routed).toBe(true);
    expect(r.warnings.some((w) => /corner selection kept/.test(w))).toBe(true);
  });
});

const ngspiceInfo = await SOLVERS.ngspice.detect({} as SpiceHappyConfig);
const realDescribe = ngspiceInfo.available && ngspiceInfo.exePath ? describe : describe.skip;

realDescribe('simulate() 路由（真实 ngspice）', () => {
  it('solver=hspice：检测→预处理→ngspice 跑通，run.solver=ngspice + routedFrom=hspice', async () => {
    const result = await simulate({
      circuit: { kind: 'netlist-text', name: 'hspice_rc.cir', text: HSPICE_NET },
      solvers: ['hspice'],
      measures: ['.meas tran vfinal FIND v(out) AT=1m'],
      keepArtifacts: true,
    });
    expect(result.status).toBe('ok');
    expect(result.runs).toHaveLength(1);
    const run = result.runs[0]!;
    expect(run.solver).toBe('ngspice');
    expect(run.routedFrom).toBe('hspice');
    expect(run.ok).toBe(true);
    expect(run.metrics).toBeDefined();
    expect(run.warnings.some((w) => /HSPICE dialect detected/.test(w))).toBe(true);
    // 写入的网表是预处理后的：.PROBE 被剔除、.OPTION 被规范化
    expect(run.artifacts?.netlistPath).toBeTruthy();
    expect(existsSync(run.artifacts!.netlistPath!)).toBe(true);
    const written = await import('node:fs/promises').then((fs) => fs.readFile(run.artifacts!.netlistPath!, 'utf8'));
    expect(written).toMatch(/\.options post/i);
    expect(written).not.toMatch(/^\s*\.probe/m);
    expect(result.warnings.some((w) => /routed to ngspice/.test(w))).toBe(true);
    if (result.artifacts?.root) await rm(result.artifacts.root, { recursive: true, force: true });
  }, 60_000);

  it('非 HSPICE 网表请求 hspice：全部 run fail-closed（status=fail，不产出假结果）', async () => {
    const result = await simulate({
      circuit: { kind: 'netlist-text', name: 'not_hspice.cir', text: LTSPICE_NET },
      solvers: ['hspice'],
    });
    expect(result.status).toBe('fail');
    expect(result.runs).toHaveLength(1);
    const run = result.runs[0]!;
    expect(run.solver).toBe('ngspice');
    expect(run.routedFrom).toBe('hspice');
    expect(run.ok).toBe(false);
    expect(run.error).toMatch(/hspice|HSPICE|routing/i);
    expect(result.warnings.some((w) => /hspice routing failed/.test(w))).toBe(true);
  }, 30_000);
});
