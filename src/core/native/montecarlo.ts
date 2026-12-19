/**
 * Monte Carlo / LHS for the native engine.
 *
 * Port of the validated Python prototype (`sim_mc.py`):
 *   - per-element relative tolerance, uniform ±tol or normal with tol = 3σ
 *   - plain MC or Latin Hypercube sampling, deterministic seed
 *   - one measurement per run (final/max/min/mean/rms or AC metrics)
 *   - mean/std/percentiles/yield against an optional spec
 */

import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { timeWeightedMoments } from '../measure/measure.js';
import type { SolverMetrics, VarMetrics } from '../validate/metrics.js';
import { parseNativeNetlist, type NativeNetlist } from './netlist.js';
import { parseNativeAnalysis, runNativeAnalysisOn, validateNativeAnalysis } from './analyze.js';
import { nativeWorkerConfig } from './backend.js';
import { NativeCircuit, type NativeEngineOptions } from './circuit.js';

export type McDistribution = 'uniform' | 'normal';
export type McSampling = 'mc' | 'lhs';
export type McMeasureMode =
  | 'final'
  | 'max'
  | 'min'
  | 'mean'
  | 'rms'
  | 'riseTime1090'
  | 'bw3dB'
  | 'peakGainDb'
  | 'dcGainDb'
  | 'unityGainFreq'
  | 'phaseAtBw';

export interface McVariation {
  element: string;
  /** Relative tolerance: 0.01 = ±1% (normal: 3σ). */
  tolerance: number;
  distribution?: McDistribution;
}

export interface McStats {
  n: number;
  mean: number;
  std: number;
  min: number;
  max: number;
  p1: number;
  p5: number;
  p50: number;
  p95: number;
  p99: number;
  /** Pass fraction when a spec is provided. */
  yield?: number;
}

export interface McRequest {
  netlist: string;
  /** Raw analysis card, e.g. `.tran 10u 5m UIC`. Empty = `.op`. */
  analysis: string;
  variations: McVariation[];
  runs: number;
  seed?: number;
  sampling?: McSampling;
  measure: { node: string; mode: McMeasureMode };
  spec?: { min?: number; max?: number };
  nativeOptions?: NativeEngineOptions;
}

export interface McResult {
  runs: number;
  completed: number;
  failed: number;
  seed: number;
  sampling: McSampling;
  variations: McVariation[];
  measure: { node: string; mode: McMeasureMode };
  stats: McStats;
  yield?: number;
  samples: number[];
  durationMs: number;
  warnings: string[];
}

/** Small deterministic PRNG (mulberry32). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rng: () => number): number {
  // Box-Muller, one value per call.
  const u = Math.max(rng(), Number.EPSILON);
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** Acklam rational approximation of the inverse standard normal CDF (max error < 1.15e-9). */
function invNorm(pIn: number): number {
  const p = Math.min(Math.max(pIn, 1e-12), 1 - 1e-12);
  const a1 = -3.969683028665376e+01, a2 = 2.209460984245205e+02, a3 = -2.759285104469687e+02;
  const a4 = 1.383577518672690e+02, a5 = -3.066479806614716e+01, a6 = 2.506628277459239e+00;
  const b1 = -5.447609879822406e+01, b2 = 1.615858368580409e+02, b3 = -1.556989798598866e+02;
  const b4 = 6.680131188771972e+01, b5 = -1.328068155288572e+01;
  const c1 = -7.784894002430293e-03, c2 = -3.223964580411365e-01, c3 = -2.400758277161838e+00;
  const c4 = -2.549732539343734e+00, c5 = 4.374664141464968e+00, c6 = 2.938163982698783e+00;
  const d1 = 7.784695709041462e-03, d2 = 3.224671290700398e-01, d3 = 2.445134137142996e+00;
  const d4 = 3.754408661907416e+00;
  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) / ((((d1 * q + d2) * q + d3) * q + d4) * q + 1);
  }
  if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    return ((((((a1 * r + a2) * r + a3) * r + a4) * r + a5) * r + a6) * q) / (((((b1 * r + b2) * r + b3) * r + b4) * r + b5) * r + 1);
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) / ((((d1 * q + d2) * q + d3) * q + d4) * q + 1);
}

