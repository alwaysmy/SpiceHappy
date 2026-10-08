import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { SpiceHappyConfig } from '../../config.js';
import { runNetlist } from '../sim/run.js';
import { SOLVERS } from '../../solvers/registry.js';
import type { SolverId } from '../../solvers/types.js';
import { expandSweep, instantiateNetlist, ltspiceMcLines, ltspiceStepLines, type McSpec, type SweepSpec } from './sweep.js';
import { parseSweepLog, statsOf, type SweepReport } from './stats.js';

/**
 * 扫描编排：
 *  A) LTspice 原生 .step（一次启动跑完）—— 快
 *  B) 外部展开（每组合一个网表，逐次运行）—— 求解器无关，ngspice/QSPICE 必须走这条
 */

export interface SweepRunOptions {
  solver: SolverId;
  /** 扫描维度（与 mc 二选一） */
  sweeps?: SweepSpec[];
  /** 蒙特卡洛（与 sweeps 二选一） */
  mc?: McSpec;
  timeoutMs?: number;
  keep?: boolean;
  /** 强制外部展开（即使求解器支持原生 .step） */
  forceExternal?: boolean;
  config?: SpiceHappyConfig;
}

export type SweepRunStatus = 'ok' | 'failed' | 'no-measures';

/** 外部展开的逐组合记录：参数值 + 状态 + 失败原因（审计 §2.3：失败样本不得无声消失）。 */
export interface SweepRunRecord {
  index: number;
  values: Record<string, number>;
  status: SweepRunStatus;
  /** 成功样本对应的 step 号（= index） */
  step?: number;
  error?: string;
}

export interface SweepAccounting {
  /** 请求的总组合数 */
  requested: number;
  /** 产出有效测量的组合数 */
  completed: number;
  /** 进程失败（非零退出/超时/无 log）的组合数 */
  failed: number;
  /** 进程成功但未解析到任何测量的组合数 */
  noMeasures: number;
}

export interface SweepRunResult {
  mode: 'native-step' | 'external';
  solver: SolverId;
  /** = accounting.completed（历史字段，保留兼容） */
  runs: number;
  accounting: SweepAccounting;
  /** 外部展开模式的逐组合记录（native-step 为空数组） */
  records: SweepRunRecord[];
  report: SweepReport;
  rawPaths: string[];
  warnings: string[];
}

function stripBom(text: string): string {
  return text.replace(/^﻿/, '');
}

/**
 * 移除与目标参数冲突的指令（外部展开时必需）：
 *  - 所有 .step 行（我们的展开取代它）
 *  - .param 中定义同名参数的项（我们会注入自己的值）
 * 保留其它 .param（网表自己的默认值）。
 */
function stripConflictingDirectives(text: string, targetParams: Set<string>): string {
  if (targetParams.size === 0) return text;
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (const line of lines) {
    // 去掉所有 .step（我们的展开取代它）
    if (/^\s*\.step\b/i.test(line)) continue;
    const m = /^(\s*\.param\s+)(.+)$/i.exec(line);
    if (!m) {
      out.push(line);
      continue;
    }
    // 逐个赋值过滤：去掉定义了目标参数的那些，保留其余
    const assignments = m[2]!.split(/(?=[A-Za-z_]\w*\s*=)/).filter((a) => a.trim() !== '');
    const kept = assignments.filter((assign) => {
      const name = /^\s*([A-Za-z_]\w*)\s*=/.exec(assign)?.[1];
      return !name || !targetParams.has(name);
    });
    const tail = kept.join(' ').trim();
    if (tail) out.push(m[1]! + tail);
  }
  return out.join('\n');
}

function injectLines(netlistText: string, lines: string[]): string {
  // 插在 .end 之前（若无 .end 则追加）
  const endRe = /^\.end\s*$/im;
  if (endRe.test(netlistText)) {
    return netlistText.replace(endRe, `${lines.join('\n')}\n.end`);
  }
  return `${netlistText}\n${lines.join('\n')}\n.end`;
}

