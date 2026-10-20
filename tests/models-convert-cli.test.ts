/**
 * `spicehappy models convert`（TINA 私有模型 → 标准 SPICE）CLI/数据层回归。
 *
 * 覆盖：
 *  - 工具/解释器解析（bundled 脚本路径、config/python/env）；
 *  - 输出命名与错误映射（输入缺失 / 非法参数 / Python 不可执行）；
 *  - 真实转换：本机 TINA9 SPICELIB 的 TPS61020_AVG（静态解密后转换，8/8 块、ngspice 方言）；
 *  - fail-closed（TINA_SMPSM.lib 有 VCO → 默认不写输出、退出码非零）与
 *    `--on-unsupported warn`（写可转换子集 + 显式 rejected/warnings）；
 *  - JSON 报告与人类可读输出、process.exitCode 映射。
 *
 * 不启动 TINA/Frida/GUI：加密库用 `core/tina/static-decrypt` 纯静态解密。
 */

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { modelsConvertCommand } from '../src/cli/models.js';
import { loadConfig, resolvePythonDetailed } from '../src/config.js';
import {
  ModelsConvertError,
  convertModelFile,
  convertOutputNames,
  resolveConvertToolDetailed,
  type ConvertModelResult,
} from '../src/core/models/convert.js';
import { decryptTinaLib } from '../src/core/tina/static-decrypt.js';
import { tinaPath } from './support/tina-env.js';

function tmpDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 用纯静态解密把 SPICELIB 加密库解到临时目录（TINA 不参与）；缺失返回 null。 */
function decryptFixture(libName: string): string | null {
  const encrypted = tinaPath('SPICELIB', libName);
  if (!encrypted) return null;
  const out = path.join(tmpDir('sh-models-lib-'), libName.replace(/\.LIB$/i, '.lib'));
  writeFileSync(out, Buffer.from(decryptTinaLib(new Uint8Array(readFileSync(encrypted)))));
  return out;
}

const PYTHON = resolvePythonDetailed().path;
const TPS61020_AVG = decryptFixture('TPS61020_AVG.LIB');
const TINA_SMPSM = decryptFixture('TINA_SMPSM.lib');
const SKIP_REAL = !PYTHON || !TPS61020_AVG;
const SMPSM_SKIP = !PYTHON || !TINA_SMPSM;

beforeEach(() => {
  process.exitCode = undefined;
});

afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe('models convert：工具与解释器解析', () => {
  it('bundled 转换器脚本存在（tools/tina-private-convert/）', () => {
    const tool = resolveConvertToolDetailed();
    expect(tool.path).not.toBeNull();
    expect(tool.source).toBe('bundled');
    expect(tool.path!.endsWith(path.join('tools', 'tina-private-convert', 'tina_private_convert.py'))).toBe(true);
    expect(existsSync(tool.path!)).toBe(true);
  });

  it('Python 解析：config > env > PATH，缺失时给出 hint', () => {
    // config 显式路径（用当前 node 可执行文件模拟"存在的文件"）
    const viaConfig = resolvePythonDetailed({ python: process.execPath });
    expect(viaConfig.source).toBe('config');
    expect(viaConfig.path).toBe(process.execPath);

    // config 指向不存在文件 → null + hint
    const missing = resolvePythonDetailed({ python: path.join(tmpDir('sh-no-py-'), 'nope.exe') });
    expect(missing.path).toBeNull();
    expect(missing.source).toBe('config');
    expect(missing.hint).toMatch(/does not exist/i);

    // 未配置时回落到 PATH（本机/CI 有 python 才有值；无 python 也允许为 null）
    const auto = resolvePythonDetailed({});
    expect(auto.path === null || existsSync(auto.path)).toBe(true);
    if (auto.path === null) expect(auto.hint).toMatch(/SPICEHAPPY_PYTHON|Python 3/i);
  });

  it('输出命名稳定：<stem>.converted[.ngspice].lib + report', () => {
    const ps = convertOutputNames('/x/TPS61020_AVG.lib', 'pspice');
    expect(ps.output).toBe('TPS61020_AVG.converted.lib');
    expect(ps.report).toBe('TPS61020_AVG.converted.report.json');
    const ng = convertOutputNames('/x/TPS61020_AVG.lib', 'ngspice');
    expect(ng.output).toBe('TPS61020_AVG.converted.ngspice.lib');
    expect(ng.report).toBe('TPS61020_AVG.converted.ngspice.report.json');
  });

  it('loadConfig 可读 python / decryptedDir 字段', async () => {
    const dir = tmpDir('sh-models-cfg-');
    const cfgPath = path.join(dir, 'spicehappy.json');
    writeFileSync(cfgPath, JSON.stringify({ python: process.execPath, decryptedDir: path.join(dir, 'dec') }));
    const cfg = await loadConfig(cfgPath);
    expect(cfg.python).toBe(process.execPath);
    expect(resolvePythonDetailed(cfg).path).toBe(process.execPath);
  });
});

