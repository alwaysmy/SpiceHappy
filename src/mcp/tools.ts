/**
 * MCP tool implementations (transport-free).
 */

import { readFile } from 'node:fs/promises';
import { loadConfig, isSolverEnabled, resolveDecryptedDir, resolveTinaInstallDir } from '../config.js';
import { lintNetlistFile, lintNetlistText, type LintReport } from '../core/lint/lint.js';
import { simulate } from '../core/sim/execute.js';
import type { CircuitSource, SimRequest, SimRequestedSolverId, SimResult } from '../core/sim/contract.js';
import { NATIVE_CAPABILITIES } from '../core/native/analyze.js';
import { runMonteCarlo, type McMeasureMode, type McSampling } from '../core/native/montecarlo.js';
import { runSweep } from '../core/sweep/run-sweep.js';
import { cleanupWorkDir } from '../core/sim/workdir.js';
import type { McSpec, SweepSpec } from '../core/sweep/sweep.js';
import { detectAll } from '../solvers/registry.js';
import { SOLVER_IDS } from '../solvers/types.js';

export interface CircuitArg {
  path?: string | undefined;
  text?: string | undefined;
  name?: string | undefined;
  baseDir?: string | undefined;
}

export interface SimRunArgs {
  circuit: CircuitArg;
  solvers?: SimRequestedSolverId[] | undefined;
  analyses?: string[] | undefined;
  measures?: string[] | undefined;
  timeoutMs?: number | undefined;
  maxConcurrency?: number | undefined;
  keepArtifacts?: boolean | undefined;
  /** Attach operating-point diagnostics (rail-clamped nodes, near-zero branches, native device regions). */
  diag?: boolean | undefined;
  /** OFFLINE DIAGNOSTICS ONLY */
  allowUnsupportedModelParams?: boolean | undefined;
}

export interface NetlistLintArgs {
  path?: string | undefined;
  text?: string | undefined;
  baseDir?: string | undefined;
  subckt?: string | undefined;
  pins?: string[] | undefined;
  target?: 'native' | 'ngspice' | 'ltspice' | undefined;
  forbid?: string[] | undefined;
}

export interface SweepArg {
  param: string;
  kind: 'lin' | 'log' | 'list';
  start?: number | undefined;
  stop?: number | undefined;
  points?: number | undefined;
  values?: number[] | undefined;
}

export interface SimSweepArgs {
  netlist: string;
  solver?: string | undefined;
  sweeps?: SweepArg[] | undefined;
  mc?: Array<{ param: string; nominal: number; tol: number; distribution?: 'uniform' | 'normal' | undefined }> | undefined;
  runs?: number | undefined;
  seed?: number | undefined;
  timeoutMs?: number | undefined;
  maxConcurrency?: number | undefined;
  keep?: boolean | undefined;
  /** Native Monte Carlo options (used when solver="native"). */
  analysis?: string | undefined;
  sampling?: McSampling | undefined;
  measure?: { node: string; mode: McMeasureMode } | undefined;
  spec?: { min?: number | undefined; max?: number | undefined } | undefined;
}

export function circuitFromArgs(arg: CircuitArg): CircuitSource {
  if (typeof arg?.text === 'string' && arg.text.trim()) {
    return {
      kind: 'netlist-text',
      text: arg.text,
      ...(arg.name ? { name: arg.name } : {}),
      ...(arg.baseDir ? { baseDir: arg.baseDir } : {}),
    };
  }
  if (typeof arg?.path === 'string' && arg.path.trim()) {
    return { kind: 'netlist-path', path: arg.path };
  }
  throw new Error('circuit needs either `path` (netlist file) or `text` (netlist source)');
}

const NATIVE_DEFAULT: SimRequestedSolverId[] = ['native'];

/**
 * 把 MCP 参数对象转成 core 的 `SimRequest`（sim_run 与 jobs_run 共用）。
 */
