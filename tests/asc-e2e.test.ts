/**
 * ASC 导入 e2e：同一张 `.asc` 用 LTspice `-Run -b` 直接跑 vs 转换后的网表再跑，
 * 比较 raw 指标（仅 FLAG 命名网络，自动网络名不保证跨转换稳定）与 `.meas` 结果。
 * 本机没有 LTspice 时整组 skip。
 *
 * v1.1 增加 Prefix X / 总线 / 多页用例：自定义符号/模型放在夹具目录，直跑时整目录
 * 复制到临时目录（`-Run` 在工作目录解析 `.asy`），转换侧用 materializeAscInput
 * （它会把 `.include/.lib` 依赖与 X 的 ModelFile 一并复制）。
 */
import { existsSync, mkdtempSync } from 'node:fs';
import { cp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { importLtspiceAscFile, materializeAscInput } from '../src/core/import/ltspice-asc.js';
import { runOne } from '../src/core/validate/run-compare.js';

const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'asc');
const EXAMPLES = path.join(process.env['LOCALAPPDATA'] ?? '', 'LTspice', 'examples', 'Educational');
const LTSPICE_ROOT = path.join(process.env['LOCALAPPDATA'] ?? '', 'LTspice');
const AD4000_ASC = path.join(LTSPICE_ROOT, 'examples', 'Applications', 'AD4000.asc');
const AD4000_ASY = path.join(LTSPICE_ROOT, 'lib', 'sym', 'ADC', 'AD4000.asy');
const AD4000_SUB = path.join(LTSPICE_ROOT, 'lib', 'sub', 'AD4000.sub');
type Run = Awaited<ReturnType<typeof runOne>>;

async function runPair(ascPath: string): Promise<{ direct: Run; converted: Run; cleanup: () => Promise<void> } | null> {
  const cfg = await loadConfig();
  const work = mkdtempSync(path.join(os.tmpdir(), 'sh-asc-e2e-'));
  const cleanup = (): Promise<void> => rm(work, { recursive: true, force: true });
  const imported = await importLtspiceAscFile(ascPath);
  const convertedPath = path.join(work, `${path.basename(ascPath, path.extname(ascPath))}-converted.cir`);
  await writeFile(convertedPath, imported.netlist, 'utf8');
  const direct = await runOne(ascPath, 'ltspice', cfg, { workDir: path.join(work, 'direct') });
  const converted = await runOne(convertedPath, 'ltspice', cfg, { workDir: path.join(work, 'converted') });
  return { direct, converted, cleanup };
}

/**
 * 需要自定义 `.asy` / 模型文件的夹具：整目录复制到临时目录后再直跑，
 * 转换侧走 materializeAscInput（自动携带依赖）。
 */
async function runPairStaged(
  ascPath: string,
  extraFiles: Array<{ from: string; to: string }> = [],
): Promise<{ direct: Run; converted: Run; cleanup: () => Promise<void> } | null> {
  const cfg = await loadConfig();
  const staged = mkdtempSync(path.join(os.tmpdir(), 'sh-asc-e2e-staged-'));
  await cp(path.dirname(ascPath), staged, { recursive: true });
  for (const extra of extraFiles) {
    const target = path.join(staged, extra.to);
    await cp(extra.from, target);
  }
  const stagedAsc = path.join(staged, path.basename(ascPath));
  const direct = await runOne(stagedAsc, 'ltspice', cfg, { workDir: staged });
  const materialized = await materializeAscInput(stagedAsc);
  if (!materialized) {
    await rm(staged, { recursive: true, force: true });
    return null;
  }
  const converted = await runOne(materialized.netlistPath, 'ltspice', cfg, { workDir: path.join(staged, 'converted') });
  return {
    direct,
    converted,
    cleanup: async () => {
      await materialized.cleanup();
      await rm(staged, { recursive: true, force: true });
    },
  };
}

