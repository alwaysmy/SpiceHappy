/**
 * MCP `measure`：对已有 SPICE raw 做后处理（不重跑仿真）。
 *
 * 复用 `core/raw/parse.ts` 与 `core/validate/metrics.ts`——与 `sim_*` 内联测量
 * 是同一套指标定义，保证"跑出来的数"和"事后算的数"口径一致。
 */

import { readFile } from 'node:fs/promises';
import { parseRaw } from '../core/raw/parse.js';
import type { RawDialect } from '../core/raw/types.js';
import { extractMetrics, type SolverMetrics } from '../core/validate/metrics.js';

export interface MeasureArgs {
  /** raw 文件路径（.raw；LTspice/ngspice/QSPICE 方言自动识别） */
  raw: string;
  /** 覆盖方言识别（旧 ngspice 无 Command: 头时需要） */
  dialect?: RawDialect;
  /** 只返回这些变量（大小写不敏感；不传返回全部） */
  variables?: string[];
}

export interface MeasurePlotInfo {
  index: number;
  plotname: string;
  kind: string;
  nPoints: number;
  variables: string[];
}

export interface MeasureResult {
  raw: string;
  dialect: string;
  rawType: string;
  plots: MeasurePlotInfo[];
  metrics: SolverMetrics;
  /** 请求了但 raw 里不存在的变量（大小写归一后） */
  missingVariables: string[];
}

/** 读 raw → 解析 → 提取与 sim 结果同源的指标。 */
export async function measureRawFile(args: MeasureArgs): Promise<MeasureResult> {
  const path = args.raw?.trim();
  if (!path) throw new Error('measure needs `raw` (path to a SPICE .raw file)');
  const buf = await readFile(path);
  const raw = parseRaw(buf, args.dialect);
  const metrics = extractMetrics(raw);

  const wanted = (args.variables ?? []).map((v) => v.trim().toLowerCase()).filter(Boolean);
  const missing: string[] = [];
  if (wanted.length > 0) {
    const available = new Set<string>();
    for (const plot of metrics.plots) for (const key of Object.keys(plot.variables)) available.add(key);
    for (const key of wanted) if (!available.has(key)) missing.push(key);
    for (const plot of metrics.plots) {
      for (const key of Object.keys(plot.variables)) {
        if (!wanted.includes(key)) delete plot.variables[key];
      }
    }
  }

  const plots: MeasurePlotInfo[] = raw.plots.map((plot, index) => ({
    index,
    plotname: plot.plotname,
    kind: metrics.plots[index]?.kind ?? 'other',
    nPoints: plot.nPoints,
    variables: plot.variables.map((v) => v.name),
  }));

  return {
    raw: path,
    dialect: raw.dialect,
    rawType: raw.rawType,
    plots,
    metrics,
    missingVariables: missing,
  };
}