describe('models convert：参数与错误映射', () => {
  it('输入不存在 → ModelsConvertError（可执行提示）', async () => {
    await expect(convertModelFile(path.join(tmpDir('sh-models-miss-'), 'nope.lib'))).rejects.toThrow(
      ModelsConvertError,
    );
    await expect(
      convertModelFile(path.join(tmpDir('sh-models-miss2-'), 'nope.lib')),
    ).rejects.toThrow(/input model not found/i);
  });

  it('非法 dialect / onUnsupported → ModelsConvertError', async () => {
    const file = path.join(tmpDir('sh-models-args-'), 'x.lib');
    writeFileSync(file, '.SUBCKT X 1\nR1 1 0 1k\n.ENDS\n');
    await expect(convertModelFile(file, { dialect: 'hspice' as never })).rejects.toThrow(/invalid dialect/i);
    await expect(convertModelFile(file, { onUnsupported: 'ignore' as never })).rejects.toThrow(
      /invalid onUnsupported/i,
    );
  });

  it('Python 不可执行 → ModelsConvertError（含 config/env 提示）', async () => {
    const file = path.join(tmpDir('sh-models-py-'), 'x.lib');
    writeFileSync(file, '.SUBCKT X 1\nR1 1 0 1k\n.ENDS\n');
    const bogus = path.join(tmpDir('sh-models-bogus-'), 'python-nope.exe');
    await expect(
      convertModelFile(file, { python: bogus, out: tmpDir('sh-models-py-out-') }),
    ).rejects.toThrow(/cannot start python.*SPICEHAPPY_PYTHON/is);
  });

  it('--smpsm 指向不存在文件 → ModelsConvertError', async () => {
    const file = path.join(tmpDir('sh-models-smpsm-'), 'x.lib');
    writeFileSync(file, '.SUBCKT X 1\nR1 1 0 1k\n.ENDS\n');
    await expect(
      convertModelFile(file, {
        out: tmpDir('sh-models-smpsm-out-'),
        smpsm: path.join(tmpDir('sh-models-smpsm-miss-'), 'TINA_SMPSM.lib'),
      }),
    ).rejects.toThrow(/--smpsm file not found/i);
  });
});

