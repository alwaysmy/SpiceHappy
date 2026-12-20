import { readFile } from 'node:fs/promises';
import { loadConfig } from '../config.js';
import { diagnoseOperatingPoint, type OpDiagnostics } from '../core/diag/op-diag.js';
import { measureAc, measureTran } from '../core/measure/measure.js';
import { parseRaw } from '../core/raw/parse.js';
import type { RawFile } from '../core/raw/types.js';
import { runNetlist } from '../core/sim/run.js';
import { cleanupWorkDir } from '../core/sim/workdir.js';
import { parseSolverList, parseTimeoutMs } from '../core/validate/request.js';
import { runResultToSummary } from '../core/validate/run-compare.js';
import { SOLVERS } from '../solvers/registry.js';
import type { SolverId } from '../solvers/types.js';
import { prepareNetlistInput } from './netlist-input.js';

export interface RunCliOptions {
  solver: string;
  json?: boolean;
  diag?: boolean;
  timeout?: string;
  keep?: boolean;
  config?: string;
  workspace?: string;
}

interface SolverRunReport {
  solver: SolverId;
  ok: boolean;
  durationMs: number;
  rawPath: string | null;
  logPath: string | null;
  workDir: string;
  solverArgs?: string[];
  spiceinitIgnored?: boolean;
  controlRewritten?: boolean;
  error?: string;
  errorCode?: string;
  diag?: OpDiagnostics | null;
  raw?: {
    dialect: string;
    rawType: string;
    plots: Array<{
      plotname: string;
      nPoints: number;
      variables: string[];
      measures?: Record<string, unknown>;
    }>;
  };
}

function parseRawForSolver(solverId: SolverId, rawPath: string): Promise<RawFile> {
  return readFile(rawPath).then((buf) => parseRaw(buf, solverId));
}

function measuresFor(plot: RawFile['plots'][number]): Record<string, unknown> | undefined {
  const name = plot.plotname.toLowerCase();
  if (name.includes('ac')) {
    const vars: Record<string, unknown> = {};
    for (let v = 1; v < plot.series.length; v++) {
      vars[plot.variables[v]?.name ?? `var${v}`] = measureAc(plot, v);
    }
    return { ac: vars };
  }
  if (name.includes('transient')) {
    const vars: Record<string, unknown> = {};
    for (let v = 1; v < plot.series.length; v++) {
      const m = measureTran(plot, v);
      if (m) vars[plot.variables[v]?.name ?? `var${v}`] = m;
    }
    return { transient: vars };
  }
  return undefined;
}

export async function runCommand(netlist: string, opts: RunCliOptions): Promise<SolverRunReport[]> {
  const config = await loadConfig(opts.config);
  const rawTokens = opts.solver.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (rawTokens.includes('native')) {
    throw new Error(
      `run: 'native' is a built-in engine, not an external solver — use 'spicehappy sim -s native <netlist>' instead`,
    );
  }
  // solver 列表/超时校验的唯一来源（审计 §8）：与 compare 及未来 HTTP/MCP 同一函数。
  const solverIds = parseSolverList(opts.solver, config, { context: 'run' });
  const timeoutMs = parseTimeoutMs(opts.timeout, { flag: '--timeout' });

  const reports: SolverRunReport[] = [];
  const prepared = await prepareNetlistInput(netlist);
  try {
  for (const id of solverIds) {
    const solver = SOLVERS[id];
    const info = await solver.detect(config);
    if (!info.available || !info.exePath) {
      reports.push({
        solver: id,
        ok: false,
        durationMs: 0,
        rawPath: null,
        logPath: null,
        workDir: '',
        error: `solver not available: ${info.problems.join('; ')}`,
        errorCode: 'SOLVER_UNAVAILABLE',
      });
      continue;
    }
    const result = await runNetlist(id, info.exePath, prepared.path, {
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(opts.keep ? { keepWorkDir: true } : {}),
      ...(opts.workspace !== undefined ? { workspace: opts.workspace } : {}),
    });
    try {
      // 语义唯一来源：与 runOne/crossValidate 同一套 ok 判定（审计 §2.1 回归）。
      const summary = await runResultToSummary(id, result);
      const report: SolverRunReport = {
        solver: id,
        ok: summary.ok,
        durationMs: summary.durationMs,
        rawPath: summary.rawPath,
        logPath: summary.logPath,
        workDir: result.workDir,
        ...(result.solverArgs !== undefined ? { solverArgs: result.solverArgs } : {}),
        ...(result.spiceinitIgnored !== undefined ? { spiceinitIgnored: result.spiceinitIgnored } : {}),
        ...(result.controlRewritten !== undefined ? { controlRewritten: result.controlRewritten } : {}),
        ...(summary.error !== undefined ? { error: summary.error } : {}),
        ...(summary.errorCode !== undefined ? { errorCode: summary.errorCode } : {}),
      };
      if (summary.ok && summary.rawPath) {
        try {
          const raw = await parseRawForSolver(id, summary.rawPath);
          if (opts.diag) {
            report.diag = diagnoseOperatingPoint(raw);
          }
          report.raw = {
            dialect: raw.dialect,
            rawType: raw.rawType,
            plots: raw.plots.map((p) => {
              const m = measuresFor(p);
              return {
                plotname: p.plotname,
                nPoints: p.nPoints,
                variables: p.variables.map((v) => v.name),
                ...(m ? { measures: m } : {}),
              };
            }),
          };
        } catch (err) {
          report.ok = false;
          report.error = `raw parse failed: ${(err as Error).message}`;
          report.errorCode = 'RAW_PARSE_FAILED';
        }
      }
      reports.push(report);
    } finally {
      // 报告产出（raw 已解析进 report）→ 清理默认临时目录（审计 §5.5）。
      // --keep 的目录未登记，cleanupWorkDir 为 no-op；报告里的路径成为溯源记录。
      await cleanupWorkDir(result);
    }
  }
  } finally {
    await prepared.cleanup();
  }

  if (opts.json) {
    console.log(JSON.stringify(reports, null, 2));
  } else {
    for (const r of reports) {
      console.log(`--- ${r.solver} ${'—'.repeat(40)}`);
      if (!r.ok) {
        console.log(`  FAILED: ${r.error}`);
        continue;
      }
      console.log(`  ok in ${r.durationMs} ms, workDir: ${r.workDir}`);
      for (const p of r.raw?.plots ?? []) {
        console.log(`  plot "${p.plotname}" (${p.nPoints} pts): ${p.variables.join(', ')}`);
        if (p.measures) console.log(`  measures: ${JSON.stringify(p.measures, null, 2)}`);
      }
      if (r.diag) {
        const d = r.diag;
        const railStr = d.rails ? `[${d.rails.vMin.toFixed(3)}, ${d.rails.vMax.toFixed(3)}]V` : 'n/a';
        console.log(
          `  diag: rails=${railStr} clamped=${d.summary.clampedCount} nearZero=${d.summary.nearZeroBranchCount} nonFinite=${d.summary.nonFiniteCount}`,
        );
      }
      if (r.error) console.log(`  warning: ${r.error}`);
    }
  }
  if (reports.some((r) => !r.ok)) process.exitCode = 1;
  return reports;
}
