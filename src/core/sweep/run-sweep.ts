import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { SpiceHappyConfig } from '../../config.js';
import { runNetlist } from '../sim/run.js';
import { cleanupWorkDir, markTempWorkDirOwned } from '../sim/workdir.js';
import { createWorkspaceRunDir, finalizeWorkspaceRun } from '../sim/workspace.js';
import { SOLVERS } from '../../solvers/registry.js';
import type { SolverId } from '../../solvers/types.js';
import { expandSweep, instantiateNetlist, ltspiceMcLines, ltspiceStepLines, type McSpec, type SweepSpec } from './sweep.js';
import { parseNgspiceMeasLog, parseQspiceMeasLog, parseSweepLog, statsOf, type SweepReport } from './stats.js';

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
  /**
   * 本次扫描的临时根：native 模式的注入网表与产物、external 模式的逐组合 run 目录
   * 都在这里（输入目录零写入，审计 §5.5）。未 keep 时已登记清理——顶层调用方
   * （CLI/HTTP/MCP）消费完 rawPaths 后调用 cleanupWorkDir({ workDir }) 删除；
   * runSweep 抛错路径自行清理。
   */
  workRoot: string;
}

function stripBom(text: string): string {
  return text.replace(/^﻿/, '');
}

/**
 * 外部展开前的清理：只剥离网表里已有的 .step（我们的展开取代它）。
 * .param 定义**保留**——instantiateNetlist 会正确覆盖目标参数的赋值，
 * 且表达式引用（如 {R*2}）依赖定义存在（审计 §3.2：旧实现删定义导致表达式悬空）。
 */
function stripStepDirectives(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !/^\s*\.step\b/i.test(line))
    .join('\n');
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

  // ---- 工作区根（审计 §5.5）：注入网表与逐组合 run 目录都放 workspace，
  // 绝不写网表所在目录，也不再使用系统 %TEMP%。
  const { writeFile, mkdir } = await import('node:fs/promises');
  const inputDir = path.dirname(path.resolve(netlistPath));
  const created = await createWorkspaceRunDir(`sweep-${opts.solver}`, { netlistPath });
  const workRoot = created.dir;
  if (!opts.keep) {
    markTempWorkDirOwned(workRoot);
  } else {
    await finalizeWorkspaceRun(workRoot, { keep: true }).catch(() => {});
  }

  try {
    if (useNative) {
      // A) 原生 .step：注入后单次运行。注入网表写 workRoot，走 runNetlist 常规
      //    复制/产物机制；includeRoot 让相对 .include 依赖仍按原输入目录解析随行。
      const lines = ltspiceStepLines(opts.sweeps!);
      const injected = injectLines(netlistText, lines);
      const injectedPath = path.join(workRoot, `${path.basename(netlistPath, path.extname(netlistPath))}__sweep${path.extname(netlistPath)}`);
      await writeFile(injectedPath, injected, 'utf8');

      const result = await runNetlist(opts.solver, info.exePath, injectedPath, {
        workDir: workRoot,
        includeRoot: inputDir,
        ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.keep ? { keepWorkDir: true } : {}),
      });
      if (!result.ok || !result.logPath) {
        throw new Error(`sweep run failed (exit=${result.exitCode}): ${(result.stdout + result.stderr).split('\n').slice(-4).join(' | ')}`);
      }
      const logText = await readFile(result.logPath, 'utf8');
      // 日志方言按求解器分派（native .step 同样存在方言差异：LTspice 表格 /
      // QSPICE QPOST 输出；ngspice 无 native step 不走此分支）
      const report = opts.solver === 'qspice' ? parseQspiceMeasLog(logText) : parseSweepLog(logText);
      const requested = (opts.sweeps ?? []).reduce((acc, s) => acc * expandSweep(s).length, 1);
      const completed = report.samples.length;
      // 解析期发现的无效测量（LTspice 24 的 999999 回退、FAIL'ed、QSPICE nan）
      // 必须上抛：completed<requested 时不能只靠"没有样本"的静默结果。
      const warnings = [...report.warnings];
      if (completed === 0) {
        warnings.push('native .step run produced no measurement samples — check .meas statements in the netlist');
      } else if (completed < requested) {
        warnings.push(
          `native .step run parsed ${completed}/${requested} measurement samples — some .meas lines are invalid (see warnings above)`,
        );
      }
      return {
        mode: 'native-step',
        solver: opts.solver,
        runs: completed,
        accounting: { requested, completed, failed: 0, noMeasures: Math.max(0, requested - completed) },
        records: [],
        report,
        rawPaths: result.rawPath ? [result.rawPath] : [],
        warnings,
        workRoot,
      };
    }

    // B) 外部展开
    // 只剥离 .step（我们的展开取代它）；.param 定义保留并由 instantiateNetlist 覆盖
    const cleanedText = stripStepDirectives(netlistText);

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
    if (combos.length > 10_000) throw new Error(`sweep: ${combos.length} combinations exceed cap 10000 (reduce points or dimensions)`);

    const warnings: string[] = [];
    const parseWarnings = new Set<string>();
    const perRun: Record<string, number[]> = {};
    const samples: Array<{ step: number; measures: Record<string, number> }> = [];
    const records: SweepRunRecord[] = [];
    const rawPaths: string[] = [];

    for (const combo of combos) {
      const text = instantiateNetlist(cleanedText, combo.values);
      const runDir = path.join(workRoot, `run_${combo.index}`);
      await mkdir(runDir, { recursive: true });
      const runNetlistPath = path.join(runDir, path.basename(netlistPath));
      await writeFile(runNetlistPath, text, 'utf8');

      const r = await runNetlist(opts.solver, info.exePath, runNetlistPath, {
        workDir: runDir,
        // 实例化网表在 runDir，但相对 .include 引用相对的是原输入目录
        includeRoot: inputDir,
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
      // 审计 §3.3：日志格式按引擎分派——ngspice 是 `name = value` 方言，
      // 不得套用 LTspice 的 `Measurement:` 表 / `name: ...` 行格式
      const rep = opts.solver === 'ngspice'
        ? parseNgspiceMeasLog(logText)
        : opts.solver === 'qspice'
          ? parseQspiceMeasLog(logText)
          : parseSweepLog(logText);
      // 解析层的无效测量事实（哨兵/FAIL'ed/nan）去重后上抛；逐 run 重复的同一
      // 问题只报一次，避免 10000 组合时 warnings 爆炸。
      for (const w of rep.warnings) {
        if (parseWarnings.has(w)) continue;
        parseWarnings.add(w);
        warnings.push(`run ${combo.index}: ${w}`);
      }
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
    return {
      mode: 'external',
      solver: opts.solver,
      runs: samples.length,
      accounting,
      records,
      report: { samples, stats, warnings: [...parseWarnings] },
      rawPaths,
      warnings,
      workRoot,
    };
  } catch (err) {
    // 抛错路径自清（审计 §5.5）：workRoot 是本工具建的临时目录，失败也不能留垃圾。
    // keep 的 workRoot 未登记，此调用为 no-op。
    await cleanupWorkDir({ workDir: workRoot });
    throw err;
  }
}
