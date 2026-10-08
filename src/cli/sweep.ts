import path from 'node:path';
import { isSolverEnabled, loadConfig } from '../config.js';
import { cleanupWorkDir } from '../core/sim/workdir.js';
import { runSweep } from '../core/sweep/run-sweep.js';
import { parseSpiceValue, type McSpec, type SweepSpec } from '../core/sweep/sweep.js';
import { SOLVER_IDS, type SolverId } from '../solvers/types.js';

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

/** 解析 "Name=lin:start:stop:points" / "Name=log:start:stop:decades" / "Name=list:v1,v2,v3" */
export function parseSweepSpec(text: string): SweepSpec {
  const eq = text.indexOf('=');
  if (eq < 0) throw new Error(`sweep spec must be Name=kind:..., got: ${text}`);
  const param = text.slice(0, eq).trim();
  const rest = text.slice(eq + 1).trim();
  const parts = rest.split(':');
  const kind = parts[0]!.toLowerCase();
  if (kind === 'lin' || kind === 'log') {
    if (parts.length < 4) throw new Error(`sweep ${kind} needs start:stop:points, got: ${rest}`);
    return {
      param,
      kind: kind as 'lin' | 'log',
      start: parseSpiceValue(parts[1]!),
      stop: parseSpiceValue(parts[2]!),
      points: Number(parts[3]),
    };
  }
  if (kind === 'list') {
    const values = rest.slice(rest.indexOf(':') + 1).split(',').map((s) => parseSpiceValue(s.trim()));
    if (values.some((v) => !Number.isFinite(v))) throw new Error(`invalid list values: ${rest}`);
    return { param, kind: 'list', values };
  }
  throw new Error(`unknown sweep kind '${kind}' (expected lin|log|list)`);
}

/** 解析 "Name:nominal:tol[,Name2:nominal:tol...]" */
export function parseMcSpec(text: string, runs: number, seed: number, distribution: 'uniform' | 'normal'): McSpec {
  const params = text.split(',').map((item) => {
    const parts = item.split(':');
    if (parts.length < 3) throw new Error(`mc param must be Name:nominal:tol, got: ${item}`);
    const nominal = parseSpiceValue(parts[1]!);
    const tol = Number(parts[2]);
    if (!Number.isFinite(nominal) || !Number.isFinite(tol)) throw new Error(`invalid mc numbers: ${item}`);
    return { param: parts[0]!.trim(), nominal, tol, distribution };
  });
  return { params, runs, seed };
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
  const solverId = (opts.solver ?? 'ltspice').toLowerCase();
  if (!(SOLVER_IDS as readonly string[]).includes(solverId)) {
    throw new Error(`unknown solver '${solverId}'. valid: ${SOLVER_IDS.join(', ')}`);
  }
  if (!isSolverEnabled(solverId as SolverId, config)) {
    throw new Error(`solver '${solverId}' is disabled in config`);
  }
  if (!opts.sweep?.length && !opts.mc) {
    throw new Error('need --sweep or --mc');
  }

  const sweeps = opts.sweep?.map(parseSweepSpec);
  const mc = opts.mc
    ? parseMcSpec(
        opts.mc,
        opts.runs ? Number(opts.runs) : 100,
        opts.seed ? Number(opts.seed) : 1,
        (opts.distribution as 'uniform' | 'normal') ?? 'uniform',
      )
    : undefined;

  const res = await runSweep(path.resolve(netlist), {
    solver: solverId as SolverId,
    ...(sweeps ? { sweeps } : {}),
    ...(mc ? { mc } : {}),
    ...(opts.external ? { forceExternal: true } : {}),
    ...(opts.timeout ? { timeoutMs: Number(opts.timeout) } : {}),
    ...(opts.keep ? { keep: true } : {}),
    config,
  });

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
