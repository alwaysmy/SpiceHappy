import { readFile } from 'node:fs/promises';
import { loadConfig } from '../config.js';
import { crossValidateByRun, compareRawPaths, type CrossValidationReport } from '../core/validate/run-compare.js';
import { parseSolverId, parseSolverList, parseTimeoutMs, parseTolerances } from '../core/validate/request.js';
import type { SolverId } from '../solvers/types.js';
import { prepareNetlistInput } from './netlist-input.js';

export interface CompareCliOptions {
  solver?: string;
  ref?: string;
  json?: boolean;
  tolerances?: string;
  timeout?: string;
  keep?: boolean;
  config?: string;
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

/** spicehappy compare <netlist> —— 跑仿真 + 交叉验证。 */
export async function compareCommand(netlist: string, opts: CompareCliOptions): Promise<void> {
  const config = await loadConfig(opts.config);
  const solverIds = parseSolverList(opts.solver ?? 'ltspice,ngspice', config, { context: 'compare' });
  const reference = parseSolverId(opts.ref, { flag: '--ref' });
  const tolerances = parseTolerances(opts.tolerances, { flag: '--tolerances' });
  const timeoutMs = parseTimeoutMs(opts.timeout, { flag: '--timeout' });
  const prepared = await prepareNetlistInput(netlist);
  let report: CrossValidationReport;
  try {
    report = await crossValidateByRun(prepared.path, solverIds, config, {
      ...(reference !== undefined ? { reference } : {}),
      ...(tolerances !== undefined ? { tolerances } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(opts.keep ? { keep: true } : {}),
    });
  } finally {
    await prepared.cleanup();
  }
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
  const reference = parseSolverId(opts.ref, { flag: '--ref' });
  const tolerances = parseTolerances(opts.tolerances, { flag: '--tolerances' });
  const report = await compareRawPaths(entries, {
    ...(reference !== undefined ? { reference } : {}),
    ...(tolerances !== undefined ? { tolerances } : {}),
  });
  if (opts.json) console.log(JSON.stringify(report, null, 2));
  else printReport(report);
  if (report.verdict === 'fail' || report.verdict === 'not_comparable') process.exitCode = 1;
}