export function buildSimRequest(args: SimRunArgs): SimRequest {
  const solvers = args.solvers && args.solvers.length > 0 ? args.solvers : NATIVE_DEFAULT;
  return {
    circuit: circuitFromArgs(args.circuit),
    solvers,
    ...(args.analyses ? { analyses: args.analyses } : {}),
    ...(args.measures ? { measures: args.measures } : {}),
    ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
    ...(args.maxConcurrency !== undefined ? { maxConcurrency: args.maxConcurrency } : {}),
    ...(args.keepArtifacts !== undefined ? { keepArtifacts: args.keepArtifacts } : {}),
    ...(args.diag !== undefined ? { diag: args.diag } : {}),
    ...(args.allowUnsupportedModelParams !== undefined
      ? { nativeOptions: { allowUnsupportedModelParams: args.allowUnsupportedModelParams } }
      : {}),
  };
}

export async function netlistLintTool(args: NetlistLintArgs): Promise<LintReport> {
  const opts = {
    ...(args.baseDir ? { baseDir: args.baseDir } : {}),
    ...(args.subckt ? { subckt: args.subckt } : {}),
    ...(args.pins && args.pins.length > 0 ? { pins: args.pins } : {}),
    ...(args.target ? { target: args.target } : {}),
    ...(args.forbid && args.forbid.length > 0 ? { forbid: args.forbid } : {}),
  };
  if (typeof args.text === 'string' && args.text.trim()) {
    return lintNetlistText(args.text, opts);
  }
  if (typeof args.path === 'string' && args.path.trim()) {
    return lintNetlistFile(args.path, opts);
  }
  throw new Error('netlist_lint needs either `path` (netlist file) or `text` (netlist source)');
}

export async function simRunTool(args: SimRunArgs): Promise<SimResult> {
  const config = await loadConfig();
  return simulate(buildSimRequest(args), { config });
}

export async function simCompareTool(args: SimRunArgs): Promise<SimResult> {
  if (!args.solvers || args.solvers.length < 2) {
    throw new Error('sim_compare needs at least 2 solvers (e.g. ["native","ngspice"])');
  }
  return simRunTool(args);
}

export interface SweepToolResult {
  mode: string;
  solver: string;
  accounting: unknown;
  report: unknown;
  warnings: string[];
  workRoot?: string;
}

export async function simSweepTool(args: SimSweepArgs): Promise<SweepToolResult> {
  const config = await loadConfig();
  const solver = (args.solver ?? 'ltspice').toLowerCase();
  if (solver === 'native') {
    if (!args.mc || args.mc.length === 0 || !args.measure) {
      throw new Error('sim_sweep with solver="native" requires `mc` variations and `measure` ({ node, mode })');
    }
    const netlistText = await readFile(args.netlist, 'utf8');
    const mcRes = runMonteCarlo({
      netlist: netlistText,
      analysis: args.analysis ?? '',
      variations: args.mc.map((m) => ({
        element: m.param,
        tolerance: m.tol,
        ...(m.distribution ? { distribution: m.distribution } : {}),
      })),
      runs: args.runs ?? 100,
      ...(args.seed !== undefined ? { seed: args.seed } : {}),
      ...(args.sampling ? { sampling: args.sampling } : {}),
      measure: args.measure,
      ...(args.spec
        ? {
            spec: {
              ...(args.spec.min !== undefined ? { min: args.spec.min } : {}),
              ...(args.spec.max !== undefined ? { max: args.spec.max } : {}),
            },
          }
        : {}),
    });
    return {
      mode: 'native-mc',
      solver: 'native',
      accounting: { total: mcRes.runs, completed: mcRes.completed, failed: mcRes.failed },
      report: mcRes,
      warnings: mcRes.warnings,
    };
  }
  if (!(SOLVER_IDS as readonly string[]).includes(solver)) {
    throw new Error(`unknown solver '${solver}' (expected ${SOLVER_IDS.join(', ')}, native)`);
  }
  if (!isSolverEnabled(solver as (typeof SOLVER_IDS)[number], config)) {
    throw new Error(`solver '${solver}' is disabled in config`);
  }
  if ((!args.sweeps || args.sweeps.length === 0) && (!args.mc || args.mc.length === 0)) {
    throw new Error('sim_sweep needs `sweeps` or `mc`');
  }
  const sweeps: SweepSpec[] | undefined = args.sweeps?.map((s) => ({
    param: s.param,
    kind: s.kind,
    ...(s.start !== undefined ? { start: s.start } : {}),
    ...(s.stop !== undefined ? { stop: s.stop } : {}),
    ...(s.points !== undefined ? { points: s.points } : {}),
    ...(s.values !== undefined ? { values: s.values } : {}),
  }));
  const mc: McSpec | undefined = args.mc
    ? {
        params: args.mc.map((m) => ({
          param: m.param,
          nominal: m.nominal,
          tol: m.tol,
          ...(m.distribution ? { distribution: m.distribution } : {}),
        })),
        runs: args.runs ?? 100,
        ...(args.seed !== undefined ? { seed: args.seed } : {}),
      }
    : undefined;

  const result = await runSweep(args.netlist, {
    solver: solver as (typeof SOLVER_IDS)[number],
    ...(sweeps ? { sweeps } : {}),
    ...(mc ? { mc } : {}),
    ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
    ...(args.maxConcurrency !== undefined ? { maxConcurrency: args.maxConcurrency } : {}),
    ...(args.keep ? { keep: true } : {}),
    config,
  });

  try {
    return {
      mode: result.mode,
      solver: result.solver,
      accounting: result.accounting,
      report: result.report,
      warnings: result.warnings,
      ...(args.keep ? { workRoot: result.workRoot } : {}),
    };
  } finally {
    if (!args.keep) await cleanupWorkDir({ workDir: result.workRoot });
  }
}

