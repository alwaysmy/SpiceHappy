import { readFile } from 'node:fs/promises';
import type { SpiceHappyConfig } from '../../config.js';
import { parseRaw } from '../raw/parse.js';
import { runNetlist } from '../sim/run.js';
import type { RunResult } from '../sim/run.js';
import { cleanupWorkDir } from '../sim/workdir.js';
import { SOLVERS } from '../../solvers/registry.js';
import type { SolverId } from '../../solvers/types.js';
import type { SolverMetrics } from './metrics.js';
import { extractMetrics } from './metrics.js';
import { compareSolverMetrics, DEFAULT_TOLERANCES, type MetricVerdict, type SolverComparison, type Tolerances } from './compare.js';

/**
 * 交叉验证编排层：跑仿真（或读已有 raw）→ 提取规范化指标 → 比对 → 报告。
 * CLI 与 HTTP server 共用这一层；MCP 将来也直接包它。
 *
 * workDir 生命周期（审计 §5.5）：本层是 runNetlist 产物的终端消费方（raw 在这里
 * 解析成指标），消费完即 cleanupWorkDir。未 keep 时报告里的 raw/log 路径是溯源
 * 记录，目录已清理；需要留存产物用 keep: true（CLI --keep）。
 */

export type RunErrorCode = 'SOLVER_UNAVAILABLE' | 'SOLVER_FAILED' | 'RAW_MISSING' | 'RAW_EMPTY' | 'RAW_PARSE_FAILED';

export interface SolverRunSummary {
  solver: SolverId;
  ok: boolean;
  durationMs: number;
  rawPath: string | null;
  logPath: string | null;
  /** 从 .log 抓取的警告样本（ngspice/LTspice 的 warning 行） */
  warnings: string[];
  error?: string;
  errorCode?: RunErrorCode;
}

export interface CrossValidationReport {
  netlist: string;
  reference: SolverId;
  tolerances: Tolerances;
  runs: SolverRunSummary[];
  comparisons: SolverComparison[];
  verdict: MetricVerdict;
}

export interface CompareOptions {
  reference?: SolverId;
  tolerances?: Partial<Tolerances>;
  timeoutMs?: number;
  keep?: boolean;
  workDir?: string;
}

async function collectWarnings(logPath: string | null): Promise<string[]> {
  if (!logPath) return [];
  try {
    const text = await readFile(logPath, 'utf8');
    const hits = text
      .split(/\r?\n/)
      .filter((l) => /warning/i.test(l))
      .slice(0, 5)
      .map((l) => l.trim().slice(0, 160));
    return hits;
  } catch {
    return [];
  }
}

function worstVerdict(vs: MetricVerdict[]): MetricVerdict {
  const rank: Record<MetricVerdict, number> = { fail: 5, not_comparable: 4, warn: 3, pass: 2, skip: 1 };
  let out: MetricVerdict = 'skip';
  for (const v of vs) if (rank[v] > rank[out]) out = v;
  return out;
}