describe('models convert：真实 TPS61020_AVG（本机 TINA9，缺失则 skip）', () => {
  it.skipIf(SKIP_REAL)('pspice 方言：8/8 块完整转换 + 输出/报告 + Y 被改写', async () => {
    const out = tmpDir('sh-models-avg-');
    const result = (await convertModelFile(TPS61020_AVG!, { out })) as ConvertModelResult;

    expect(result.status).toBe('ok');
    expect(result.dialect).toBe('pspice');
    expect(result.blocks).toEqual({ total: 8, converted: 8, rejected: 0 });
    expect(result.yDevices).toBe(1);
    expect(result.rejected).toEqual([]);
    expect(result.output).toBe(path.join(out, 'TPS61020_AVG.converted.lib'));
    expect(result.reportPath).toBe(path.join(out, 'TPS61020_AVG.converted.report.json'));
    expect(existsSync(result.output!)).toBe(true);
    expect(existsSync(result.reportPath!)).toBe(true);

    const text = readFileSync(result.output!, 'latin1');
    expect(text).toContain('_TPC_COMP2INP_GND');
    expect(text).not.toMatch(/^\s*Y\d*\s/m);
    expect(text).not.toMatch(/^\.Model\s+_Comp\s+COMP_GR_2INP/m);
    // 被丢弃的近似参数进 warnings（不静默）
    expect(result.warnings.join('\n')).toMatch(/DELAY/);

    const report = JSON.parse(readFileSync(result.reportPath!, 'utf8')) as {
      status: string;
      blocks_total: number;
      blocks_rejected: unknown[];
    };
    expect(report.status).toBe('ok');
    expect(report.blocks_total).toBe(8);
    expect(report.blocks_rejected).toEqual([]);

    expect(result.tools.python).toBe(PYTHON);
    expect(['path-lookup', 'env', 'config']).toContain(result.tools.pythonSource);
  }, 60_000);

  it.skipIf(SKIP_REAL)('ngspice 方言：输出做 IF→三元 / X 参数去 PARAMS 的等价翻译', async () => {
    const out = tmpDir('sh-models-avg-ng-');
    const result = await convertModelFile(TPS61020_AVG!, { out, dialect: 'ngspice' });
    expect(result.status).toBe('ok');
    expect(result.output).toBe(path.join(out, 'TPS61020_AVG.converted.ngspice.lib'));
    const text = readFileSync(result.output!, 'latin1');
    expect(text).toContain('_TPC_COMP2INP_GND');
    expect(text).toMatch(/\? \(/);
    expect(text).not.toMatch(/\bIF\s*\(/i);
  }, 60_000);
});

describe('models convert：fail-closed 与 warn 语义（TINA_SMPSM.lib）', () => {
  it.skipIf(SMPSM_SKIP)('默认 reject-file：VCO/CNTN 不可转换 → 非零、无输出、报告有 rejected', async () => {
    const out = tmpDir('sh-models-smpsm-fail-');
    const result = await convertModelFile(TINA_SMPSM!, { out });

    expect(result.status).toBe('failed');
    expect(result.output).toBeNull();
    expect(existsSync(path.join(out, 'TINA_SMPSM.converted.lib'))).toBe(false);
    expect(result.rejected.length).toBe(5);
    expect(result.rejected.map((r) => r.block)).toEqual([
      'VCO',
      'SINEVCO',
      'TRIVCO',
      'SQRVCO',
      'NCOUNTER_UDSR',
    ]);
    expect(result.rejected.some((r) => /TINA-engine model VCO/.test(r.reason))).toBe(true);
    expect(result.errors.length).toBeGreaterThanOrEqual(5);
    expect(result.blocks.rejected).toBe(5);
    expect(result.blocks.converted).toBeGreaterThan(0);
  });

  it.skipIf(SMPSM_SKIP)('--on-unsupported warn：写可转换子集 + 明确 rejected/warnings', async () => {
    const out = tmpDir('sh-models-smpsm-warn-');
    const result = await convertModelFile(TINA_SMPSM!, { out, onUnsupported: 'warn' });

    expect(result.status).toBe('partial');
    expect(result.output).toBe(path.join(out, 'TINA_SMPSM.converted.lib'));
    expect(existsSync(result.output!)).toBe(true);
    expect(result.rejected.length).toBe(5);
    expect(result.warnings.length).toBeGreaterThan(0);
    // 子集里不含 VCO 块（拒绝块不写出）
    expect(readFileSync(result.output!, 'latin1')).not.toMatch(/^\.SUBCKT\s+VCO\b/im);
  });
});

describe('models convert CLI：JSON/人类输出与退出码', () => {
  it.skipIf(SKIP_REAL)('JSON 模式：ok:true + 完整报告 + exitCode 0', async () => {
    const out = tmpDir('sh-models-cli-json-');
    const logged: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
      logged.push(String(msg));
    });

    const result = await modelsConvertCommand(TPS61020_AVG!, { out, json: true });
    expect(result).not.toBeNull();
    expect(process.exitCode).toBe(0);

    const payload = JSON.parse(logged.join('\n')) as Record<string, unknown>;
    expect(payload['ok']).toBe(true);
    expect(payload['status']).toBe('ok');
    expect((payload['blocks'] as { total: number }).total).toBe(8);
    expect(payload['output']).toBe(path.join(out, 'TPS61020_AVG.converted.lib'));
  });

  it.skipIf(SMPSM_SKIP)('JSON 模式 fail-closed：ok:false + exitCode 1', async () => {
    const out = tmpDir('sh-models-cli-fail-');
    const logged: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
      logged.push(String(msg));
    });
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((msg: unknown) => {
      errors.push(String(msg));
    });

    const result = await modelsConvertCommand(TINA_SMPSM!, { out, json: true });
    expect(result?.status).toBe('failed');
    expect(process.exitCode).toBe(1);
    const payload = JSON.parse(logged.join('\n')) as Record<string, unknown>;
    expect(payload['ok']).toBe(false);
    expect(JSON.stringify(payload['rejected'])).toContain('VCO');
    expect(errors.join('\n')).toMatch(/fail-closed/i);
  });

  it.skipIf(SKIP_REAL)('人类可读输出：blocks/output/report/warnings 行', async () => {
    const out = tmpDir('sh-models-cli-human-');
    const logged: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
      logged.push(String(msg));
    });

    await modelsConvertCommand(TPS61020_AVG!, { out });
    expect(process.exitCode).toBe(0);
    const text = logged.join('\n');
    expect(text).toContain('models convert:');
    expect(text).toContain('blocks: 8/8 converted, 0 rejected');
    expect(text).toContain('output:');
    expect(text).toContain('report:');
    expect(text).toMatch(/warnings \(\d+\)/);
  });

  it('参数错误：单行 error + exitCode 1（不打印堆栈）', async () => {
    const file = path.join(tmpDir('sh-models-cli-args-'), 'x.lib');
    writeFileSync(file, '.SUBCKT X 1\nR1 1 0 1k\n.ENDS\n');
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((msg: unknown) => {
      errors.push(String(msg));
    });

    const result = await modelsConvertCommand(file, { dialect: 'hspice' });
    expect(result).toBeNull();
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toMatch(/invalid --dialect 'hspice'/);
  });
});
