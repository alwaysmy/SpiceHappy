/**
 * tsc-export fail-closed 回归（全部使用合成 .TSC 夹具，不依赖厂商样例）。
 *
 * 覆盖 audit §6 P1-3 的两个缺口：
 *  - 0 组件（TINA 6/7 旧布局）不得 exit 0 写出空网表；
 *  - 外部模型库/子电路依赖缺失不得默认生成不可仿真网表；
 *    显式 `--allow-missing-models` 才放行，且 manifest 留 warning。
 */
import { existsSync, mkdtempSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { tscExportCommand } from '../src/cli/tsc-export.js';
import { buildTscFixture, type TscFixtureOptions } from './support/tsc-fixture.js';

async function writeFixture(name: string, opts: TscFixtureOptions): Promise<string> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sh-tsc-fx-'));
  const file = path.join(dir, name);
  await writeFile(file, buildTscFixture(opts));
  return file;
}

function newOutDir(): string {
  return path.join(mkdtempSync(path.join(os.tmpdir(), 'sh-tsc-out-')), 'out');
}

/** 导出并静默 console.log，返回输出目录。 */
async function exportQuiet(
  file: string,
  opts: { allowMissingModels?: boolean } = {},
): Promise<string> {
  const out = newOutDir();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await tscExportCommand(file, { out, ...opts });
  } finally {
    log.mockRestore();
  }
  return out;
}

async function rejection(file: string, opts: { allowMissingModels?: boolean } = {}): Promise<{
  err: Error;
  out: string;
}> {
  const out = newOutDir();
  const err = await tscExportCommand(file, { out, ...opts }).then(
    () => null,
    (e: Error) => e,
  );
  expect(err).toBeInstanceOf(Error);
  return { err: err!, out };
}

describe('tsc-export fail-closed：0 组件 / 旧 TINA 布局', () => {
  it('旧 TINA 7 布局（0 组件）：拒绝导出、错误说明旧布局、不创建输出目录', async () => {
    const file = await writeFixture('legacy7.tsc', { tinaVersion: 'TINA 7.0.26.22 SF-TI' });
    const { err, out } = await rejection(file);
    expect(err.message).toMatch(/no components decoded/);
    expect(err.message).toMatch(/legacy TINA 6\/7 layout not supported/);
    expect(err.message).toContain('7.0.26.22');
    expect(existsSync(out)).toBe(false);
  });

  it('旧 TINA 6 布局（0 组件）：同样拒绝', async () => {
    const file = await writeFixture('legacy6.tsc', { tinaVersion: 'TINA 6.02.002CV' });
    const { err, out } = await rejection(file);
    expect(err.message).toMatch(/legacy TINA 6\/7 layout not supported/);
    expect(existsSync(out)).toBe(false);
  });

  it('无组件且无法识别版本：拒绝并给出通用原因', async () => {
    const file = await writeFixture('empty.tsc', {});
    const { err, out } = await rejection(file);
    expect(err.message).toMatch(/^no components decoded \(/);
    expect(err.message).toContain('no component records recognized');
    expect(existsSync(out)).toBe(false);
  });

  it('现代 TINA 9 头但 0 组件：拒绝并报出版本，不误报为旧布局', async () => {
    const file = await writeFixture('empty9.tsc', { tinaVersion: 'TINA 9.3.150 SF-TI' });
    const { err, out } = await rejection(file);
    expect(err.message).toContain('TINA 9.3.150 header');
    expect(err.message).not.toMatch(/legacy TINA 6\/7/);
    expect(existsSync(out)).toBe(false);
  });
});

describe('tsc-export fail-closed：外部模型缺失', () => {
  const MISSING_LIB = '\\SPICELIB\\FAKE_MISSING.LIB';
  const baseFixture = (libRefs: string[]): TscFixtureOptions => ({
    tinaVersion: 'TINA 9.3.150 SF-TI',
    components: [{ typeId: 9, name: 'R1', value: 1000 }],
    libRefs,
  });

  it('外部 .LIB 缺失：默认拒绝，错误列出缺失项并提示 opt-in flag', async () => {
    const file = await writeFixture('missing-lib.tsc', baseFixture([MISSING_LIB]));
    const { err, out } = await rejection(file);
    expect(err.message).toMatch(/external models missing/);
    expect(err.message).toContain(MISSING_LIB);
    expect(err.message).toContain('--allow-missing-models');
    expect(existsSync(out)).toBe(false);
  });

  it('--allow-missing-models 放行：写网表，manifest 记录 modelsMissing + warning', async () => {
    const file = await writeFixture('missing-lib-ok.tsc', baseFixture([MISSING_LIB]));
    const out = await exportQuiet(file, { allowMissingModels: true });

    expect(existsSync(path.join(out, 'missing-lib-ok.cir'))).toBe(true);
    const manifest = JSON.parse(
      await readFile(path.join(out, 'missing-lib-ok.manifest.json'), 'utf8'),
    ) as { modelsMissing: string[]; warnings: string[] };
    expect(manifest.modelsMissing).toContain(MISSING_LIB);
    expect(
      manifest.warnings.some((w) => w.includes('external models missing') && w.includes('--allow-missing-models')),
    ).toBe(true);
  });

  it('内嵌子电路引用缺失：默认拒绝并列出依赖名', async () => {
    const file = await writeFixture('missing-dep.tsc', {
      tinaVersion: 'TINA 9.3.150 SF-TI',
      components: [{ typeId: 9, name: 'R1', value: 1000 }],
      textRecords: ['.subckt TOP a b', 'XU2 a b NOT_IN_ANY_LIB', '.ends'],
    });
    const { err, out } = await rejection(file);
    expect(err.message).toContain('NOT_IN_ANY_LIB');
    expect(existsSync(out)).toBe(false);
  });

  it('模型齐全的合成电路：正常导出（fail-closed 不误伤）', async () => {
    const file = await writeFixture('ok.tsc', {
      tinaVersion: 'TINA 9.3.150 SF-TI',
      components: [
        { typeId: 9, name: 'R1', value: 1000 },
        { typeId: 57, name: 'U1', modelName: 'TOP', pinCount: 2 },
      ],
      textRecords: ['.subckt TOP a b', 'R9 a b 2k', '.ends'],
      pins: [
        { text: '1', dx: -16, dy: 0 },
        { text: '2', dx: 16, dy: 0 },
      ],
    });
    const out = await exportQuiet(file);

    const cir = await readFile(path.join(out, 'ok.cir'), 'latin1');
    expect(cir).toMatch(/^R1 \S+ \S+ 1000$/m);
    expect(cir).toMatch(/^XU1 \S+ \S+ TOP$/m);
    expect(cir).toMatch(/^\.subckt TOP\b/im);

    const manifest = JSON.parse(await readFile(path.join(out, 'ok.manifest.json'), 'utf8')) as {
      components: number;
      modelsMissing: string[];
    };
    expect(manifest.components).toBe(2);
    expect(manifest.modelsMissing).toEqual([]);
  });
});
