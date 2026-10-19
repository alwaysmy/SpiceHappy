/**
 * TINA .TSC 导出网表的后处理（纯函数，不依赖 TINA / 文件系统）。
 *
 * TINA 的 PSpice 导出（命令 0x19）会带出：
 *   - 第一行标题，如 `cload3 (PSpice format)`（不是 SPICE 注释）
 *   - `.LIB` 引用（可能是 TINA 安装路径、空 `.LIB`、`<TINADIR>` 占位）
 *   - `.PROBE`（PSpice 专有）
 *   - 多条分析卡（.AC/.TRAN/.DC/...）——LTspice 会直接报
 *     "More than one analysis specified."
 *
 * 本模块把导出结果规范化为可被单个求解器直接消费的网表：
 *   normalizeTinaNetlist()：注释标题、去 .PROBE、去 TINA .LIB 引用
 *   splitTinaAnalyses()：每个分析卡生成一份派生网表（含对应 .meas）
 *
 * 注意：不翻译方言、不改器件/模型、不删除 `.OPTIONS/.TEMP/.MODEL`。
 */

export const TINA_ANALYSIS_TYPES = ['ac', 'tran', 'dc', 'noise', 'op', 'tf', 'pz'] as const;
export type TinaAnalysisType = (typeof TINA_ANALYSIS_TYPES)[number];

const ANALYSIS_RE = /^\s*\.(ac|tran|dc|noise|op|tf|pz)\b/i;
const MEAS_RE = /^\s*\.meas\s+(ac|tran|dc|noise|op|tf|pz)\b/i;
const END_RE = /^\s*\.end\b/i;

export interface TinaRemovedLine {
  line: number;
  text: string;
  reason: 'tina-library-reference' | 'empty-lib' | 'pspice-probe';
}

export interface TinaNormalizeResult {
  text: string;
  removed: TinaRemovedLine[];
  /** 第一行标题是否被注释化 */
  commentedHeader: boolean;
}

export interface TinaNormalizeOptions {
  /**
   * 保留非空 `.LIB` 引用（默认 false）。
   * TINA 通常把用到的模型内嵌在导出文件里；TSPICE.LIB 等 PSpice 库
   * 喂给 LTspice 会直接报错。需要原始库引用时打开。
   */
  keepLibs?: boolean;
}

/** 规范化 TINA PSpice 导出文本。 */
export function normalizeTinaNetlist(
  text: string,
  opts: TinaNormalizeOptions = {},
): TinaNormalizeResult {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const out: string[] = [];
  const removed: TinaRemovedLine[] = [];
  let commentedHeader = false;
  let firstContentSeen = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!firstContentSeen && trimmed) {
      firstContentSeen = true;
      // TINA 标题行不是 SPICE 注释：`cload3 (PSpice format)`。
      if (/format\)/i.test(trimmed) && !/^[\*.]/.test(trimmed)) {
        out.push(`* ${line}`);
        commentedHeader = true;
        continue;
      }
    }

    if (/^\s*\.probe\b/i.test(line)) {
      removed.push({ line: i + 1, text: line, reason: 'pspice-probe' });
      continue;
    }

    if (/^\s*\.lib\b/i.test(line)) {
      const arg = line.replace(/^\s*\.lib\b/i, '').trim();
      if (!opts.keepLibs || !arg) {
        removed.push({
          line: i + 1,
          text: line,
          reason: arg ? 'tina-library-reference' : 'empty-lib',
        });
        continue;
      }
    }

    out.push(line);
  }

  return { text: `${out.join('\n').replace(/\s+$/, '')}\n`, removed, commentedHeader };
}

export interface TinaAnalysisRun {
  /** ac#1 / tran#1 / dc#1；无分析时为 default；.control 时为 control */
  id: string;
  type: TinaAnalysisType | 'none' | 'control';
  /** 原始分析卡（trim 后） */
  card: string;
  /** 该 run 的完整网表文本 */
  text: string;
  /** 该 run 保留的 .meas 行数 */
  measCount: number;
}

export interface TinaSplitResult {
  analyses: TinaAnalysisRun[];
  warnings: string[];
  controlBlock: boolean;
}

function ensureEnd(lines: string[]): string[] {
  if (!lines.some((l) => END_RE.test(l))) lines.push('.END');
  return lines;
}

/**
 * 按顶层分析卡拆分网表。
 *
 * - 每个分析卡一份网表；其它分析卡移除。
 * - `.meas <type>` 只进入对应类型；无类型的 `.meas` 进入所有 run（pass-through）。
 * - `.control` 块存在时不拆分（ngspice 控制流语义无法安全拆）。
 * - 没有分析卡时返回单个 `default` run。
 */
export function splitTinaAnalyses(text: string): TinaSplitResult {
  const lines = text.split(/\r?\n/);
  const warnings: string[] = [];
  const controlBlock = lines.some((l) => /^\s*\.control\b/i.test(l));

  if (controlBlock) {
    return {
      analyses: [{
        id: 'control',
        type: 'control',
        card: '',
        text: `${ensureEnd([...lines]).join('\n').replace(/\s+$/, '')}\n`,
        measCount: lines.filter((l) => /^\s*\.meas\b/i.test(l)).length,
      }],
      warnings: ['.control block present — analyses are not split; run as a single netlist'],
      controlBlock: true,
    };
  }

  const analyses: Array<{ index: number; type: TinaAnalysisType; card: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const m = ANALYSIS_RE.exec(lines[i]!);
    if (m) analyses.push({ index: i, type: m[1]!.toLowerCase() as TinaAnalysisType, card: lines[i]!.trim() });
  }

  if (analyses.length === 0) {
    return {
      analyses: [{
        id: 'default',
        type: 'none',
        card: '',
        text: `${ensureEnd([...lines]).join('\n').replace(/\s+$/, '')}\n`,
        measCount: lines.filter((l) => /^\s*\.meas\b/i.test(l)).length,
      }],
      warnings: ['no analysis directive found — exported as a single default netlist'],
      controlBlock: false,
    };
  }

  const measureLines = lines.filter((l) => /^\s*\.meas\b/i.test(l));
  const untypedMeasures = measureLines.filter((l) => !MEAS_RE.test(l));
  if (untypedMeasures.length > 0) {
    warnings.push(
      `${untypedMeasures.length} untyped .meas line(s) attached to every analysis — check that the solver accepts them`,
    );
  }

  const firstAnalysisIndex = analyses[0]!.index;
  const counts: Partial<Record<TinaAnalysisType, number>> = {};
  const out: TinaAnalysisRun[] = [];

  for (const analysis of analyses) {
    counts[analysis.type] = (counts[analysis.type] ?? 0) + 1;
    const id = `${analysis.type}#${counts[analysis.type]}`;
    const runLines: string[] = [];
    let measCount = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;

      if (i === firstAnalysisIndex) {
        runLines.push(analysis.card); // 插入当前分析卡（原第一张分析卡的位置）
      }

      if (ANALYSIS_RE.test(line)) continue; // 其它分析卡全部移除

      if (/^\s*\.meas\b/i.test(line)) {
        const m = MEAS_RE.exec(line);
        if (m && m[1]!.toLowerCase() !== analysis.type) continue;
        measCount++;
      }

      runLines.push(line);
    }

    out.push({
      id,
      type: analysis.type,
      card: analysis.card,
      text: `${ensureEnd(runLines).join('\n').replace(/\s+$/, '')}\n`,
      measCount,
    });
  }

  return { analyses: out, warnings, controlBlock: false };
}
