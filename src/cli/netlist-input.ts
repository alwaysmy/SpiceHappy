import path from 'node:path';
import { materializeAscInput, type AscImportOptions, type AscImportReport } from '../core/import/ltspice-asc.js';

export interface PreparedNetlistInput {
  /** 实际交给现有管线的网表路径（.asc 时为临时转换结果）。 */
  path: string;
  /** 用户原始输入（.asc 或网表）。 */
  source: string;
  converted: boolean;
  report?: AscImportReport;
  cleanup: () => Promise<void>;
}

/**
 * 统一输入入口：`.asc` 先转换并物化成临时网表；其它扩展名原样透传。
 * 用于 `sim / run / compare / sweep` 按扩展名自动识别原理图。
 */
export async function prepareNetlistInput(input: string, opts: AscImportOptions = {}): Promise<PreparedNetlistInput> {
  const materialized = await materializeAscInput(input, opts);
  if (!materialized) {
    return { path: input, source: input, converted: false, cleanup: async () => {} };
  }
  const { report } = materialized;
  console.error(`[asc] ${path.basename(input)} -> ${materialized.netlistPath} (${report.componentCount} devices, ${report.netCount} nets)`);
  for (const w of report.warnings.slice(0, 3)) console.error(`[asc] warning: [${w.code}] ${w.message}`);
  if (report.warnings.length > 3) console.error(`[asc] … ${report.warnings.length - 3} more warnings`);
  return {
    path: materialized.netlistPath,
    source: input,
    converted: true,
    report,
    cleanup: materialized.cleanup,
  };
}