/** Relative deviations [runs][dims]. */
export function sampleDeviations(
  variations: McVariation[],
  runs: number,
  seed: number,
  sampling: McSampling,
): number[][] {
  const rng = mulberry32(seed);
  const d = variations.length;
  const out: number[][] = Array.from({ length: runs }, () => new Array<number>(d).fill(0));

  if (sampling === 'lhs') {
    for (let j = 0; j < d; j++) {
      const v = variations[j]!;
      const isNormal = (v.distribution ?? 'uniform') === 'normal';
      const order = Array.from({ length: runs }, (_, i) => i);
      for (let i = runs - 1; i > 0; i--) {
        const k = Math.floor(rng() * (i + 1));
        [order[i], order[k]] = [order[k]!, order[i]!];
      }
      for (let i = 0; i < runs; i++) {
        const p = (order[i]! + rng()) / runs;
        if (isNormal) {
          const z = Math.max(-3, Math.min(3, invNorm(p))) / 3;
          out[i]![j] = z * v.tolerance;
        } else {
          out[i]![j] = (p * 2 - 1) * v.tolerance;
        }
      }
    }
    return out;
  }

  for (let i = 0; i < runs; i++) {
    for (let j = 0; j < d; j++) {
      const v = variations[j]!;
      if ((v.distribution ?? 'uniform') === 'normal') {
        const z = Math.max(-3, Math.min(3, gaussian(rng))) / 3;
        out[i]![j] = z * v.tolerance;
      } else {
        out[i]![j] = (rng() * 2 - 1) * v.tolerance;
      }
    }
  }
  return out;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  if (sorted.length === 1) return sorted[0]!;
  const at = (sorted.length - 1) * (p / 100);
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (at - lo);
}

export function statsOf(values: number[], spec?: { min?: number; max?: number }): McStats {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const mean = sorted.reduce((a, b) => a + b, 0) / n;
  const variance = n > 1 ? sorted.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) : 0;
  const stats: McStats = {
    n,
    mean,
    std: Math.sqrt(variance),
    min: sorted[0]!,
    max: sorted[n - 1]!,
    p1: percentile(sorted, 1),
    p5: percentile(sorted, 5),
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
  };
  if (spec && (spec.min !== undefined || spec.max !== undefined)) {
    const pass = values.filter((v) => (spec.min === undefined || v >= spec.min) && (spec.max === undefined || v <= spec.max)).length;
    stats.yield = pass / n;
  }
  return stats;
}

function metricOf(metrics: SolverMetrics, node: string, mode: McMeasureMode): number | null {
  const key = node.toLowerCase().startsWith('v(') ? node.toLowerCase() : `v(${node.toLowerCase()})`;
  for (const plot of metrics.plots) {
    for (const [name, value] of Object.entries(plot.variables)) {
      if (name !== key) continue;
      const got = pick(value, mode);
      if (got !== null && Number.isFinite(got)) return got;
    }
  }
  return null;
}

function pick(value: VarMetrics, mode: McMeasureMode): number | null {
  if (value.kind === 'ac') {
    switch (mode) {
      case 'dcGainDb':
      case 'peakGainDb':
      case 'bw3dB':
      case 'unityGainFreq':
      case 'phaseAtBw':
        return value[mode];
      default:
        throw new Error(`metric '${mode}' needs a transient/operating-point analysis (got AC)`);
    }
  }
  if (value.kind === 'noise') {
    throw new Error(`metric '${mode}' is not available for noise plots`);
  }
  switch (mode) {
    case 'final':
    case 'max':
    case 'min':
    case 'mean':
    case 'rms':
      return value[mode];
    case 'riseTime1090':
      return value.riseTime1090;
    default:
      throw new Error(`metric '${mode}' needs an AC analysis`);
  }
}

