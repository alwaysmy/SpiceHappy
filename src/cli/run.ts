import { readFile } from 'node:fs/promises';
import { isSolverEnabled, loadConfig } from '../config.js';
import { measureAc, measureTran } from '../core/measure/measure.js';
import { parseRaw } from '../core/raw/parse.js';
import type { RawFile } from '../core/raw/types.js';
import { runNetlist } from '../core/sim/run.js';
import { cleanupWorkDir } from '../core/sim/workdir.js';
import { runResultToSummary } from '../core/validate/run-compare.js';
import { SOLVERS } from '../solvers/registry.js';
import type { SolverId } from '../solvers/types.js';
import { SOLVER_IDS } from '../solvers/types.js';

export interface RunCliOptions {
  solver: string;
  json?: boolean;
  timeout?: string;
  keep?: boolean;
  config?: string;
}

interface SolverRunReport {
  solver: SolverId;
  ok: boolean;
  durationMs: number;
  rawPath: string | null;
  logPath: string | null;
  workDir: string;
  error?: string;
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
  return readFile(rawPath).then((buf) => parseRaw(buf, solverId === 'qspice' ? 'qspice' : undefined));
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
  const requested = opts.solver.split(',').map((s) => s.trim().toLowerCase());
  const solverIds: SolverId[] = [];
  for (const r of requested) {
    if (r === 'all') {
      // `all` = every enabled solver; the user decides per backend in spicehappy.json.
      solverIds.push(...SOLVER_IDS.filter((id) => isSolverEnabled(id, config)));
    } else if ((SOLVER_IDS as readonly string[]).includes(r)) {
      const id = r as SolverId;
      if (!isSolverEnabled(id, config)) {
        throw new Error(`solver '${id}' is disabled in spicehappy.json (solvers.${id}.enabled) — enable it there or remove it from the request`);
      }
      solverIds.push(id);
    } else {
      throw new Error(`Unknown solver '${r}'. Valid: ${SOLVER_IDS.join(', ')}, all`);
    }
  }

  const reports: SolverRunReport[] = [];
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
      });
      continue;
    }
    const result = await runNetlist(id, info.exePath, netlist, {
      ...(opts.timeout ? { timeoutMs: Number(opts.timeout) } : {}),
      ...(opts.keep ? { keepWorkDir: true } : {}),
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
        ...(summary.error !== undefined ? { error: summary.error } : {}),
      };
      if (summary.ok && summary.rawPath) {
        try {
          const raw = await parseRawForSolver(id, summary.rawPath);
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
        }
      }
      reports.push(report);
    } finally {
      // 报告产出（raw 已解析进 report）→ 清理默认临时目录（审计 §5.5）。
      // --keep 的目录未登记，cleanupWorkDir 为 no-op；报告里的路径成为溯源记录。
      await cleanupWorkDir(result);
    }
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
      if (r.error) console.log(`  warning: ${r.error}`);
    }
  }
  if (reports.some((r) => !r.ok)) process.exitCode = 1;
  return reports;
}
