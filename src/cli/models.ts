/**
 * `spicehappy models ...` —— 模型库工具（CLI 外壳）。
 *
 * 目前只有 `models convert`：调用 bundled 的
 * `tools/tina-private-convert/tina_private_convert.py`，把 TINA 私有引擎模型
 * （`Y` + `.MODEL COMP/AMPLI`）转成标准 PSpice / ngspice 方言网表 + 结构化报告。
 *
 * 数据层在 `core/models/convert.ts`（不打印、不设 exitCode）；本文件只做参数校验、
 * 人类可读打印与退出码。fail-closed 默认：不可转换 → 非零退出且不写输出；
 * `--on-unsupported warn` 才写可转换子集，并明确打印 rejected/warnings。
 */

import {
  ModelsConvertError,
  convertModelFile,
  type ConvertDialect,
  type ConvertModelResult,
  type ConvertOnUnsupported,
} from '../core/models/convert.js';

export interface ModelsConvertCliOptions {
  /** 输出目录 */
  out?: string;
  /** pspice | ngspice */
  dialect?: string;
  /** TINA_SMPSM.lib */
  smpsm?: string;
  /** reject-file（默认）| warn */
  onUnsupported?: string;
  json?: boolean;
  config?: string;
}

const DIALECTS: readonly ConvertDialect[] = ['pspice', 'ngspice'];
const MODES: readonly ConvertOnUnsupported[] = ['reject-file', 'warn'];

function printHuman(result: ConvertModelResult): void {
  console.log(`models convert: ${result.input}`);
  console.log(
    `  dialect: ${result.dialect} | on-unsupported: ${result.onUnsupported} | python: ${result.tools.python} (${result.tools.pythonSource})`,
  );
  console.log(
    `  blocks: ${result.blocks.converted}/${result.blocks.total} converted, ${result.blocks.rejected} rejected; y-devices: ${result.yDevices}${
      result.inlined.length > 0 ? `; inlined: ${result.inlined.join(', ')}` : ''
    }`,
  );
  console.log(`  output: ${result.output ?? '(none — fail-closed; no netlist written)'}`);
  if (result.reportPath) console.log(`  report: ${result.reportPath}`);
  if (result.warnings.length > 0) {
    console.log(`  warnings (${result.warnings.length}):`);
    for (const warning of result.warnings.slice(0, 10)) console.log(`    - ${warning}`);
    if (result.warnings.length > 10) console.log(`    … and ${result.warnings.length - 10} more (see report)`);
  }
  if (result.rejected.length > 0) {
    console.log(`  rejected (${result.rejected.length}):`);
    for (const item of result.rejected.slice(0, 10)) console.log(`    - ${item.block}: ${item.reason}`);
    if (result.rejected.length > 10) console.log(`    … and ${result.rejected.length - 10} more (see report)`);
  }
  if (result.status === 'partial') {
    console.log(
      '  WARNING: partial conversion — only the convertible blocks were written; rejected blocks are listed above/report (not silently faked)',
    );
  }
  if (result.status === 'failed') {
    console.error('  error: fail-closed — no netlist written (use --on-unsupported warn to export the convertible subset)');
    for (const error of result.errors.slice(0, 10)) console.error(`    - ${error}`);
  }
}

/**
 * `spicehappy models convert <file.lib>`：转换 + 打印 + 退出码。
 * 返回结构化结果（供测试/嵌入）；参数/环境问题打印单行 error、置 exitCode=1、返回 null。
 */
export async function modelsConvertCommand(
  file: string,
  opts: ModelsConvertCliOptions,
): Promise<ConvertModelResult | null> {
  let result: ConvertModelResult;
  try {
    const dialect = opts.dialect ?? 'pspice';
    if (!DIALECTS.includes(dialect as ConvertDialect)) {
      throw new ModelsConvertError(`invalid --dialect '${dialect}' (expected pspice | ngspice)`);
    }
    const onUnsupported = opts.onUnsupported ?? 'reject-file';
    if (!MODES.includes(onUnsupported as ConvertOnUnsupported)) {
      throw new ModelsConvertError(
        `invalid --on-unsupported '${onUnsupported}' (expected reject-file | warn)`,
      );
    }
    result = await convertModelFile(file, {
      ...(opts.out !== undefined ? { out: opts.out } : {}),
      dialect: dialect as ConvertDialect,
      ...(opts.smpsm !== undefined ? { smpsm: opts.smpsm } : {}),
      onUnsupported: onUnsupported as ConvertOnUnsupported,
      ...(opts.config !== undefined ? { config: opts.config } : {}),
    });
  } catch (err) {
    if (!(err instanceof ModelsConvertError)) throw err;
    console.error(`error: ${err.message}`);
    process.exitCode = 1;
    return null;
  }

  if (opts.json) {
    console.log(JSON.stringify({ ok: result.status !== 'failed', ...result }, null, 2));
    // JSON 模式下 stdout 只放机读 JSON；fail-closed/partial 的说明走 stderr（不污染解析）。
    if (result.status === 'failed') {
      console.error(
        `error: fail-closed — no netlist written (${result.rejected.length} rejected block(s); see report ${result.reportPath ?? 'n/a'})`,
      );
    } else if (result.status === 'partial') {
      console.error(
        `warning: partial conversion — ${result.rejected.length} rejected block(s) omitted (see report ${result.reportPath ?? 'n/a'})`,
      );
    }
  } else {
    printHuman(result);
  }
  // fail-closed 失败 → 非零；partial（--on-unsupported warn）已明确 warning → 0。
  process.exitCode = result.status === 'failed' ? 1 : 0;
  return result;
}