function cloneNetlist(nl: NativeNetlist): NativeNetlist {
  return {
    models: nl.models,
    warnings: [],
    modelParamIssues: [...nl.modelParamIssues],
    // .meas 与拓扑无关；保留以便每轮后处理语义一致（MC 本身读 metrics）。
    meas: [...nl.meas],
    four: [...nl.four],
    temperatureC: nl.temperatureC,
    ...(nl.tranMethod !== undefined ? { tranMethod: nl.tranMethod } : {}),
    // `.ic` / `.nodeset` 属于分析初值语义，与参数扰动无关，原样保留。
    ic: {
      nodeVoltages: new Map(nl.ic.nodeVoltages),
      inductorCurrents: new Map(nl.ic.inductorCurrents),
    },
    nodeset: new Map(nl.nodeset),
    elements: nl.elements.map((e) => ({
      ...e,
      nodes: [...e.nodes],
      params: { ...e.params },
      ...(e.ctrlNodes ? { ctrlNodes: [...e.ctrlNodes] as [string, string] } : {}),
    })),
  };
}

const PERTURBABLE = new Set(['R', 'C', 'L', 'V', 'I']);

type SliceResult = { samples: number[]; failed: number; firstError: string | null };
type McSlice = Pick<McRequest, 'analysis' | 'variations' | 'measure'> & {
  netlist: NativeNetlist;
  devs: number[][];
};

/** Validate and expand includes exactly once, before any worker or sample is started. */
function prepareBatch(req: McRequest) {
  if (!Number.isInteger(req.runs) || req.runs < 1) throw new Error('monte carlo runs must be a positive integer');
  if (req.runs > 100_000) throw new Error('monte carlo runs exceed cap 100000');
  if (req.variations.length === 0) throw new Error('monte carlo needs at least one variation');
  for (const v of req.variations) {
    if (!(v.tolerance >= 0) || !Number.isFinite(v.tolerance)) {
      throw new Error(`variation ${v.element}: tolerance must be a non-negative finite number`);
    }
  }

  const parsed = parseNativeNetlist(req.netlist, req.nativeOptions);
  const byName = new Map(parsed.elements.map((e) => [e.name, e]));
  const warnings = validateNativeAnalysis(parsed, parseNativeAnalysis(req.analysis), req.nativeOptions);
  for (const v of req.variations) {
    const el = byName.get(v.element.toUpperCase());
    if (!el) throw new Error(`variation element ${v.element} not found in netlist`);
    if (!PERTURBABLE.has(el.kind)) {
      throw new Error(`variation element ${v.element} (${el.kind}) has no multiplicative value; only R/C/L/V/I are supported`);
    }
    if (el.value === 0 && !el.source) warnings.push(`${v.element} has value 0 — tolerance has no effect`);
  }

  const seed = req.seed ?? 1;
  const sampling = req.sampling ?? 'mc';
  const devs = sampleDeviations(req.variations, req.runs, seed, sampling);
  const slice: McSlice = {
    netlist: parsed, analysis: req.analysis, variations: req.variations, measure: req.measure, devs,
  };
  return { seed, sampling, warnings, slice };
}

export function runMonteCarlo(req: McRequest): McResult {
  const batch = prepareBatch(req);
  const started = Date.now();
  return finishBatch(req, batch, executeMonteCarloSlice(batch.slice, req.nativeOptions), started);
}

function finishBatch(
  req: McRequest,
  { seed, sampling, warnings }: ReturnType<typeof prepareBatch>,
  { samples, failed, firstError }: SliceResult,
  started: number,
): McResult {
  if (samples.length === 0) {
    throw new Error(`monte carlo produced no successful samples${firstError ? ` (first error: ${firstError})` : ''}`);
  }
  if (failed > 0) warnings.push(`${failed}/${req.runs} samples failed${firstError ? ` (first error: ${firstError})` : ''}`);

  const stats = statsOf(samples, req.spec);
  return {
    runs: req.runs,
    completed: samples.length,
    failed,
    seed,
    sampling,
    variations: req.variations,
    measure: req.measure,
    stats,
    ...(stats.yield !== undefined ? { yield: stats.yield } : {}),
    samples,
    durationMs: Date.now() - started,
    warnings,
  };
}

function scalarFromTrace(times: Float64Array, values: Float64Array, mode: McMeasureMode): number {
  const n = values.length;
  if (n === 0) return NaN;
  if (mode === 'final') return values[n - 1]!;
  if (mode === 'max') {
    let m = -Infinity;
    for (let i = 0; i < n; i++) if (values[i]! > m) m = values[i]!;
    return m;
  }
  if (mode === 'min') {
    let m = Infinity;
    for (let i = 0; i < n; i++) if (values[i]! < m) m = values[i]!;
    return m;
  }
  if (mode === 'mean' || mode === 'rms') return timeWeightedMoments(times, values)[mode];
  return NaN;
}

