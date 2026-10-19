import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { tscExportCommand } from '../src/cli/tsc-export.js';
import { tinaExample } from './support/tina-env.js';

const DIVIDER = tinaExample('Precision', 'Precise Active Voltage Divider.TSC');

describe('tsc-export（纯静态 CLI）', () => {
  it.skipIf(!existsSync(DIVIDER))('导出 AC/TRAN 两份网表 + manifest', async () => {
    const out = mkdtempSync(path.join(os.tmpdir(), 'sh-tsc-export-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await tscExportCommand(DIVIDER, {
        out,
        analysis: ['.ac dec 20 10 1MEG', '.tran 2n 1u'],
      });
    } finally {
      log.mockRestore();
    }

    const ac = path.join(out, 'Precise Active Voltage Divider.ac1.cir');
    const tran = path.join(out, 'Precise Active Voltage Divider.tran1.cir');
    const manifest = path.join(out, 'Precise Active Voltage Divider.manifest.json');
    expect(existsSync(ac)).toBe(true);
    expect(existsSync(tran)).toBe(true);
    expect(existsSync(manifest)).toBe(true);

    const text = readFileSync(ac, 'latin1');
    expect(text).toMatch(/^Vref \S+ 0 2\.048(?: AC 1)?$/m);
    expect(text).toMatch(/^V1 \S+ 0 5(?: AC 1)?$/m);
    expect(text).toMatch(/^C1 0 \S+ 1e-9$/m);
    expect(text).toMatch(/^XU1 .* INA132E$/m);
    expect(text).toMatch(/^\.ac dec 20 10 1MEG$/im);
    expect(text).toMatch(/^\.SUBCKT INA132E\b/im);

    const m = JSON.parse(readFileSync(manifest, 'utf8')) as { analyses: Array<{ id: string }> };
    expect(m.analyses.map((a) => a.id)).toEqual(['ac#1', 'tran#1']);
  });
});