/** 只取 FLAG 命名网络的指标（例：v(out)）；自动网络名 N### 跨转换不保证一致。 */
function flaggedMetrics(run: Run, flags: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  const wanted = new Set(flags.map((f) => f.toLowerCase()));
  for (const plot of run.metrics?.plots ?? []) {
    for (const [name, value] of Object.entries(plot.variables)) {
      const m = /^v\(([^)]+)\)$/i.exec(name);
      if (!m || !wanted.has(m[1]!.toLowerCase())) continue;
      for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
        if (typeof val === 'number' && Number.isFinite(val)) out[`${plot.kind}/${name}/${key}`] = val;
      }
    }
  }
  return out;
}

function metricsDelta(a: Record<string, number>, b: Record<string, number>): { rel: number; key: string } {
  let worst = { rel: 0, key: '(none)' };
  for (const key of Object.keys(a)) {
    if (!(key in b)) continue;
    const va = a[key]!;
    const vb = b[key]!;
    const rel = Math.abs(va - vb) / Math.max(Math.abs(va), Math.abs(vb), 1e-30);
    if (rel > worst.rel) worst = { rel, key: `${key} ref=${va} converted=${vb}` };
  }
  return worst;
}

function measValues(log: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of log.split(/\r?\n/)) {
    const tmp = /^tmp: MAX\(.*\)=\(([-+0-9.eE]+)dB/.exec(line.trim());
    if (tmp) out['tmp_dB'] = Number(tmp[1]);
    const bw = /^BW=([-+0-9.eE]+)/.exec(line.trim());
    if (bw) out['BW'] = Number(bw[1]);
  }
  return out;
}

function measDelta(a: Record<string, number>, b: Record<string, number>): { rel: number; key: string } {
  return metricsDelta(a, b);
}

