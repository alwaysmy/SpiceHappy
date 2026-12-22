/**
 * Execution layer for the unified `sim` contract.
 *
 * Pipeline: validate input → detect solvers → plan analyses → run the
 * (solver × analysis) task matrix in parallel, each task in its own workDir →
 * parse measurements/metrics inline → merge deterministically.
 *
 * Every failure stays attached to the run that produced it; one broken solver
 * or analysis never hides the successful ones (`status: 'partial'`).
 */

import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createWorkspaceRunDir, finalizeWorkspaceRun } from './workspace.js';
import path from 'node:path';
import type { SpiceHappyConfig } from '../../config.js';
import { isSolverEnabled } from '../../config.js';
import { SOLVERS } from '../../solvers/registry.js';
import { SOLVER_IDS, type SolverId } from '../../solvers/types.js';
import { parseRaw } from '../raw/parse.js';
import { diagnoseOperatingPoint, type OpDiagnostics } from '../diag/op-diag.js';
import { parseNgspiceMeasLog, parseQspiceMeasLog, parseSweepLog } from '../sweep/stats.js';
import type { SolverMetrics } from '../validate/metrics.js';
import { extractMetrics } from '../validate/metrics.js';
import { compareSolverMetrics, DEFAULT_TOLERANCES, type SolverComparison } from '../validate/compare.js';
import { routeHspiceToNgspice } from '../compat/hspice.js';
import { checkNativeEligibility, runNativeAnalysis } from '../native/analyze.js';
import type { NativeEngineOptions } from '../native/circuit.js';
import { importLtspiceAscFile } from '../import/ltspice-asc.js';
import { readTscInventory } from '../tina/tsc-reader.js';
import { buildTscNetlist } from '../tina/tsc-netlist.js';
import { extractSpiceFromTsc } from '../tina/tsc.js';
import { inlineModelDependencies } from '../tina/model-resolver.js';
import {
  SIM_SCHEMA_VERSION,
  type SimComparison,
  type SimMeasurement,
  type SimRequest,
  type SimRequestedSolverId,
  type SimResult,
  type SimRunResult,
  type SimSolverId,
} from './contract.js';
import { planSimulation, parseMeasureCard, type PlannedAnalysis, type SimulationPlan } from './split.js';
import { collectIncludeDeps, runNetlist } from './run.js';
import { cleanupWorkDir } from './workdir.js';
import { loadNativeBackend, type NativeBackend } from '../native/backend.js';

export interface SimulateOptions {
  config?: SpiceHappyConfig;
  /** Optional root for artifacts; defaults to a per-run directory under the workspace. */
  workRoot?: string;
  /** Explicit workspace root; defaults to project/user workspace. */
  workspace?: string;
  signal?: AbortSignal;
  /** Injection point for WASM/dense solver factories and tests. */
  nativeOptions?: NativeEngineOptions;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_CONCURRENCY = 4;

function sanitizeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._#-]+/g, '_');
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** Run async tasks with a bounded number in flight, preserving input order. */
async function runPool<T>(tasks: Array<() => Promise<T>>, limit: number): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, tasks.length)) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= tasks.length) return;
      results[index] = await tasks[index]!();
    }
  });
  await Promise.all(workers);
  return results;
}

function solverOrder(solvers: SimRequestedSolverId[]): SimRequestedSolverId[] {
  return [...new Set(solvers)];
}

const NATIVE_ID = 'native' as const;
const HSPICE_REQUEST_ID = 'hspice' as const;
const AUTO_REQUEST_ID = 'auto' as const;
const ALL_SOLVER_IDS: readonly SimRequestedSolverId[] = [...SOLVER_IDS, NATIVE_ID, HSPICE_REQUEST_ID, AUTO_REQUEST_ID];
const AUTO_EXTERNAL_PRIORITY: readonly SolverId[] = ['ltspice', 'ngspice', 'qspice'];

/** Authoritative preflight check for whether the bundled native engine can handle this circuit. */
function canNativeHandleCircuit(
  text: string,
  analyses: readonly PlannedAnalysis[],
  extraMeasures: readonly string[] = [],
  baseDir?: string,
  nativeOptions?: NativeEngineOptions,
): boolean {
  if (!analyses.every((a) => NATIVE_ANALYSES.has(a.type))) return false;
  const checkOpts = {
    ...(baseDir ? { baseDir } : {}),
    ...(nativeOptions ? { nativeOptions } : {}),
  };
  if (analyses.length === 0) {
    return checkNativeEligibility(text, null, extraMeasures, checkOpts).supported;
  }
  for (const a of analyses) {
    const res = checkNativeEligibility(a.text || text, a.card || null, extraMeasures, checkOpts);
    if (!res.supported) return false;
  }
  return true;
}

