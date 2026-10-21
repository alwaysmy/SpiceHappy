/**
 * Monte Carlo / LHS for the native engine.
 *
 * Port of the validated Python prototype (`sim_mc.py`):
 *   - per-element relative tolerance, uniform ±tol or normal with tol = 3σ
 *   - plain MC or Latin Hypercube sampling, deterministic seed
 *   - one measurement per run (final/max/min/mean/rms or AC metrics)
 *   - mean/std/percentiles/yield against an optional spec
 */

import type { SolverMetrics, VarMetrics } from '../validate/metrics.js';
import { parseNativeNetlist, type NativeNetlist } from './netlist.js';
import { runNativeAnalysisOn } from './analyze.js';
import type { NativeEngineOptions } from './circuit.js';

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
      const order = Array.from({ length: runs }, (_, i) => i);
      for (let i = runs - 1; i > 0; i--) {
        const k = Math.floor(rng() * (i + 1));
        [order[i], order[k]] = [order[k]!, order[i]!];
      }
      for (let i = 0; i < runs; i++) {
        const u = (order[i]! + rng()) / runs * 2 - 1;
        out[i]![j] = u * variations[j]!.tolerance;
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

export function runMonteCarlo(req: McRequest): McResult {
  if (!Number.isInteger(req.runs) || req.runs < 1) throw new Error('monte carlo runs must be a positive integer');
  if (req.runs > 100_000) throw new Error('monte carlo runs exceed cap 100000');
  if (req.variations.length === 0) throw new Error('monte carlo needs at least one variation');
  for (const v of req.variations) {
    if (!(v.tolerance >= 0) || !Number.isFinite(v.tolerance)) {
      throw new Error(`variation ${v.element}: tolerance must be a non-negative finite number`);
    }
  }

  const parsed = parseNativeNetlist(req.netlist, { ...(req.nativeOptions ?? {}) });
  const byName = new Map(parsed.elements.map((e) => [e.name, e]));
  const warnings: string[] = [];
  for (const v of req.variations) {
    const el = byName.get(v.element.toUpperCase());
    if (!el) throw new Error(`variation element ${v.element} not found in netlist`);
    if (!PERTURBABLE.has(el.kind)) {
      throw new Error(`variation element ${v.element} (${el.kind}) has no multiplicative value; only R/C/L/V/I are supported`);
    }
    if (el.value === 0) warnings.push(`${v.element} has value 0 — tolerance has no effect`);
  }

  const seed = req.seed ?? 1;
  const sampling = req.sampling ?? 'mc';
  const devs = sampleDeviations(req.variations, req.runs, seed, sampling);
  const base = new Map(req.variations.map((v) => [v.element.toUpperCase(), byName.get(v.element.toUpperCase())!.value]));

  const started = Date.now();
  const samples: number[] = [];
  let failed = 0;
  let firstError: string | null = null;

  for (let i = 0; i < req.runs; i++) {
    const nl = cloneNetlist(parsed);
    for (let j = 0; j < req.variations.length; j++) {
      const name = req.variations[j]!.element.toUpperCase();
      const el = nl.elements.find((e) => e.name === name)!;
      el.value = base.get(name)! * (1 + devs[i]![j]!);
    }
    try {
      const run = runNativeAnalysisOn(nl, req.analysis, req.nativeOptions);
      const value = metricOf(run.metrics, req.measure.node, req.measure.mode);
      if (value === null) throw new Error(`measure ${req.measure.node}:${req.measure.mode} not found in result`);
      samples.push(value);
    } catch (err) {
      failed++;
      if (firstError === null) firstError = (err as Error).message;
    }
  }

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