function executeMonteCarloSlice(
  { netlist: parsed, analysis, measure, variations, devs }: McSlice,
  nativeOptions?: NativeEngineOptions,
): SliceResult {
  const workNl = cloneNetlist(parsed);
  const workByName = new Map(workNl.elements.map((e) => [e.name, e]));
  const targetEls = variations.map((v) => workByName.get(v.element.toUpperCase())!);
  const baseVals = targetEls.map((el) => el.value);
  const baseSources = targetEls.map((el) => el.source);
  const parsedAnalysis = parseNativeAnalysis(analysis || '.op');
  const scalarModes = new Set<McMeasureMode>(['final', 'max', 'min', 'mean', 'rms']);
  const rawNode = measure.node.trim().toLowerCase();
  const nodeName = rawNode.startsWith('v(') && rawNode.endsWith(')') ? rawNode.slice(2, -1) : rawNode;
  const noModelIssues = parsed.modelParamIssues.every((x) => x.kind === 'annotation-param');
  const isVoltage = !rawNode.startsWith('i(');
  const canFastOp = parsedAnalysis.kind === 'op' && scalarModes.has(measure.mode) && noModelIssues && isVoltage;
  const canFastTran = parsedAnalysis.kind === 'tran' && scalarModes.has(measure.mode) && noModelIssues && isVoltage;

  const samples: number[] = [];
  let failed = 0;
  let firstError: string | null = null;

  for (const row of devs) {
    for (let j = 0; j < targetEls.length; j++) {
      const scale = 1 + row[j]!;
      const el = targetEls[j]!;
      el.value = baseVals[j]! * scale;
      const baseSrc = baseSources[j];
      if (baseSrc) {
        if (baseSrc.kind === 'pulse') {
          el.source = { ...baseSrc, v1: baseSrc.v1 * scale, v2: baseSrc.v2 * scale };
        } else if (baseSrc.kind === 'sin') {
          el.source = { ...baseSrc, vo: baseSrc.vo * scale, va: baseSrc.va * scale };
        } else if (baseSrc.kind === 'pwl') {
          el.source = { kind: 'pwl', points: baseSrc.points.map(([t, val]) => [t, val * scale]) };
        } else if (baseSrc.kind === 'exp') {
          el.source = { ...baseSrc, v1: baseSrc.v1 * scale, v2: baseSrc.v2 * scale };
        } else if (baseSrc.kind === 'sffm') {
          el.source = { ...baseSrc, vo: baseSrc.vo * scale, va: baseSrc.va * scale };
        }
      }
    }
    try {
      if (canFastOp) {
        const circuit = new NativeCircuit(workNl, nativeOptions);
        try {
          const dc = circuit.solveDc();
          const v = dc.voltages[nodeName];
          if (v === undefined || !Number.isFinite(v)) {
            throw new Error(`measure ${measure.node}:${measure.mode} not found in result`);
          }
          samples.push(measure.mode === 'rms' ? Math.abs(v) : v);
        } finally {
          circuit.dispose();
        }
      } else if (canFastTran && parsedAnalysis.kind === 'tran') {
        const circuit = new NativeCircuit(workNl, nativeOptions);
        try {
          const tr = circuit.solveTran(parsedAnalysis.tstop, parsedAnalysis.tstep, workNl.tranMethod ?? 'trap', { uic: parsedAnalysis.uic, tstart: parsedAnalysis.tstart, ...(parsedAnalysis.tmax != null ? { tmax: parsedAnalysis.tmax } : {}) });
          const trace = tr.voltages[nodeName];
          if (!trace || trace.length === 0) {
            throw new Error(`measure ${measure.node}:${measure.mode} not found in result`);
          }
          const v = scalarFromTrace(tr.times, trace, measure.mode);
          if (!Number.isFinite(v)) {
            throw new Error(`measure ${measure.node}:${measure.mode} produced non-finite value`);
          }
          samples.push(v);
        } finally {
          circuit.dispose();
        }
      } else {
        const run = runNativeAnalysisOn(workNl, analysis, nativeOptions);
        const value = metricOf(run.metrics, measure.node, measure.mode);
        if (value === null) throw new Error(`measure ${measure.node}:${measure.mode} not found in result`);
        samples.push(value);
      }
    } catch (err) {
      failed++;
      if (firstError === null) firstError = (err as Error).message;
    }
  }
  return { samples, failed, firstError };
}