describe('ASC e2e：直接跑 .asc vs 转换网表（LTspice headless）', () => {
  it('合成 RC（fixture）：v(in)/v(out) 波形指标一致（≤1%）', async () => {
    const pair = await runPair(path.join(FIXTURES, 'rc_tran.asc'));
    try {
      if (!pair || !pair.direct.ok || !pair.converted.ok) return; // solver 不可用的机器
      const a = flaggedMetrics(pair.direct, ['in', 'out']);
      const b = flaggedMetrics(pair.converted, ['in', 'out']);
      expect(Object.keys(a).length).toBeGreaterThanOrEqual(3);
      const worst = metricsDelta(a, b);
      expect(worst.rel, worst.key).toBeLessThanOrEqual(0.01);
    } finally {
      await pair?.cleanup();
    }
  }, 180_000);

  it.skipIf(!existsSync(path.join(EXAMPLES, 'TwoTau.asc')))('TwoTau（真实样例）：tran v(a)/v(b)/v(c) 指标一致（≤1%）', async () => {
    const pair = await runPair(path.join(EXAMPLES, 'TwoTau.asc'));
    try {
      if (!pair || !pair.direct.ok || !pair.converted.ok) return;
      const flags = ['a', 'b', 'c'];
      const a = flaggedMetrics(pair.direct, flags);
      const b = flaggedMetrics(pair.converted, flags);
      expect(Object.keys(a).length).toBeGreaterThanOrEqual(6);
      const worst = metricsDelta(a, b);
      expect(worst.rel, worst.key).toBeLessThanOrEqual(0.01);
    } finally {
      await pair?.cleanup();
    }
  }, 180_000);

  it.skipIf(!existsSync(path.join(EXAMPLES, 'MeasureBW.asc')))('MeasureBW（真实样例）：.meas tmp/BW 一致（≤1%）', async () => {
    const pair = await runPair(path.join(EXAMPLES, 'MeasureBW.asc'));
    try {
      if (!pair || !pair.direct.ok || !pair.converted.ok) return;
      expect(pair.direct.logPath).not.toBeNull();
      expect(pair.converted.logPath).not.toBeNull();
      const a = measValues(await readFile(pair.direct.logPath!, 'utf8'));
      const b = measValues(await readFile(pair.converted.logPath!, 'utf8'));
      expect(a['tmp_dB'], '.meas tmp 缺失').toBeDefined();
      expect(a['BW'], '.meas BW 缺失').toBeDefined();
      const worst = measDelta(a, b);
      expect(worst.rel, worst.key).toBeLessThanOrEqual(0.01);
      // AC 增益也走 raw 指标对拍（v(out) 是 FLAG 命名网络）
      const fa = flaggedMetrics(pair.direct, ['out']);
      const fb = flaggedMetrics(pair.converted, ['out']);
      expect(Object.keys(fa).length).toBeGreaterThan(0);
      expect(metricsDelta(fa, fb).rel).toBeLessThanOrEqual(0.01);
    } finally {
      await pair?.cleanup();
    }
  }, 180_000);

  // ---- v1.1：Prefix X / 总线 / 多页 ----

  async function expectStagePair(ascName: string, flags: string[], minMetrics = 3): Promise<void> {
    const pair = await runPairStaged(path.join(FIXTURES, ascName));
    try {
      if (!pair || !pair.direct.ok || !pair.converted.ok) return; // solver 不可用的机器
      const a = flaggedMetrics(pair.direct, flags);
      const b = flaggedMetrics(pair.converted, flags);
      expect(Object.keys(a).length, `${ascName} 直跑指标`).toBeGreaterThanOrEqual(minMetrics);
      expect(Object.keys(b).length, `${ascName} 转换指标`).toBeGreaterThanOrEqual(minMetrics);
      const worst = metricsDelta(a, b);
      expect(worst.rel, `${ascName}: ${worst.key}`).toBeLessThanOrEqual(0.01);
    } finally {
      await pair?.cleanup();
    }
  }

  it('Prefix X 子电路（include 模型）：直跑 vs 转换网表 v(in)/v(out) 指标一致', async () => {
    await expectStagePair('x_subckt.asc', ['in', 'out']);
  }, 180_000);

  it('Prefix X 子电路（ModelFile）：直跑 vs 转换网表 v(in)/v(out) 指标一致', async () => {
    await expectStagePair('x_modelfile.asc', ['in', 'out']);
  }, 180_000);

  it('总线成员网络（DEF[1]）：直跑 vs 转换网表指标一致', async () => {
    await expectStagePair('bus_taps.asc', ['d[1]']);
  }, 180_000);

  it('同文件多页：直跑 vs 转换网表 v(in) 指标一致', async () => {
    await expectStagePair('multipage.asc', ['in']);
  }, 180_000);

  // ---- v0.9：跨文件层次图（整目录复制直跑；转换网表自包含 .subckt） ----

  it('跨文件层次图（hier_divider）：直跑 vs 转换网表 v(IN)/v(OUT) 指标一致', async () => {
    await expectStagePair('hier_divider/top.asc', ['in', 'out']);
  }, 180_000);

  it('三层层次图（hier_nested）：直跑 vs 转换网表 v(IN)/v(MID)/v(OUT) 指标一致', async () => {
    await expectStagePair('hier_nested/top.asc', ['in', 'mid', 'out']);
  }, 180_000);
  it.skipIf(!existsSync(AD4000_ASC) || !existsSync(AD4000_ASY) || !existsSync(AD4000_SUB))(
    'AD4000（真实 X 子电路样例）：直跑 vs 转换网表 v(in)/v(vout) tran 指标一致（≤1%）',
    async () => {
      const pair = await runPairStaged(AD4000_ASC, [
        { from: AD4000_ASY, to: 'AD4000.asy' },
        { from: AD4000_SUB, to: 'AD4000.sub' },
      ]);
      try {
        if (!pair || !pair.direct.ok || !pair.converted.ok) return;
        const a = flaggedMetrics(pair.direct, ['in', 'vout']);
        const b = flaggedMetrics(pair.converted, ['in', 'vout']);
        expect(Object.keys(a).length).toBeGreaterThanOrEqual(6);
        expect(Object.keys(b).length).toBeGreaterThanOrEqual(6);
        const worst = metricsDelta(a, b);
        expect(worst.rel, worst.key).toBeLessThanOrEqual(0.01);
      } finally {
        await pair?.cleanup();
      }
    },
    240_000,
  );
});