/** 跑网表在多个求解器上，并输出交叉验证报告。 */
export async function crossValidateByRun(
  netlist: string,
  solverIds: SolverId[],
  config: SpiceHappyConfig,
  opts: CompareOptions = {},
): Promise<CrossValidationReport> {
  if (solverIds.length < 2) throw new Error('cross-validation needs at least 2 solvers');
  const reference = opts.reference ?? solverIds[0]!;
  const tolerances: Tolerances = { ...DEFAULT_TOLERANCES, ...(opts.tolerances ?? {}) };

  const runs: SolverRunSummary[] = [];
  const metricsById = new Map<SolverId, SolverMetrics>();

  for (const id of solverIds) {
    const solver = SOLVERS[id];
    const info = await solver.detect(config);
    if (!info.available || !info.exePath) {
      runs.push({
        solver: id,
        ok: false,
        durationMs: 0,
        rawPath: null,
        logPath: null,
        warnings: [],
        error: `solver not available: ${info.problems.join('; ')}`,
      });
      continue;
    }
    const result = await runNetlist(id, info.exePath, netlist, {
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.keep ? { keepWorkDir: true } : {}),
      ...(opts.workDir ? { workDir: opts.workDir } : {}),
    });
    try {
      const warnings = await collectWarnings(result.logPath);
      if (!result.ok) {
        const tail = (result.stdout + '\n' + result.stderr).trim().split('\n').slice(-3).join(' | ');
        runs.push({
          solver: id,
          ok: false,
          durationMs: result.durationMs,
          rawPath: result.rawPath,
          logPath: result.logPath,
          warnings,
          error: `exit=${result.exitCode}${result.timedOut ? ' (timed out)' : ''} ${tail}`,
        });
        continue;
      }
      if (!result.rawPath) {
        runs.push({ solver: id, ok: false, durationMs: result.durationMs, rawPath: null, logPath: result.logPath, warnings, error: 'no raw file produced' });
        continue;
      }
      try {
        const buf = await readFile(result.rawPath);
        const raw = parseRaw(buf, id);
        metricsById.set(id, extractMetrics(raw));
        runs.push({ solver: id, ok: true, durationMs: result.durationMs, rawPath: result.rawPath, logPath: result.logPath, warnings });
      } catch (err) {
        runs.push({
          solver: id,
          ok: false,
          durationMs: result.durationMs,
          rawPath: result.rawPath,
          logPath: result.logPath,
          warnings,
          error: `raw parse failed: ${(err as Error).message}`,
        });
      }
    } finally {
      // 产物已消费（warnings/raw 解析都在上面完成）→ 清理默认临时目录（审计 §5.5）
      await cleanupWorkDir(result);
    }
  }

  return buildReport(netlist, reference, tolerances, runs, metricsById);
}

/**
 * 将 runner 的 RunResult 归约为语义正确的 SolverRunSummary。
 * 成功的唯一形态：进程退出 0、未超时、raw 存在且可完整解析。
 * 任何产物缺失或解析失败都是非成功（2026-10-03 审计 §2.1：此前 CLI
 * 另写一套映射，只写 error 不翻 ok，导致"缺 raw/坏 raw 仍 ok:true 退出 0"）。
 */
export async function runResultToSummary(solverId: SolverId, result: RunResult): Promise<SolverRunSummary> {
  const warnings = await collectWarnings(result.logPath);
  if (!result.ok) {
    const tail = (result.stdout + '\n' + result.stderr).trim().split('\n').slice(-3).join(' | ');
    return {
      solver: solverId,
      ok: false,
      durationMs: result.durationMs,
      rawPath: result.rawPath,
      logPath: result.logPath,
      warnings,
      error: `exit=${result.exitCode}${result.timedOut ? ' (timed out)' : ''} ${tail}`.trim(),
      errorCode: 'SOLVER_FAILED',
    };
  }
  if (!result.rawPath) {
    return {
      solver: solverId,
      ok: false,
      durationMs: result.durationMs,
      rawPath: null,
      logPath: result.logPath,
      warnings,
      error: 'RAW_MISSING: no raw file produced',
      errorCode: 'RAW_MISSING',
    };
  }
  if (result.rawStatus === 'empty') {
    return {
      solver: solverId,
      ok: false,
      durationMs: result.durationMs,
      rawPath: result.rawPath,
      logPath: result.logPath,
      warnings,
      error: 'RAW_EMPTY: raw file is 0 bytes',
      errorCode: 'RAW_EMPTY',
    };
  }
  try {
    const buf = await readFile(result.rawPath);
    if (buf.length === 0) {
      return {
        solver: solverId,
        ok: false,
        durationMs: result.durationMs,
        rawPath: result.rawPath,
        logPath: result.logPath,
        warnings,
        error: 'RAW_EMPTY: raw file is 0 bytes',
        errorCode: 'RAW_EMPTY',
      };
    }
    parseRaw(buf, solverId); // 解析即校验
    return { solver: solverId, ok: true, durationMs: result.durationMs, rawPath: result.rawPath, logPath: result.logPath, warnings };
  } catch (err) {
    return {
      solver: solverId,
      ok: false,
      durationMs: result.durationMs,
      rawPath: result.rawPath,
      logPath: result.logPath,
      warnings,
      error: `raw parse failed: ${(err as Error).message}`,
      errorCode: 'RAW_PARSE_FAILED',
    };
  }
}