export interface InspectArgs {
  kind: 'solvers' | 'limits' | 'metrics' | 'models';
}

export async function inspectTool(args: InspectArgs): Promise<unknown> {
  if (args.kind === 'solvers') {
    const config = await loadConfig();
    const detected = await detectAll(config);
    return {
      solvers: [
        ...detected.values(),
        {
          id: 'native',
          name: 'Native (bundled)',
          available: true,
          version: 'native-0.1',
          exePath: null,
          problems: [],
        },
      ].map((s) => ({
        id: s.id,
        name: s.name,
        enabled: s.id === 'native' ? true : isSolverEnabled(s.id as (typeof SOLVER_IDS)[number], config),
        available: s.available,
        version: s.version,
        exePath: s.exePath,
        problems: s.problems,
      })),
    };
  }
  if (args.kind === 'limits') {
    return {
      native: NATIVE_CAPABILITIES,
      external: [...SOLVER_IDS],
      routing: ['auto', 'hspice'],
    };
  }
  if (args.kind === 'metrics') {
    return {
      ac: ['dcGainDb', 'peakGainDb', 'peakFreq', 'bw3dB', 'unityGainFreq', 'phaseAtBw'],
      tran_op: ['min', 'max', 'final', 'mean', 'rms', 'riseTime1090'],
      dc: ['min', 'max', 'final', 'mean', 'rms', 'riseTime1090 (always null: axis is swept source)'],
      noise: ['densityAt1k', 'densityAt10', 'integratedRms'],
      note: 'metric keys match across solvers by normalized variable name (v(out), i(v1))',
    };
  }
  if (args.kind === 'models') {
    const config = await loadConfig();
    const tina = resolveTinaInstallDir(config);
    const decrypted = resolveDecryptedDir(config);
    return {
      tina: {
        available: tina.path !== null,
        installDir: tina.path,
        source: tina.source,
        hint: tina.hint ?? null,
        modelLibraryDir: tina.path ? `${tina.path}\\SPICELIB` : null,
      },
      decryptedDir: decrypted.path,
      configModelDirs: config.modelDirs ?? [],
      catalog: ['models_inventory', 'models_decrypt', 'models_extract', 'models_find'],
    };
  }
  throw new Error(`inspect: unknown kind '${String((args as { kind?: string }).kind)}'`);
}