function parseSolvers(raw: unknown): SimRequestedSolverId[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('solvers must be a non-empty array of solver ids');
  const out: SimRequestedSolverId[] = [];
  for (const value of raw) {
    const id = String(value).toLowerCase();
    if (!(ALL_SOLVER_IDS as readonly string[]).includes(id)) {
      throw new Error(`unknown solver '${id}' (expected ${ALL_SOLVER_IDS.join(', ')})`);
    }
    if (!out.includes(id as SimRequestedSolverId)) out.push(id as SimRequestedSolverId);
  }
  return out;
}

function parseStringList(raw: unknown, field: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(`${field} must be an array of raw SPICE cards`);
  return raw.map((v) => {
    if (typeof v !== 'string') throw new Error(`${field} entries must be strings`);
    return v;
  });
}

interface LoadedCircuit {
  text: string;
  name: string;
  sha256: string;
  kind: 'netlist-path' | 'netlist-text';
  /** Directory relative includes resolve against (null for text input without baseDir). */
  baseDir: string | null;
  sourcePath: string | null;
  /** Set when the source was a schematic converted to a netlist before running. */
  importedFrom?: 'asc' | 'tsc';
  /** Import-level warnings (e.g. skipped .asc/.tsc records) surfaced in SimResult. */
  importWarnings?: string[];
}