/** 单求解器运行 + 指标提取（/run 端点与 doctor 风格检查共用）。 */
export async function runOne(
  netlist: string,
  solverId: SolverId,
  config: SpiceHappyConfig,
  opts: CompareOptions = {},
): Promise<SolverRunSummary & { metrics?: SolverMetrics }> {
  const solver = SOLVERS[solverId];
  const info = await solver.detect(config);
  if (!info.available || !info.exePath) {
    return { solver: solverId, ok: false, durationMs: 0, rawPath: null, logPath: null, warnings: [], error: `solver not available: ${info.problems.join('; ')}` };
  }
  const result = await runNetlist(solverId, info.exePath, netlist, {
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.keep ? { keepWorkDir: true } : {}),
    ...(opts.workDir ? { workDir: opts.workDir } : {}),
  });
  // runResultToSummary 内部读 raw/log 完成语义判定 → 消费完再清理（审计 §5.5）
  const summary = await runResultToSummary(solverId, result);
  try {
    if (!summary.ok) return summary;
    try {
      const buf = await readFile(summary.rawPath!);
      const raw = parseRaw(buf, solverId);
      return { ...summary, metrics: extractMetrics(raw) };
    } catch (err) {
      return { ...summary, ok: false, error: `raw parse failed: ${(err as Error).message}` };
    }
  } finally {
    await cleanupWorkDir(result);
  }
}

/** 不跑仿真：直接比对已有的 raw 文件（离线模式，适合缓存结果与回归）。 */export async function compareRawPaths(
  entries: Array<{ solver: SolverId; path: string }>,
  opts: CompareOptions = {},
): Promise<CrossValidationReport> {
  if (entries.length < 2) throw new Error('cross-validation needs at least 2 raw files');
  const reference = opts.reference ?? entries[0]!.solver;
  const tolerances: Tolerances = { ...DEFAULT_TOLERANCES, ...(opts.tolerances ?? {}) };
  const runs: SolverRunSummary[] = [];
  const metricsById = new Map<SolverId, SolverMetrics>();
  for (const e of entries) {
    try {
      const buf = await readFile(e.path);
      const raw = parseRaw(buf, e.solver);
      metricsById.set(e.solver, extractMetrics(raw));
      runs.push({ solver: e.solver, ok: true, durationMs: 0, rawPath: e.path, logPath: null, warnings: [] });
    } catch (err) {
      runs.push({ solver: e.solver, ok: false, durationMs: 0, rawPath: e.path, logPath: null, warnings: [], error: (err as Error).message });
    }
  }
  return buildReport(entries.map((e) => e.path).join(' vs '), reference, tolerances, runs, metricsById);
}

function buildReport(
  netlist: string,
  reference: SolverId,
  tolerances: Tolerances,
  runs: SolverRunSummary[],
  metricsById: Map<SolverId, SolverMetrics>,
): CrossValidationReport {
  const comparisons: SolverComparison[] = [];
  const refMetrics = metricsById.get(reference);
  const anyRunFailed = runs.some((r) => !r.ok);
  if (refMetrics) {
    for (const [id, m] of metricsById) {
      if (id === reference) continue;
      comparisons.push(compareSolverMetrics(reference, id, refMetrics, m, tolerances));
    }
  }
  const verdicts = comparisons.map((c) => c.verdict);
  const verdict: MetricVerdict = anyRunFailed || !refMetrics
    ? 'fail'
    : comparisons.length === 0
      ? 'fail'
      : worstVerdict(verdicts);
  return { netlist, reference, tolerances, runs, comparisons, verdict };
}
