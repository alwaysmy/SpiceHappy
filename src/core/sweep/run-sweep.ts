import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SpiceHappyConfig } from '../../config.js';
import * as simRun from '../sim/run.js';
import { cleanupWorkDir, markTempWorkDirOwned } from '../sim/workdir.js';
import { createWorkspaceRunDir, finalizeWorkspaceRun } from '../sim/workspace.js';
import { SOLVERS } from '../../solvers/registry.js';
import type { SolverId } from '../../solvers/types.js';
import { expandMonteCarlo, expandSweep, instantiateNetlist, ltspiceStepLines, type McSpec, type SweepSpec } from './sweep.js';
import { parseNgspiceMeasLog, parseQspiceMeasLog, parseSweepLog, statsOf, type SweepReport } from './stats.js';

/**
 * 扫描编排：
 *  A) LTspice/QSPICE 原生 .step（一次启动跑完）—— 快
 *  B) 外部展开（每组合一个网表，并发池运行，依赖预解析+硬链接）—— 求解器无关
 */

export interface SweepProgress {
  completed: number;
  failed: number;
  total: number;
}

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
  /** 外部展开最大并发数（默认 min(4, CPU 核心数)） */
  maxConcurrency?: number;
  /** 取消信号：触发后停止派发新组合并中止在途求解器进程树 */
  signal?: AbortSignal;
  /** 外部展开逐组合完成回调 */
  onProgress?: (progress: SweepProgress) => void;
  config?: SpiceHappyConfig;
}

export type SweepRunStatus = 'ok' | 'failed' | 'no-measures';

export interface SweepRunRecord {
  index: number;
  values: Record<string, number>;
  status: SweepRunStatus;
  step?: number;
  error?: string;
}

export interface SweepAccounting {
  requested: number;
  completed: number;
  failed: number;
  noMeasures: number;
}

export interface SweepRunResult {
  mode: 'native-step' | 'external';
  solver: SolverId;
  runs: number;
  accounting: SweepAccounting;
  records: SweepRunRecord[];
  report: SweepReport;
  rawPaths: string[];
  warnings: string[];
  workRoot: string;
}

function stripStepDirectives(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !/^\s*\.step\b/i.test(line))
    .join('\n');
}

function injectLines(netlistText: string, lines: string[]): string {
  const endRe = /^\.end\s*$/im;
  if (endRe.test(netlistText)) {
    return netlistText.replace(endRe, `${lines.join('\n')}\n.end`);
  }
  return `${netlistText}\n${lines.join('\n')}\n.end`;
}

function defaultSweepConcurrency(): number {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, Math.min(4, cpus || 2));
}