/** The installed build needs only Node. Source-mode runs (tsx/vitest) also use real workers. */
function workerEntry(): URL {
  if (!fileURLToPath(import.meta.url).endsWith('.ts')) return new URL('./montecarlo-worker.js', import.meta.url);
  const entry = new URL('./montecarlo-worker.ts', import.meta.url).href;
  const bootstrap = `
    import { createRequire } from 'node:module';
    const entry = ${JSON.stringify(entry)};
    await createRequire(entry)('tsx/esm/api').tsImport(entry, entry);
  `;
  return new URL('data:text/javascript,' + encodeURIComponent(bootstrap));
}

/**
 * Split one deterministic deviation matrix, then collect each chunk in input
 * order. Small jobs and custom solver closures remain on the calling thread.
 */
export async function runMonteCarloParallel(
  req: McRequest,
  opts?: { workers?: number; minRunsForParallel?: number },
): Promise<McResult & { workersUsed: number }> {
  const cpuCount = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const minRuns = opts?.minRunsForParallel ?? 64;
  const requested = opts?.workers ?? cpuCount;
  if (!Number.isInteger(requested) || requested < 1) throw new Error('MC workers must be a positive integer');
  const maxWorkers = Math.min(requested, Math.floor(req.runs / 16));
  if (req.runs < minRuns || maxWorkers <= 1) return { ...runMonteCarlo(req), workersUsed: 1 };

  const config = nativeWorkerConfig(req.nativeOptions);
  if (!config) {
    const result = runMonteCarlo(req);
    result.warnings.push('MC using one worker: custom solver factories cannot be cloned across threads');
    return { ...result, workersUsed: 1 };
  }

  const batch = prepareBatch(req);
  const started = Date.now();
  const entry = workerEntry();
  // A parent launched via --input-type=module (stdin/-e) cannot pass that flag to a file worker.
  const args = process.execArgv.filter((arg, i, argv) =>
    !/^--input-type(?:=|$)/.test(arg) && argv[i - 1] !== '--input-type');
  const launch = args.length === process.execArgv.length ? {} : { execArgv: args };
  const workers: Worker[] = [];
  const chunkSize = Math.ceil(req.runs / maxWorkers);
  const promises: Promise<SliceResult>[] = [];
  for (let i = 0; i < req.runs; i += chunkSize) {
    const slice = { ...batch.slice, devs: batch.slice.devs.slice(i, i + chunkSize) };
    promises.push(new Promise<SliceResult>((resolve, reject) => {
      const worker = new Worker(entry, { ...launch, workerData: { slice, config } });
      workers.push(worker);
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', (code) => reject(new Error(`MC worker exited without a result (code ${code})`)));
    }));
  }

  // Promise.all preserves the chunk order even when workers finish out of order.
  const parts = await Promise.all(promises).catch(async (err) => {
    await Promise.allSettled(workers.map((worker) => worker.terminate()));
    throw err;
  });
  const combined: SliceResult = { samples: [], failed: 0, firstError: null };
  for (const part of parts) {
    for (const s of part.samples) combined.samples.push(s);
    combined.failed += part.failed;
    combined.firstError ??= part.firstError;
  }
  return { ...finishBatch(req, batch, combined, started), workersUsed: workers.length };
}

/** Also accepts an expanded netlist snapshot so workers never re-read .include files. */
export function runMonteCarloPreSampled(input: Omit<McSlice, 'netlist'> & {
  netlist: string | NativeNetlist;
  nativeOptions?: NativeEngineOptions;
}): SliceResult {
  const netlist = typeof input.netlist === 'string'
    ? parseNativeNetlist(input.netlist, input.nativeOptions)
    : input.netlist;
  validateNativeAnalysis(netlist, parseNativeAnalysis(input.analysis), input.nativeOptions);
  return executeMonteCarloSlice({ ...input, netlist }, input.nativeOptions);
}
