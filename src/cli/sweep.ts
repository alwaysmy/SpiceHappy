import { loadConfig } from '../config.js';
import { cleanupWorkDir } from '../core/sim/workdir.js';
import { runSweep } from '../core/sweep/run-sweep.js';
import type { SweepSpec } from '../core/sweep/sweep.js';
import { prepareNetlistInput } from './netlist-input.js';
import {
  MAX_MC_RUNS,
  parseDistribution,
  parseMcSpec,
  parsePositiveInt,
  parseSeed,
  parseSolverList,
  parseSweepSpec,
  parseTimeoutMs,
} from '../core/validate/request.js';
import { SOLVER_IDS, type SolverId } from '../solvers/types.js';

// 规格解析已迁入 core/validate/request.ts（共享校验层，审计 §8）；
// 此处 re-export 保持既有导入路径（tests/probes/dbg-sweep-spec.ts）可用。
export { parseSweepSpec, parseMcSpec } from '../core/validate/request.js';

export interface SweepCliOptions {
  solver?: string;
  /** e.g. "Rf=lin:1k:100k:11" 或 "Rf=list:1k,10k,100k" */
  sweep?: string[];
  /** e.g. "Rf:100k:0.01,Temp:27:0.05" —— param:nominal:tol */
  mc?: string;
  /** MC 样本数 */
  runs?: string;
  /** MC 随机种子 */
  seed?: string;
  /** 容差分布: uniform | normal */
  distribution?: string;
  /** 强制外部展开（不用原生 .step） */
  external?: boolean;
  timeout?: string;
  keep?: boolean;
  json?: boolean;
  config?: string;
}

function printReport(res: Awaited<ReturnType<typeof runSweep>>): void {
  const a = res.accounting;
  console.log(`sweep: ${res.solver}  mode=${res.mode}  requested=${a.requested} completed=${a.completed} failed=${a.failed} no-measures=${a.noMeasures}`);
  if (res.warnings.length) {
    console.log(`warnings (${res.warnings.length}):`);
    for (const w of res.warnings.slice(0, 5)) console.log(`  ! ${w}`);
  }
  console.log('-'.repeat(72));
  for (const [name, s] of Object.entries(res.report.stats)) {
    const fmt = (v: number) => (Math.abs(v) >= 1e3 || (Math.abs(v) < 1e-3 && v !== 0) ? v.toExponential(4) : v.toPrecision(6));
    console.log(`${name}  (n=${s.n})`);
    console.log(`  mean=${fmt(s.mean)}  σ=${fmt(s.stdDev)}  CV=${s.cvPercent === null ? 'n/a' : s.cvPercent.toFixed(2) + '%'}`);
    console.log(`  min=${fmt(s.min)}  max=${fmt(s.max)}  range=${fmt(s.range)}`);
    console.log(`  3σ=[${fmt(s.mean3Sigma[0])}, ${fmt(s.mean3Sigma[1])}]${s.outliers.length ? `  outliers@steps ${s.outliers.join(',')}` : ''}`);
  }
  if (res.runs === 0) console.log('(no samples parsed — check that the netlist has .meas statements)');
  else if (a.completed < a.requested) console.log(`(incomplete: ${a.requested - a.completed}/${a.requested} samples missing — see records/warnings)`);
  console.log('-'.repeat(72));
  if (res.report.samples.length) {
    const names = Object.keys(res.report.stats);
    console.log('samples:');
    console.log('  step  ' + names.map((n) => n.padEnd(16)).join(''));
    for (const s of res.report.samples.slice(0, 30)) {
      console.log('  ' + String(s.step).padStart(4) + '  ' + names.map((n) => (s.measures[n] ?? NaN).toPrecision(6).padEnd(16)).join(''));
    }
    if (res.report.samples.length > 30) console.log(`  ... and ${res.report.samples.length - 30} more`);
  }
}

export async function sweepCommand(netlist: string, opts: SweepCliOptions): Promise<Awaited<ReturnType<typeof runSweep>>> {
  const config = await loadConfig(opts.config);
  // solver/数值字段的校验统一走共享层（审计 §8）：与 run/compare 同一套语义。
  const solverIds = parseSolverList(opts.solver ?? 'ltspice', config, { context: 'sweep' });
  if (solverIds.length !== 1) {
    throw new Error(
      `sweep runs on exactly one solver, resolved ${solverIds.length}: ${solverIds.join(', ')} — pass a single id (${SOLVER_IDS.join(' | ')})`,
    );
  }
  const solverId: SolverId = solverIds[0]!;
  if (!opts.sweep?.length && !opts.mc) {
    throw new Error('need --sweep or --mc');
  }

  const sweeps: SweepSpec[] | undefined = opts.sweep?.map(parseSweepSpec);
  const runs = parsePositiveInt(opts.runs, { flag: '--runs', max: MAX_MC_RUNS }) ?? 100;
  const seed = parseSeed(opts.seed, { flag: '--seed' }) ?? 1;
  const distribution = parseDistribution(opts.distribution, { flag: '--distribution' });
  const mc = opts.mc ? parseMcSpec(opts.mc, runs, seed, distribution) : undefined;
  const timeoutMs = parseTimeoutMs(opts.timeout, { flag: '--timeout' });

  const prepared = await prepareNetlistInput(netlist);
  let res: Awaited<ReturnType<typeof runSweep>>;
  try {
    res = await runSweep(prepared.path, {
      solver: solverId,
      ...(sweeps ? { sweeps } : {}),
      ...(mc ? { mc } : {}),
      ...(opts.external ? { forceExternal: true } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(opts.keep ? { keep: true } : {}),
      config,
    });
  } finally {
    await prepared.cleanup();
  }

  try {
    if (opts.json) console.log(JSON.stringify(res, null, 2));
    else printReport(res);
    // 完整性退出码（审计 §2.3）：任一样本失败或缺测量 → 非成功。
    // 统计只来自幸存样本时（completed < requested），MC 成品率/分布结论不可信。
    if (res.accounting.failed > 0 || res.accounting.noMeasures > 0 || res.accounting.completed === 0) {
      process.exitCode = 1;
    }
  } finally {
    // 报告产出后清理扫描临时根（审计 §5.5）；--keep 的根未登记，此处为 no-op，
    // rawPaths 保留可用。
    await cleanupWorkDir({ workDir: res.workRoot });
  }
  return res;
}