async function loadCircuit(source: SimRequest['circuit']): Promise<LoadedCircuit> {
  if (!source || typeof source !== 'object') throw new Error('circuit is required');
  if (source.kind === 'netlist-path') {
    const file = path.resolve(source.path);
    const ext = path.extname(file).toLowerCase();
    if (ext === '.asc') {
      // `.asc` is an LTspice schematic: import it to a netlist directly so both
      // CLI and agent/HTTP callers can pass a schematic without a manual export.
      const ascOpts = source.ascOptions
        ? {
            ...(source.ascOptions.symbolDirs !== undefined ? { symbolDirs: source.ascOptions.symbolDirs } : {}),
            ...(source.ascOptions.ltspiceDir !== undefined ? { ltspiceDir: source.ascOptions.ltspiceDir } : {}),
            ...(source.ascOptions.allowUnconnected !== undefined
              ? { allowUnconnectedPins: source.ascOptions.allowUnconnected }
              : {}),
          }
        : undefined;
      const imported = await importLtspiceAscFile(file, ascOpts);
      const text = imported.netlist.replace(/^\uFEFF/, '');
      return {
        text,
        name: path.basename(file),
        sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
        kind: 'netlist-path',
        baseDir: path.dirname(file),
        sourcePath: file,
        importedFrom: 'asc',
        importWarnings: imported.report.warnings.map((w) => `[asc] ${w.message ?? w.code}`),
      };
    }
    if (ext === '.tsc') {
      if (!(await exists(file))) {
        throw new Error(
          `.tsc is a TINA schematic (file not found: ${file}). Run \`spicehappy tsc-export <file.tsc> -o <dir>\` or pass an existing .tsc path`,
        );
      }
      const buf = await readFile(file);
      const inv = readTscInventory(buf);
      if (inv.components.length === 0) {
        throw new Error(
          `.tsc static import decoded 0 components (${file}). Run \`spicehappy tsc-export <file.tsc> -o <dir>\` (or \`tina-export\`) to diagnose`,
        );
      }
      const embedded = (await extractSpiceFromTsc(file)).lines;
      const built = buildTscNetlist(inv, buf, { modelLines: embedded });
      if (built.errors.length > 0) {
        throw new Error(
          `.tsc static import hit unsupported records (${built.errors.slice(0, 3).join('; ')}). Run \`spicehappy tsc-export <file.tsc> -o <dir>\` to inspect`,
        );
      }
      const inlined = inlineModelDependencies(built.text, []);
      const text = inlined.text.replace(/^\uFEFF/, '');
      const importWarnings = [
        ...built.warnings.map((w) => `[tsc] ${w}`),
        ...inlined.missing.map((m) => `[tsc] unresolved external model: ${m} (use tsc-export with TINA library)`),
      ];
      return {
        text,
        name: path.basename(file),
        sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
        kind: 'netlist-path',
        baseDir: path.dirname(file),
        sourcePath: file,
        importedFrom: 'tsc',
        ...(importWarnings.length > 0 ? { importWarnings } : {}),
      };
    }
    if (ext === '.tsm') {
      throw new Error('.tsm is a TINA macro container, not a circuit; use `tina-extract` / `decrypt` instead');
    }
    if (!(await exists(file))) throw new Error(`netlist not found: ${file}`);
    const text = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '');
    return {
      text,
      name: path.basename(file),
      sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
      kind: 'netlist-path',
      baseDir: path.dirname(file),
      sourcePath: file,
    };
  }
  if (source.kind === 'netlist-text') {
    const text = source.text.replace(/^\uFEFF/, '');
    if (!text.trim()) throw new Error('netlist-text is empty');
    const baseDir = source.baseDir?.trim() ? path.resolve(source.baseDir.trim()) : null;
    if (baseDir === null) {
      // Relative .include/.inc/.lib cannot be resolved without a base directory; fail
      // closed instead of letting the solver emit a confusing "file not found".
      const rel = text
        .split(/\r?\n/)
        .map((l) => /^\s*\.(?:include|inc|lib)\s+(.+)$/i.exec(l)?.[1]?.trim().replace(/^["']|["']$/g, ''))
        .filter((v): v is string => !!v && !path.isAbsolute(v) && !v.startsWith('<'));
      if (rel.length > 0) {
        throw new Error(
          `netlist-text has relative .include/.inc/.lib references (${rel.slice(0, 3).join(', ')}); provide circuit.baseDir or use circuit.kind='netlist-path' so dependencies can be resolved`,
        );
      }
    }
    const name = source.name?.trim() || 'circuit.cir';
    return {
      text,
      name,
      sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
      kind: 'netlist-text',
      baseDir,
      sourcePath: null,
    };
  }
  throw new Error(`unsupported circuit source kind: ${(source as { kind?: string }).kind ?? 'unknown'}`);
}

function logWarnings(logText: string): string[] {
  return logText
    .split(/\r?\n/)
    .filter((l) => /warning/i.test(l))
    .slice(0, 5)
    .map((l) => l.trim().slice(0, 160));
}

function measuresFromLog(solver: SolverId, logText: string): Record<string, number> {
  const report =
    solver === 'ngspice' ? parseNgspiceMeasLog(logText) : solver === 'qspice' ? parseQspiceMeasLog(logText) : parseSweepLog(logText);
  return report.samples[0]?.measures ?? {};
}

function externalMeasureNames(plan: SimulationPlan): Set<string> {
  const names = new Set<string>();
  for (const card of plan.externalMeasures) {
    const parsed = parseMeasureCard(card);
    if (parsed?.name) names.add(parsed.name.toLowerCase());
  }
  return names;
}

function planWarningsForRun(plan: SimulationPlan): string[] {
  return [...plan.warnings];
}

/**
 * 把比较失败汇总成顶层 warning。`status` 只表达"求解是否跑通"，跨求解器
 * 数值不一致属于领域结果（comparisons 里有逐指标明细），但只看 status 会漏掉它。
 */
export function comparisonWarnings(comparisons: readonly SimComparison[]): string[] {
  const warnings: string[] = [];
  for (const cmp of comparisons) {
    if (cmp.verdict === 'not_comparable') {
      const detail = cmp.metrics
        .filter((m) => m.verdict === 'not_comparable' && m.note)
        .slice(0, 2)
        .map((m) => m.note)
        .join('; ');
      warnings.push(
        `cross-solver comparison not comparable for ${cmp.analysisId} (${cmp.solver})` +
          (detail ? ` — ${detail}` : ' — no common comparable metrics'),
      );
      continue;
    }
    if (cmp.verdict === 'warn') {
      const warned = cmp.metrics.filter((m) => m.verdict === 'warn');
      const sample = warned.slice(0, 3).map((m) => `${m.variable}.${m.metric}`).join(', ');
      warnings.push(
        `cross-solver comparison warning for ${cmp.analysisId} (${cmp.solver}): ${warned.length} metric(s) warned` +
          (sample ? ` — ${sample}${warned.length > 3 ? ', …' : ''}` : ''),
      );
      continue;
    }
    if (cmp.verdict !== 'fail') continue;
    const failed = cmp.metrics.filter((m) => m.verdict === 'fail');
    const sample = failed.slice(0, 3).map((m) => `${m.variable}.${m.metric}`).join(', ');
    warnings.push(
      `cross-solver comparison failed for ${cmp.analysisId} (${cmp.solver}): ${failed.length} metric(s) outside tolerance` +
        (sample ? ` — ${sample}${failed.length > 3 ? ', …' : ''}` : ''),
    );
  }
  return warnings;
}

function unavailableRun(
  solver: SimSolverId,
  version: string | null,
  analysis: PlannedAnalysis,
  error: string,
  plan: SimulationPlan,
  routedFrom?: 'hspice' | 'auto',
): SimRunResult {
  return {
    solver,
    ...(routedFrom ? { routedFrom } : {}),
    solverVersion: version,
    analysisId: analysis.id,
    analysisType: analysis.type,
    analysis: analysis.card,
    origin: analysis.origin,
    ok: false,
    durationMs: 0,
    exitCode: null,
    timedOut: false,
    warnings: planWarningsForRun(plan),
    error,
  };
}

interface ExecuteTask {
  /** Backend that actually executes the netlist (hspice→ngspice, auto→native/external). */
  solver: SimSolverId;
  /** Set when this task came from a routed pseudo-solver request (hspice or auto). */
  routedFrom?: 'hspice' | 'auto';
  version: string | null;
  exePath: string | null;
  analysis: PlannedAnalysis;
  /** Netlist text to write for this run (HSPICE routing may rewrite directives). */
  text: string;
}

const NATIVE_ANALYSES = new Set(['none', 'op', 'tran', 'ac', 'dc', 'tf', 'noise', 'fra']);

export async function simulate(req: SimRequest, opts: SimulateOptions = {}): Promise<SimResult> {
  const config = opts.config ?? {};
  const solvers = solverOrder(parseSolvers(req.solvers));
  const externalAnalyses = parseStringList(req.analyses, 'analyses');
  const externalMeasures = parseStringList(req.measures, 'measures');
  const timeoutMs = req.timeoutMs && req.timeoutMs > 0 ? req.timeoutMs : DEFAULT_TIMEOUT_MS;
  const maxConcurrency = req.maxConcurrency && req.maxConcurrency > 0 ? Math.floor(req.maxConcurrency) : DEFAULT_MAX_CONCURRENCY;
  const keepArtifacts = req.keepArtifacts === true;

  const circuit = await loadCircuit(req.circuit);
  const plan = planSimulation(circuit.text, { analyses: externalAnalyses, measures: externalMeasures });
  const hspiceRequested = solvers.includes(HSPICE_REQUEST_ID);
  const hspiceRoute = hspiceRequested ? routeHspiceToNgspice(circuit.text) : null;
  // HSPICE preprocessing only rewrites directive lines (it never changes analysis
  // cards); plan again on the routed text so per-analysis injected netlists are clean.
  const hspicePlan = hspiceRoute?.routed
    ? planSimulation(hspiceRoute.netlist, { analyses: externalAnalyses, measures: externalMeasures })
    : null;
  const externalNames = externalMeasureNames(plan);
  // Native model-parameter override is an offline diagnostic switch; it may
  // arrive through the request (CLI/HTTP/MCP) or the direct API options.
  const requestedNativeModelParamOverride =
    req.nativeOptions?.allowUnsupportedModelParams === true || opts.nativeOptions?.allowUnsupportedModelParams === true;
  const preflightNativeOptions =
    requestedNativeModelParamOverride || opts.nativeOptions
      ? { ...(opts.nativeOptions ?? {}), ...(requestedNativeModelParamOverride ? { allowUnsupportedModelParams: true } : {}) }
      : undefined;
  const autoUsesNative =
    solvers.includes(AUTO_REQUEST_ID) &&
    canNativeHandleCircuit(circuit.text, plan.analyses, externalMeasures, circuit.baseDir ?? undefined, preflightNativeOptions);
  const needsNative = solvers.includes(NATIVE_ID) || autoUsesNative;
  const nativeModelParamOverride = needsNative && requestedNativeModelParamOverride;
  const effectiveNativeOptions = needsNative ? preflightNativeOptions : undefined;
  const estimatedNativeElements = needsNative
    ? circuit.text.split(/\r?\n/).filter((l) => {
        const t = l.trim();
        return t.length > 0 && !t.startsWith('*') && !t.startsWith('.') && !t.startsWith('+');
      }).length
    : 0;
  const skipWasmForSmallCircuit =
    needsNative &&
    !opts.nativeOptions &&
    process.env['SPICEHAPPY_DISABLE_WASM'] === undefined &&
    estimatedNativeElements <= 40;
  const nativeBackend: NativeBackend = needsNative
    ? skipWasmForSmallCircuit
      ? { options: { ...(effectiveNativeOptions ?? {}), denseFastThreshold: 128 }, dispose: () => {} }
      : await loadNativeBackend(effectiveNativeOptions)
    : { options: effectiveNativeOptions ?? {}, dispose: () => {} };
  // Measurements collected during task execution (native in-process or single-pass external log read).
  const collectedMeasurements = new Map<string, ReadonlyArray<{ name: string; value: number }>>();
  const runKey = (solver: string, analysisId: string): string => `${solver}|${analysisId}`;
  const globalWarnings = [
    ...plan.warnings,
    ...(circuit.importWarnings ?? []),
    ...(nativeBackend.warning ? [nativeBackend.warning] : []),
    ...(nativeModelParamOverride
      ? [
          'NON-DELIVERABLE: allowUnsupportedModelParams=true is an offline diagnostics switch for the native engine; these results must not be used for delivery, benchmarks or releases',
        ]
      : []),
    ...(hspiceRoute?.warnings ?? []),
    ...(hspiceRoute && !hspiceRoute.routed ? [`hspice routing failed: ${hspiceRoute.errors.join('; ')}`] : []),
  ];

  // Detect solvers up front: one failing probe must not abort the matrix.
  const infos = await Promise.all(
    solvers.map(async (id) => {
      if (id === AUTO_REQUEST_ID) {
        if (autoUsesNative) {
          return {
            id,
            engineId: NATIVE_ID as SimSolverId,
            routedFrom: 'auto' as const,
            exePath: null as string | null,
            version: 'native-0.1',
            available: true,
            problems: [] as string[],
          };
        }
        const tried: string[] = [];
        for (const candidate of AUTO_EXTERNAL_PRIORITY) {
          if (!isSolverEnabled(candidate, config)) {
            tried.push(`${candidate}: disabled`);
            continue;
          }
          const info = await SOLVERS[candidate].detect(config);
          if (info.available && info.exePath) {
            return {
              id,
              engineId: candidate as SimSolverId,
              routedFrom: 'auto' as const,
              exePath: info.exePath,
              version: info.version,
              available: true,
              problems: [] as string[],
            };
          }
          tried.push(`${candidate}: ${info.problems.join(', ') || 'unavailable'}`);
        }
        return {
          id,
          engineId: 'ltspice' as SimSolverId,
          routedFrom: 'auto' as const,
          exePath: null as string | null,
          version: null as string | null,
          available: false,
          problems: [`auto routing requires an external solver (${tried.join('; ')})`],
        };
      }
      if (id === NATIVE_ID) {
        return {
          id,
          engineId: NATIVE_ID as SimSolverId,
          routedFrom: undefined,
          exePath: null as string | null,
          version: 'native-0.1',
          available: true,
          problems: [] as string[],
        };
      }
      if (id === HSPICE_REQUEST_ID) {
        if (hspiceRoute && !hspiceRoute.routed) {
          return {
            id,
            engineId: 'ngspice' as SimSolverId,
            routedFrom: 'hspice' as const,
            exePath: null as string | null,
            version: null as string | null,
            available: false,
            problems: [`hspice routing failed: ${hspiceRoute.errors.join('; ')}`],
          };
        }
        if (!isSolverEnabled('ngspice', config)) {
          return {
            id,
            engineId: 'ngspice' as SimSolverId,
            routedFrom: 'hspice' as const,
            exePath: null as string | null,
            version: null as string | null,
            available: false,
            problems: ['hspice → ngspice requested but ngspice is disabled in config (solvers.ngspice.enabled)'],
          };
        }
        const info = await SOLVERS.ngspice.detect(config);
        return {
          id,
          engineId: 'ngspice' as SimSolverId,
          routedFrom: 'hspice' as const,
          exePath: info.exePath,
          version: info.version,
          available: info.available,
          problems: info.problems.map((p) => `hspice → ngspice: ${p}`),
        };
      }
      if (!isSolverEnabled(id, config)) {
        return {
          id,
          engineId: id as SimSolverId,
          routedFrom: undefined,
          exePath: null as string | null,
          version: null as string | null,
          available: false,
          problems: ['disabled in config (solvers.*.enabled)'],
        };
      }
      const info = await SOLVERS[id].detect(config);
      return {
        id,
        engineId: id as SimSolverId,
        routedFrom: undefined,
        exePath: info.exePath,
        version: info.version,
        available: info.available,
        problems: info.problems,
      };
    }),
  );

  const tasks: Array<{ task: ExecuteTask } | { failed: SimRunResult }> = [];
  for (const info of infos) {
    const routedFrom = info.routedFrom;
    const engineId: SimSolverId = info.engineId;
    const analyses = info.id === HSPICE_REQUEST_ID ? (hspicePlan?.analyses ?? plan.analyses) : plan.analyses;
    for (const analysis of analyses) {
      if (!info.available || (engineId !== NATIVE_ID && !info.exePath)) {
        tasks.push({ failed: unavailableRun(engineId, info.version, analysis, `solver not available: ${info.problems.join('; ')}`, plan, routedFrom) });
        continue;
      }
      if (engineId === NATIVE_ID) {
        if (!NATIVE_ANALYSES.has(analysis.type)) {
          tasks.push({ failed: unavailableRun(engineId, info.version, analysis, `native backend does not support .${analysis.type} yet`, plan, routedFrom) });
          continue;
        }
      } else if (analysis.type !== 'none' && analysis.type !== 'control') {
        const card = `.${analysis.type}` as const;
        if (!SOLVERS[engineId].capabilities.analyses.includes(card)) {
          tasks.push({
            failed: unavailableRun(
              engineId,
              info.version,
              analysis,
              `solver ${engineId} does not support ${card}${routedFrom ? ' (routed from hspice)' : ''}`,
              plan,
              routedFrom,
            ),
          });
          continue;
        }
      }
      tasks.push({
        task: {
          solver: engineId,
          ...(routedFrom ? { routedFrom } : {}),
          version: info.version,
          exePath: info.exePath,
          analysis,
          text: analysis.text,
        },
      });
    }
  }

  const created = opts.workRoot === undefined
    ? await createWorkspaceRunDir('sim', {
        ...(opts.workspace !== undefined ? { explicit: opts.workspace } : {}),
        ...(circuit.sourcePath !== null ? { netlistPath: circuit.sourcePath } : {}),
      })
    : null;
  const root = opts.workRoot ?? created!.dir;
  await mkdir(root, { recursive: true });

  // Precompute include dependencies once across the (solver × analysis) matrix.
  const hasExternalTasks = tasks.some((entry) => 'task' in entry && entry.task.solver !== NATIVE_ID);
  const precomputedDeps =
    hasExternalTasks && circuit.sourcePath !== null && circuit.importedFrom === undefined
      ? await collectIncludeDeps(circuit.sourcePath, circuit.baseDir ?? undefined)
      : undefined;

  const executeTask = async (task: ExecuteTask): Promise<SimRunResult> => {
    if (task.solver === NATIVE_ID) {
      const started = Date.now();
      try {
        const native = runNativeAnalysis(task.analysis.text, task.analysis.card, {
          ...nativeBackend.options,
          ...(req.diag ? { diag: true } : {}),
          ...(circuit.baseDir ? { baseDir: circuit.baseDir } : circuit.sourcePath ? { baseDir: path.dirname(circuit.sourcePath) } : {}),
        });
        collectedMeasurements.set(runKey(task.solver, task.analysis.id), native.measurements);
        return {
          solver: task.solver,
          ...(task.routedFrom ? { routedFrom: task.routedFrom } : {}),
          solverVersion: task.version,
          analysisId: task.analysis.id,
          analysisType: task.analysis.type,
          analysis: task.analysis.card,
          origin: task.analysis.origin,
          ok: true,
          durationMs: Date.now() - started,
          exitCode: 0,
          timedOut: false,
          warnings: [...planWarningsForRun(plan), ...native.warnings],
          metrics: native.metrics,
          ...(native.diag !== undefined ? { diag: native.diag } : {}),
        };
      } catch (err) {
        return {
          solver: task.solver,
          ...(task.routedFrom ? { routedFrom: task.routedFrom } : {}),
          solverVersion: task.version,
          analysisId: task.analysis.id,
          analysisType: task.analysis.type,
          analysis: task.analysis.card,
          origin: task.analysis.origin,
          ok: false,
          durationMs: Date.now() - started,
          exitCode: null,
          timedOut: false,
          warnings: planWarningsForRun(plan),
          error: (err as Error).message,
        };
      }
    }

    const runDir = path.join(
      root,
      sanitizeSegment(task.routedFrom ? `${task.routedFrom}-via-${task.solver}` : task.solver),
      sanitizeSegment(task.analysis.id),
    );
    await mkdir(runDir, { recursive: true });
    const netlistName = path.extname(circuit.name) ? circuit.name : `${circuit.name}.cir`;
    const netlistPath = path.join(runDir, netlistName);
    await writeFile(netlistPath, task.text, 'utf8');

    let result;
    const exePath = task.exePath;
    if (!exePath) {
      return {
        solver: task.solver,
        ...(task.routedFrom ? { routedFrom: task.routedFrom } : {}),
        solverVersion: task.version,
        analysisId: task.analysis.id,
        analysisType: task.analysis.type,
        analysis: task.analysis.card,
        origin: task.analysis.origin,
        ok: false,
        durationMs: 0,
        exitCode: null,
        timedOut: false,
        warnings: planWarningsForRun(plan),
        error: `solver ${task.solver} has no executable path`,
      };
    }
    try {
      result = await runNetlist(task.solver, exePath, netlistPath, {
        workDir: runDir,
        timeoutMs,
        ...(task.routedFrom === 'hspice' && task.solver === 'ngspice' ? { ngspiceCompat: 'hs' } : {}),
        ...(precomputedDeps !== undefined ? { precomputedDeps } : {}),
        ...(circuit.baseDir !== null ? { includeRoot: circuit.baseDir } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } catch (err) {
      return {
        solver: task.solver,
        ...(task.routedFrom ? { routedFrom: task.routedFrom } : {}),
        solverVersion: task.version,
        analysisId: task.analysis.id,
        analysisType: task.analysis.type,
        analysis: task.analysis.card,
        origin: task.analysis.origin,
        ok: false,
        durationMs: 0,
        exitCode: null,
        timedOut: false,
        warnings: planWarningsForRun(plan),
        error: (err as Error).message,
      };
    }

    const routeWarnings = task.routedFrom === 'hspice' ? (hspiceRoute?.warnings ?? []) : [];
    const warnings = [...planWarningsForRun(plan), ...routeWarnings];
    if (result.logPath) {
      try {
        // Read log once for both warnings and `.meas` extraction.
        const logText = await readFile(result.logPath, 'utf8');
        warnings.push(...logWarnings(logText));
        if (result.ok) {
          const parsed = measuresFromLog(task.solver, logText);
          const list = Object.entries(parsed)
            .filter(([, value]) => Number.isFinite(value))
            .map(([name, value]) => ({ name, value }));
          if (list.length > 0) {
            collectedMeasurements.set(runKey(task.solver, task.analysis.id), list);
          }
        }
      } catch {
        // log vanished/unreadable — the run status already reflects the process
      }
    }

    let ok = result.ok;
    let error: string | undefined;
    if (!ok) {
      const tail = `${result.stdout}\n${result.stderr}`.trim().split('\n').slice(-3).join(' | ');
      error = `exit=${result.exitCode}${result.timedOut ? ' (timed out)' : ''} ${tail}`.trim();
    }

    let metrics: SolverMetrics | undefined;
    let diag: OpDiagnostics | null | undefined;
    if (ok && (result.rawStatus === 'missing' || !result.rawPath)) {
      if (task.analysis.type === 'control') {
        // ngspice ignores `-r` when a `.control` block is present; a `.control`
        // netlist that prints to log without an explicit `write` exits 0 with no raw.
        warnings.push('RAW_MISSING: .control run exited 0 without producing a raw file');
      } else {
        const msg = 'RAW_MISSING: solver exited 0 without producing a raw file';
        warnings.push(msg);
        ok = false;
        error = error ? `${error} | ${msg}` : msg;
      }
    } else if (ok && result.rawStatus === 'empty') {
      const msg = 'RAW_EMPTY: solver produced an empty raw file';
      warnings.push(msg);
      ok = false;
      error = error ? `${error} | ${msg}` : msg;
    } else if (ok && result.rawPath) {
      try {
        const raw = parseRaw(await readFile(result.rawPath), task.solver);
        metrics = extractMetrics(raw);
        if (req.diag && (task.analysis.type === 'op' || task.analysis.type === 'control')) {
          diag = diagnoseOperatingPoint(raw);
        }
      } catch (err) {
        const msg = `raw parse failed: ${(err as Error).message}`;
        warnings.push(msg);
        ok = false;
        error = error ? `${error} | ${msg}` : msg;
      }
    }

    return {
      solver: task.solver,
      ...(task.routedFrom ? { routedFrom: task.routedFrom } : {}),
      solverVersion: task.version,
      analysisId: task.analysis.id,
      analysisType: task.analysis.type,
      analysis: task.analysis.card,
      origin: task.analysis.origin,
      ok,
      durationMs: result.durationMs,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      warnings,
      ...(error ? { error } : {}),
      ...(metrics ? { metrics } : {}),
      ...(diag !== undefined ? { diag } : {}),
      artifacts: {
        workDir: runDir,
        netlistPath,
        rawPath: result.rawPath,
        logPath: result.logPath,
      },
    };
  };

  const runResults = await runPool(
    tasks.map((entry) => async () => ('failed' in entry ? entry.failed : executeTask(entry.task))),
    maxConcurrency,
  );

  const measurements: SimMeasurement[] = [];
  for (const run of runResults) {
    if (!run.ok) continue;
    for (const m of collectedMeasurements.get(runKey(run.solver, run.analysisId)) ?? []) {
      if (!Number.isFinite(m.value)) continue;
      measurements.push({
        solver: run.solver,
        analysisId: run.analysisId,
        name: m.name,
        value: m.value,
        source: externalNames.has(m.name.toLowerCase()) ? 'external-meas' : 'inline-meas',
      });
    }
  }

  // Comparisons happen between actual backends (deduplicated).
  const comparisonSolvers: SimSolverId[] = [];
  for (const info of infos) {
    if (!comparisonSolvers.includes(info.engineId)) comparisonSolvers.push(info.engineId);
  }

  const comparisons: SimComparison[] = [];
  if (comparisonSolvers.length >= 2) {
    const reference = comparisonSolvers[0]!;
    for (const analysis of plan.analyses) {
      const ref = runResults.find((r) => r.solver === reference && r.analysisId === analysis.id && r.ok && r.metrics);
      if (!ref?.metrics) continue;
      for (const other of comparisonSolvers.slice(1)) {
        const peer = runResults.find((r) => r.solver === other && r.analysisId === analysis.id && r.ok && r.metrics);
        if (!peer?.metrics) continue;
        comparisons.push({
          ...compareSolverMetrics(reference, other, ref.metrics, peer.metrics, DEFAULT_TOLERANCES),
          analysisId: analysis.id,
        });
      }
    }
  }

  const okRuns = runResults.filter((r) => r.ok).length;
  const status: SimResult['status'] = okRuns === runResults.length ? 'ok' : okRuns === 0 ? 'fail' : 'partial';
  const comparisonVerdict: SimResult['comparisonVerdict'] =
    comparisons.length === 0
      ? 'none'
      : comparisons.some((c) => c.verdict === 'fail')
        ? 'fail'
        : comparisons.every((c) => c.verdict === 'pass')
          ? 'pass'
          : 'none';
  // 比较失败不影响 status（status 说的是"求解是否跑成功"），但必须让它可见：
  // 否则 CLI 打印 "compare → fail" 而 status 仍是 "ok"，用户会误读（审计 P1-3）。
  globalWarnings.push(...comparisonWarnings(comparisons));

  const result: SimResult = {
    schemaVersion: SIM_SCHEMA_VERSION,
    status,
    comparisonVerdict,
    circuit: {
      kind: circuit.kind,
      ...(circuit.importedFrom ? { importedFrom: circuit.importedFrom } : {}),
      name: circuit.name,
      sha256: circuit.sha256,
      inlineAnalyses: plan.inlineAnalyses,
      inlineMeasures: plan.inlineMeasures.length,
      externalAnalyses: plan.externalAnalyses,
      externalMeasures: plan.externalMeasures.length,
    },
    runs: runResults,
    measurements,
    ...(comparisons.length > 0 ? { comparisons } : {}),
    warnings: globalWarnings,
    artifacts: { root: keepArtifacts ? root : null, persisted: keepArtifacts },
  };

  // The caller owns explicit workRoots; only temp roots created here are
  // cleaned up. When keeping artifacts, everything stays on disk.
  // 默认根位于 workspace/runs；--keepArtifacts 写 .keep，否则仍按消费后清理。
  if (created !== null) {
    await finalizeWorkspaceRun(root, { keep: keepArtifacts }).catch(() => {});
  }
  if (!keepArtifacts && opts.workRoot === undefined) {
    await rm(root, { recursive: true, force: true });
    for (const run of result.runs) {
      if (run.artifacts) {
        // Paths are dangling after cleanup — mirror the artifact policy.
        run.artifacts = { ...run.artifacts, rawPath: null, logPath: null };
      }
    }
  } else if (!keepArtifacts) {
    // Explicit workRoot: consume-once semantics still apply, but the caller
    // asked for that directory, so leave it alone.
    for (const run of result.runs) {
      if (run.artifacts) run.artifacts = { ...run.artifacts, rawPath: null, logPath: null };
    }
  }

  nativeBackend.dispose();
  return result;
}

/** Best-effort cleanup used by callers that own a persisted run root. */
export async function cleanupSimRoot(result: SimResult): Promise<void> {
  if (result.artifacts?.root) await cleanupWorkDir({ workDir: result.artifacts.root });
}
