import { readFile } from 'node:fs/promises';
import { isSolverEnabled, loadConfig } from '../config.js';
import { crossValidateByRun, compareRawPaths, type CrossValidationReport } from '../core/validate/run-compare.js';
import type { Tolerances } from '../core/validate/compare.js';
import { SOLVER_IDS, type SolverId } from '../solvers/types.js';

export interface CompareCliOptions {
  solver?: string;
  ref?: string;
  json?: boolean;
  tolerances?: string;
  timeout?: string;
  keep?: boolean;
  config?: string;
}

function parseTolerances(raw?: string): Partial<Tolerances> | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as Partial<Tolerances>;
  } catch (err) {
    throw new Error(`--tolerances must be JSON, e.g. '{"gainDbAbs":0.5,"freqRelPct":5}': ${(err as Error).message}`);
  }
}

function printReport(r: CrossValidationReport): void {
  console.log(`Cross-validation: ${r.netlist}`);
  console.log(`reference=${r.reference}  verdict=${r.verdict.toUpperCase()}  tolerances=${JSON.stringify(r.tolerances)}`);
  console.log('-'.repeat(70));
  for (const run of r.runs) {
    const status = run.ok ? 'ok ' : 'FAIL';
    const warn = run.warnings.length ? `  warnings: ${run.warnings.length}` : '';
    console.log(`[${status}] ${run.solver.padEnd(8)} ${String(run.durationMs).padStart(6)}ms  ${run.rawPath ?? '-'}${warn}`);
    if (run.error) console.log(`       ! ${run.error.split('\n')[0]}`);
    for (const w of run.warnings.slice(0, 2)) console.log(`       ~ ${w}`);
  }
  for (const c of r.comparisons) {
    console.log('-'.repeat(70));
    console.log(`vs ${c.solver}: ${c.verdict.toUpperCase()}`);
    const fails = c.metrics.filter((m) => m.verdict === 'fail');
    const warns = c.metrics.filter((m) => m.verdict === 'warn');
    const ncs = c.metrics.filter((m) => m.verdict === 'not_comparable');
    const passes = c.metrics.filter((m) => m.verdict === 'pass').length;
    for (const m of fails) {
      console.log(`  FAIL ${m.plot}/${m.variable}:${m.metric}  ref=${fmt(m.ref)} other=${fmt(m.other)} diff=${fmt(m.diff)} (tol ${m.tolerance})`);
    }
    for (const m of warns) {
      console.log(`  warn ${m.plot}/${m.variable}:${m.metric}  ref=${fmt(m.ref)} other=${fmt(m.other)} ${m.note ?? ''}`);
    }
    for (const m of ncs) {
      console.log(`  NC  ${m.plot}/${m.variable}:${m.metric}  ${m.note ?? ''}`);
    }
    console.log(`  (${passes} metrics passed, ${fails.length} failed, ${warns.length} warned, ${ncs.length} not comparable)`);
    if (c.onlyInRef.length) console.log(`  only in ref: ${c.onlyInRef.slice(0, 8).join(', ')}${c.onlyInRef.length > 8 ? ' …' : ''}`);
    if (c.onlyInOther.length) console.log(`  only in other: ${c.onlyInOther.slice(0, 8).join(', ')}${c.onlyInOther.length > 8 ? ' …' : ''}`);
  }
  console.log('-'.repeat(70));
}

function fmt(v: number | null): string {
  if (v === null) return 'null';
  if (!Number.isFinite(v)) return String(v);
  if (Math.abs(v) >= 1e6) return (v / 1e6).toPrecision(4) + 'M';
  if (Math.abs(v) >= 1e3) return (v / 1e3).toPrecision(4) + 'k';
  return v.toPrecision(4);
}

function parseSolverList(spec: string | undefined, config: Awaited<ReturnType<typeof loadConfig>>): SolverId[] {
  const requested = (spec ?? 'ltspice,ngspice').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const ids: SolverId[] = [];
  for (const r of requested) {
    if (r === 'all') {
      ids.push(...SOLVER_IDS.filter((id) => isSolverEnabled(id, config)));
    } else if ((SOLVER_IDS as readonly string[]).includes(r)) {
      ids.push(r as SolverId);
    } else {
      throw new Error(`unknown solver '${r}'. valid: ${SOLVER_IDS.join(', ')}, all`);
    }
  }
  return ids;
}

/** spicehappy compare <netlist> —— 跑仿真 + 交叉验证。 */
export async function compareCommand(netlist: string, opts: CompareCliOptions): Promise<void> {
  const config = await loadConfig(opts.config);
  const solverIds = parseSolverList(opts.solver, config);
  const report = await crossValidateByRun(netlist, solverIds, config, {
    ...(opts.ref ? { reference: opts.ref as SolverId } : {}),
    ...(parseTolerances(opts.tolerances) ? { tolerances: parseTolerances(opts.tolerances)! } : {}),
    ...(opts.timeout ? { timeoutMs: Number(opts.timeout) } : {}),
    ...(opts.keep ? { keep: true } : {}),
  });
  if (opts.json) console.log(JSON.stringify(report, null, 2));
  else printReport(report);
  if (report.verdict === 'fail' || report.verdict === 'not_comparable') process.exitCode = 1;
}

/** spicehappy compare-raw --ltspice a.raw --ngspice b.raw —— 离线比对已有 raw。 */
export async function compareRawCommand(opts: CompareCliOptions & { ltspice?: string; ngspice?: string; qspice?: string }): Promise<void> {
  const entries: Array<{ solver: SolverId; path: string }> = [];
  if (opts.ltspice) entries.push({ solver: 'ltspice', path: opts.ltspice });
  if (opts.ngspice) entries.push({ solver: 'ngspice', path: opts.ngspice });
  if (opts.qspice) entries.push({ solver: 'qspice', path: opts.qspice });
  if (entries.length < 2) throw new Error('compare-raw needs at least two of --ltspice/--ngspice/--qspice');
  // 校验文件存在（避免把路径错误当成解析错误）
  for (const e of entries) {
    try {
      await readFile(e.path, { flag: 'r' });
    } catch {
      throw new Error(`raw file not found: ${e.path}`);
    }
  }
  const report = await compareRawPaths(entries, {
    ...(opts.ref ? { reference: opts.ref as SolverId } : {}),
    ...(parseTolerances(opts.tolerances) ? { tolerances: parseTolerances(opts.tolerances)! } : {}),
  });
  if (opts.json) console.log(JSON.stringify(report, null, 2));
  else printReport(report);
  if (report.verdict === 'fail' || report.verdict === 'not_comparable') process.exitCode = 1;
}