export async function runSweep(netlistPath: string, opts: SweepRunOptions): Promise<SweepRunResult> {
  if (opts.signal?.aborted) {
    throw new Error('sweep aborted before start');
  }
  const solver = SOLVERS[opts.solver];
  const info = await solver.detect(opts.config ?? {});
  if (!info.available || !info.exePath) {
    throw new Error(`solver ${opts.solver} not available: ${info.problems.join('; ')}`);
  }
  const netlistText = (await readFile(netlistPath, 'utf8')).replace(/^\uFEFF/, '');

  const supportsNative = solver.capabilities.nativeStep && !opts.forceExternal;
  const useNative = supportsNative && opts.sweeps && !opts.mc;

  const inputDir = path.dirname(path.resolve(netlistPath));
  const created = await createWorkspaceRunDir(`sweep-${opts.solver}`, { netlistPath });
  const workRoot = created.dir;
  if (!opts.keep) {
    markTempWorkDirOwned(workRoot);
  } else {
    await finalizeWorkspaceRun(workRoot, { keep: true }).catch(() => {});
  }

  try {
    // 预解析相对 .include/.lib 依赖一次，后续所有组合复用（避免 N 次重复 BFS）。
    let precomputedDeps: string[] | undefined;
    try {
      if (typeof simRun.collectIncludeDeps === 'function') {
        precomputedDeps = await simRun.collectIncludeDeps(netlistPath, inputDir);
      }
    } catch {
      precomputedDeps = undefined;
    }

    if (useNative) {
      const lines = ltspiceStepLines(opts.sweeps!);
      const injected = injectLines(netlistText, lines);
      const injectedPath = path.join(workRoot, `${path.basename(netlistPath, path.extname(netlistPath))}__sweep${path.extname(netlistPath)}`);
      await writeFile(injectedPath, injected, 'utf8');

      const result = await simRun.runNetlist(opts.solver, info.exePath, injectedPath, {
        workDir: workRoot,
        includeRoot: inputDir,
        ...(precomputedDeps !== undefined ? { precomputedDeps } : {}),
        ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.keep ? { keepWorkDir: true } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      if (!result.ok || !result.logPath) {
        throw new Error(`sweep run failed (exit=${result.exitCode}): ${(result.stdout + result.stderr).split('\n').slice(-4).join(' | ')}`);
      }
      const logText = await readFile(result.logPath, 'utf8');
      const report = opts.solver === 'qspice' ? parseQspiceMeasLog(logText) : parseSweepLog(logText);
      const requested = (opts.sweeps ?? []).reduce((acc, s) => acc * expandSweep(s).length, 1);
      const completed = report.samples.length;
      const warnings = [...report.warnings];
      if (completed === 0) {
        warnings.push('native .step run produced no measurement samples — check .meas statements in the netlist');
      } else if (completed < requested) {
        warnings.push(
          `native .step run parsed ${completed}/${requested} measurement samples — some .meas lines are invalid (see warnings above)`,
        );
      }
      opts.onProgress?.({ completed, failed: 0, total: requested });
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

    // B) 外部展开（并发池执行）
    const cleanedText = stripStepDirectives(netlistText);

    const combos: Array<{ index: number; values: Record<string, number> }> = [];
    if (opts.mc) {
      combos.push(...expandMonteCarlo(opts.mc));
    } else if (opts.sweeps && opts.sweeps.length) {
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

    interface ComboOutcome {
      combo: { index: number; values: Record<string, number> };
      record: SweepRunRecord;
      sample?: { step: number; measures: Record<string, number> };
      rawPath?: string;
      warning?: string;
      parseWarnings?: string[];
    }

    const outcomes = new Array<ComboOutcome>(combos.length);
    const concurrency = Math.max(1, Math.min(opts.maxConcurrency ?? defaultSweepConcurrency(), combos.length));
    let nextIdx = 0;
    let doneOk = 0;
    let doneFail = 0;
    const baseName = path.basename(netlistPath);
    const exePath = info.exePath;

    // Pre-create per-run directories and instantiated netlists in deterministic order
    // so parallel solver invocations always begin in combo index order (0, 1, 2...).
    const prepared: Array<{ runDir: string; runNetlistPath: string }> = [];
    for (const combo of combos) {
      const text = instantiateNetlist(cleanedText, combo.values);
      const runDir = path.join(workRoot, `run_${combo.index}`);
      await mkdir(runDir, { recursive: true });
      const runNetlistPath = path.join(runDir, baseName);
      await writeFile(runNetlistPath, text, 'utf8');
      prepared.push({ runDir, runNetlistPath });
    }

    const worker = async (): Promise<void> => {
      for (;;) {
        if (opts.signal?.aborted) return;
        const slot = nextIdx++;
        if (slot >= combos.length) return;
        const combo = combos[slot]!;
        const { runDir, runNetlistPath } = prepared[slot]!;

        const r = await simRun.runNetlist(opts.solver, exePath, runNetlistPath, {
          workDir: runDir,
          includeRoot: inputDir,
          ...(precomputedDeps !== undefined ? { precomputedDeps } : {}),
            ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
          ...(opts.signal ? { signal: opts.signal } : {}),
        });

        if (!r.ok || !r.logPath) {
          const error = `exit=${r.exitCode}${r.timedOut ? ', timed out' : ''}${r.aborted ? ', aborted' : ''}`;
          doneFail++;
          outcomes[slot] = {
            combo,
            record: { index: combo.index, values: combo.values, status: 'failed', error },
            warning: `run ${combo.index} failed (${error})`,
          };
          opts.onProgress?.({ completed: doneOk, failed: doneFail, total: combos.length });
          continue;
        }

        const logText = await readFile(r.logPath, 'utf8');
        const rep = opts.solver === 'ngspice'
          ? parseNgspiceMeasLog(logText)
          : opts.solver === 'qspice'
            ? parseQspiceMeasLog(logText)
            : parseSweepLog(logText);

        const first = rep.samples[0];
        if (!first) {
          const error = 'solver exited 0 but no measurements parsed from log';
          doneFail++;
          outcomes[slot] = {
            combo,
            record: { index: combo.index, values: combo.values, status: 'no-measures', error },
            ...(r.rawPath ? { rawPath: r.rawPath } : {}),
            warning: `run ${combo.index}: ${error}`,
            parseWarnings: rep.warnings,
          };
          opts.onProgress?.({ completed: doneOk, failed: doneFail, total: combos.length });
          continue;
        }

        doneOk++;
        outcomes[slot] = {
          combo,
          record: { index: combo.index, values: combo.values, status: 'ok', step: combo.index },
          sample: { step: combo.index, measures: first.measures },
          ...(r.rawPath ? { rawPath: r.rawPath } : {}),
          parseWarnings: rep.warnings,
        };
        opts.onProgress?.({ completed: doneOk, failed: doneFail, total: combos.length });
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    if (opts.signal?.aborted) {
      throw new Error('sweep aborted via AbortSignal');
    }

    const warnings: string[] = [];
    const parseWarnings = new Set<string>();
    const perRun: Record<string, number[]> = {};
    const samples: Array<{ step: number; measures: Record<string, number> }> = [];
    const records: SweepRunRecord[] = [];
    const rawPaths: string[] = [];

    for (const o of outcomes) {
      if (!o) continue;
      records.push(o.record);
      if (o.rawPath) rawPaths.push(o.rawPath);
      if (o.warning) warnings.push(o.warning);
      if (o.parseWarnings) {
        for (const w of o.parseWarnings) {
          if (parseWarnings.has(w)) continue;
          parseWarnings.add(w);
          warnings.push(`run ${o.combo.index}: ${w}`);
        }
      }
      if (o.sample) {
        samples.push(o.sample);
        for (const [k, v] of Object.entries(o.sample.measures)) {
          (perRun[k] ??= []).push(v);
        }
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
    await cleanupWorkDir({ workDir: workRoot });
    throw err;
  }
}