export async function runSweep(netlistPath: string, opts: SweepRunOptions): Promise<SweepRunResult> {
  const solver = SOLVERS[opts.solver];
  const info = await solver.detect(opts.config ?? {});
  if (!info.available || !info.exePath) {
    throw new Error(`solver ${opts.solver} not available: ${info.problems.join('; ')}`);
  }
  // 剥掉 BOM（LTspice 会把它当成非法首字符）
  const netlistText = (await readFile(netlistPath, 'utf8')).replace(/^﻿/, '');

  // ---- 决定模式 ----
  const supportsNative = solver.capabilities.nativeStep && !opts.forceExternal;
  const useNative = supportsNative && opts.sweeps && !opts.mc;

  if (useNative) {
    // A) 原生 .step：注入后单次运行
    const lines = ltspiceStepLines(opts.sweeps!);
    const injected = injectLines(netlistText, lines);
    const tmpDir = path.dirname(path.resolve(netlistPath));
    const injectedPath = path.join(tmpDir, `${path.basename(netlistPath, path.extname(netlistPath))}__sweep${path.extname(netlistPath)}`);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(injectedPath, injected, 'utf8');

    const result = await runNetlist(opts.solver, info.exePath, injectedPath, {
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.keep ? { keepWorkDir: true } : {}),
    });
    if (!result.ok || !result.logPath) {
      throw new Error(`sweep run failed (exit=${result.exitCode}): ${(result.stdout + result.stderr).split('\n').slice(-4).join(' | ')}`);
    }
    const logText = await readFile(result.logPath, 'utf8');
    const report = parseSweepLog(logText);
    const requested = (opts.sweeps ?? []).reduce((acc, s) => acc * expandSweep(s).length, 1);
    const completed = report.samples.length;
    return {
      mode: 'native-step',
      solver: opts.solver,
      runs: completed,
      accounting: { requested, completed, failed: 0, noMeasures: Math.max(0, requested - completed) },
      records: [],
      report,
      rawPaths: result.rawPath ? [result.rawPath] : [],
      warnings: completed === 0 ? ['native .step run produced no measurement samples — check .meas statements in the netlist'] : [],
    };
  }

  // B) 外部展开
  // 外部展开前清理：剥离网表里已有的 .step（否则与我们的展开冲突）
  // 与目标参数重名的 .param 定义（instantiateNetlist 会覆盖它们，这里先去掉防止重复）
  const targetParams = new Set<string>([
    ...(opts.sweeps?.map((s) => s.param) ?? []),
    ...(opts.mc?.params.map((p) => p.param) ?? []),
  ]);
  const cleanedText = stripConflictingDirectives(netlistText, targetParams);

  const combos: Array<{ index: number; values: Record<string, number> }> = [];
  if (opts.mc) {
    const { expandMonteCarlo } = await import('./sweep.js');
    combos.push(...expandMonteCarlo(opts.mc));
  } else if (opts.sweeps && opts.sweeps.length) {
    // 笛卡尔积
    let acc: Array<Record<string, number>> = [{}];
    for (const spec of opts.sweeps) {
      const values = expandSweep(spec);
      const next: Array<Record<string, number>> = [];
      for (const base of acc) for (const v of values) next.push({ ...base, [spec.param]: v });
      acc = next;
    }
    acc.forEach((values, i) => combos.push({ index: i + 1, values }));
  }
  if (combos.length === 0) throw new Error('sweep: no parameter combinations (need sweeps or mc)');

  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const workRoot = await mkdtemp(path.join(tmpdir(), `spicehappy-sweep-${opts.solver}-`));

  const warnings: string[] = [];
  const perRun: Record<string, number[]> = {};
  const samples: Array<{ step: number; measures: Record<string, number> }> = [];
  const records: SweepRunRecord[] = [];
  const rawPaths: string[] = [];

  for (const combo of combos) {
    const text = instantiateNetlist(cleanedText, combo.values);
    const runDir = path.join(workRoot, `run_${combo.index}`);
    const { mkdir } = await import('node:fs/promises');
    await mkdir(runDir, { recursive: true });
    const runNetlistPath = path.join(runDir, path.basename(netlistPath));
    await writeFile(runNetlistPath, text, 'utf8');

    const r = await runNetlist(opts.solver, info.exePath, runNetlistPath, {
      workDir: runDir,
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    });
    if (!r.ok || !r.logPath) {
      const error = `exit=${r.exitCode}${r.timedOut ? ', timed out' : ''}`;
      warnings.push(`run ${combo.index} failed (${error})`);
      records.push({ index: combo.index, values: combo.values, status: 'failed', ...(error ? { error } : {}) });
      continue;
    }
    if (r.rawPath) rawPaths.push(r.rawPath);
    const logText = await readFile(r.logPath, 'utf8');
    const rep = parseSweepLog(logText);
    const first = rep.samples[0];
    if (!first) {
      // 进程成功但 log 中没有任何 .meas 结果：样本缺失必须可见（审计 §2.3）。
      const error = 'solver exited 0 but no measurements parsed from log';
      warnings.push(`run ${combo.index}: ${error}`);
      records.push({ index: combo.index, values: combo.values, status: 'no-measures', error });
      continue;
    }
    samples.push({ step: combo.index, measures: first.measures });
    records.push({ index: combo.index, values: combo.values, status: 'ok', step: combo.index });
    for (const [k, v] of Object.entries(first.measures)) {
      (perRun[k] ??= []).push(v);
    }
  }

  const stats: SweepReport['stats'] = {};
  for (const [name, vals] of Object.entries(perRun)) stats[name] = statsOf(name, vals);

  const accounting: SweepAccounting = {
    requested: combos.length,
    completed: samples.length,
    failed: records.filter((r) => r.status === 'failed').length,
    noMeasures: records.filter((r) => r.status === 'no-measures').length,
  };
  return { mode: 'external', solver: opts.solver, runs: samples.length, accounting, records, report: { samples, stats }, rawPaths, warnings };
}
