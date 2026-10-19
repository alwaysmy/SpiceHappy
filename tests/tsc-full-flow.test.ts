import { existsSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { tscExportCommand } from '../src/cli/tsc-export.js';
import { loadConfig } from '../src/config.js';
import { runOne } from '../src/core/validate/run-compare.js';
import type { AcVarMetrics } from '../src/core/validate/metrics.js';
import { tinaExample } from './support/tina-env.js';

const DIVIDER = tinaExample('Precision', 'Precise Active Voltage Divider.TSC');

function bwOf(r: Awaited<ReturnType<typeof runOne>>): number | null {
  const ac = r.metrics?.plots.find((p) => p.kind === 'ac');
  const vout = ac?.variables['v(out)'] ?? ac?.variables['v(vout)'];
  return vout && vout.kind === 'ac' ? (vout as AcVarMetrics).bw3dB : null;
}

describe('TSC 静态导出 → 求解器 → 测量 全流程（本机有样例时）', () => {
  it.skipIf(!existsSync(DIVIDER))('Divider AC：LTspice 与 ngspice 都跑通且 f3dB 一致', async () => {
    const out = mkdtempSync(path.join(os.tmpdir(), 'sh-tsc-full-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await tscExportCommand(DIVIDER, { out, analysis: ['.ac dec 20 10 1MEG'] });
    } finally {
      log.mockRestore();
    }
    const cir = path.join(out, 'Precise Active Voltage Divider.ac1.cir');
    expect(existsSync(cir)).toBe(true);

    const cfg = await loadConfig();
    const lt = await runOne(cir, 'ltspice', cfg, {});
    const ng = await runOne(cir, 'ngspice', cfg, {});
    // 求解器缺失的机器不把环境问题当失败
    if (!lt.ok || !ng.ok) return;

    const ltBw = bwOf(lt);
    const ngBw = bwOf(ng);
    expect(ltBw).not.toBeNull();
    expect(ngBw).not.toBeNull();
    expect(ltBw!).toBeGreaterThan(4e5);
    expect(ltBw!).toBeLessThan(5e5);
    expect(Math.abs(ltBw! - ngBw!) / ltBw!).toBeLessThan(0.01);
  }, 120_000);
});
