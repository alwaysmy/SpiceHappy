#!/usr/bin/env node
/**
 * Solver comparison benchmark harness (SpiceHappy v0.10, task-39).
 *
 * Runs every circuit in `circuits.json` on each available solver
 * (LTspice `-Run -b`, ngspice `ngspice_con -b`, native dist engine, TINA if it
 * were usable) and writes the raw, reproducible dataset `results.json`.
 *
 * Design rules (published in report.md):
 *  - no solver is silently skipped: every failure is recorded with its error;
 *  - the same netlist text is fed to all solvers (explicit `.tran` tstep,
 *    inline `.model` cards; no solver-specific directives);
 *  - external solvers include process start in the measured wall time, the
 *    native engine is measured in-process (and additionally engine-only);
 *  - analytic references are computed from formulas in this file (not from a
 *    solver run); non-linear circuits use LTspice as the cross-solver reference;
 *  - repeatability comes from 3 repeated runs; convergence from all samples and
 *    an amplitude sweep.
 *
 * Usage: node bench/solver-comparison/run.mjs [--quick] [--only=id1,id2]
 *        [--samples=5] [--skip-sweep] [--out=results.json]
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';

import { loadConfig, resolveTinaExe, resolveFridaPython } from '../../dist/config.js';
import { SOLVERS } from '../../dist/solvers/registry.js';
import { runNetlist } from '../../dist/core/sim/run.js';
import { cleanupWorkDir } from '../../dist/core/sim/workdir.js';
import { parseRaw } from '../../dist/core/raw/parse.js';
import { parseNativeNetlist } from '../../dist/core/native/netlist.js';
import { runNativeAnalysisOn } from '../../dist/core/native/analyze.js';
import { loadNativeBackend } from '../../dist/core/native/backend.js';
import { timingStats } from './timing.mjs';

const HERE = import.meta.dirname;
const ROOT = path.resolve(HERE, '..', '..');
const args = process.argv.slice(2);
const flags = new Map(
  args
    .filter((arg) => arg.startsWith('--'))
    .map((arg) => {
      const [key, value] = arg.slice(2).split('=');
      return [key, value ?? 'true'];
    }),
);
const QUICK = flags.has('quick');
const SKIP_SWEEP = flags.has('skip-sweep') || QUICK;
const SAMPLES = Number(flags.get('samples') ?? (QUICK ? 3 : 5));
if (!Number.isSafeInteger(SAMPLES) || SAMPLES < 1) throw new Error('--samples must be a positive integer');
const REPEAT_RUNS = 3;
const OUT_PATH = path.resolve(HERE, flags.get('out') ?? 'results.json');
const ONLY = flags.has('only') ? new Set(flags.get('only').split(',').map((s) => s.trim())) : null;
const TIMEOUT_MS = 180_000;

const warningsFor = (text) =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && /warning|error|singular|convergence|failed|timestep/i.test(line) && !/go to log-file|Comments and warnings/i.test(line))
    .slice(0, 8);

/** Analytical reference formulas (documented in report.md). */
const FORMULAS = {
  constant: ({ value }) => value,
  rc_lowpass_mag: ({ fc, f }) => 1 / Math.sqrt(1 + (f / fc) ** 2),
  rc_lowpass_phase_deg: ({ fc, f }) => (-Math.atan(f / fc) * 180) / Math.PI,
  rc_step_v: ({ vinf, tau, t }) => vinf * (1 - Math.exp(-t / tau)),
  rl_step_v: ({ vinf, tau, t }) => vinf * Math.exp(-t / tau),
  rlc_R_gain: ({ R, L, C, f }) => {
    const w = 2 * Math.PI * f;
    return R / Math.sqrt(R * R + (w * L - 1 / (w * C)) ** 2);
  },
  rlc_f0: ({ L, C }) => 1 / (2 * Math.PI * Math.sqrt(L * C)),
  divider_v: ({ vin, r1, r2 }) => (vin * r2) / (r1 + r2),
  inv_gain: ({ r1, r2 }) => r2 / r1,
  sk_lp_mag: ({ R, C, f, Q }) => {
    const w0 = 1 / (R * C);
    const w = 2 * Math.PI * f;
    return w0 ** 2 / Math.sqrt((w0 ** 2 - w ** 2) ** 2 + (w0 * w / Q) ** 2);
  },
};

function formulaValue(ref) {
  if (!ref?.formula) return null;
  const fn = FORMULAS[ref.formula];
  if (!fn) throw new Error(`unknown reference formula: ${ref.formula}`);
  return fn(ref.params ?? {});
}

const plotMatchers = {
  op: /operating point|\bop\b/i,
  tran: /transient/i,
  ac: /ac analysis|\bac\b/i,
  dc: /dc transfer|\bdc\b/i,
};

function pickPlot(raw, analysis) {
  const matcher = plotMatchers[analysis];
  if (matcher) {
    const found = raw.plots.filter((plot) => matcher.test(plot.plotname));
    return found.length === 1 ? found[0] : null;
  }
  return raw.plots[raw.plots.length - 1] ?? null;
}

function variableIndex(plot, name) {
  return plot.variables.findIndex((variable) => variable.name.toLowerCase() === name.toLowerCase());
}

function axisSeries(plot) {
  const first = plot.variables[0];
  if (!first || !/^(time|frequency|freq)$/i.test(first.name)) return null;
  const series = plot.series[0];
  if (!series) return null;
  // AC raw files store the frequency axis as a complex vector with im=0
  // (LTspice and ngspice both do); use its real part as the axis.
  if (series.kind === 'real') return series.data;
  return series.re;
}

function realData(plot, name) {
  const index = variableIndex(plot, name);
  if (index < 0) return null;
  const series = plot.series[index];
  if (!series || series.kind !== 'real') return null;
  return series.data;
}

function complexData(plot, name) {
  const index = variableIndex(plot, name);
  if (index < 0) return null;
  const series = plot.series[index];
  if (!series || series.kind !== 'complex') return null;
  return { re: series.re, im: series.im };
}

function interpolateReal(xs, ys, x) {
  if (!xs || !ys || ys.length === 0) return null;
  if (ys.length === 1) return ys[0];
  let lo = 0;
  let hi = ys.length - 1;
  if (x <= xs[lo]) return ys[lo];
  if (x >= xs[hi]) return ys[hi];
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid;
    else hi = mid;
  }
  const x0 = xs[lo];
  const x1 = xs[hi];
  if (x1 === x0) return ys[lo];
  const ratio = (x - x0) / (x1 - x0);
  return ys[lo] + (ys[hi] - ys[lo]) * ratio;
}

function interpolateComplex(cx, re, im, x) {
  if (!cx || !re || !im) return null;
  if (re.length === 1) return { re: re[0], im: im[0] };
  const logx = Math.log(x);
  const xs = Array.from(cx, (value) => Math.log(value));
  const lo = interpolateReal(xs, re, logx);
  const hi = interpolateReal(xs, im, logx);
  return lo === null || hi === null ? null : { re: lo, im: hi };
}

function windowFilter(xs, ys, window) {
  if (!window?.from && !window?.to) return { xs, ys };
  const keepX = [];
  const keepY = [];
  for (let i = 0; i < ys.length; i++) {
    const x = xs?.[i] ?? i;
    if (window?.from !== undefined && x < window.from) continue;
    if (window?.to !== undefined && x > window.to) continue;
    keepX.push(x);
    keepY.push(ys[i]);
  }
  return { xs: keepX, ys: keepY };
}

/** Extract one metric value (or null) from a RawFile per the circuits.json spec. */
function computeMetric(raw, analysis, spec) {
  const plot = pickPlot(raw, analysis);
  if (!plot) return null;
  const axis = axisSeries(plot);
  if (spec.kind === 'magnitude' || spec.kind === 'phase_deg') {
    const complex = complexData(plot, spec.var);
    const cx = axis;
    if (!complex || !cx) return null;
    const value = interpolateComplex(cx, complex.re, complex.im, spec.at.freq);
    if (!value) return null;
    const magnitude = Math.hypot(value.re, value.im);
    if (spec.kind === 'magnitude') return magnitude;
    return (Math.atan2(value.im, value.re) * 180) / Math.PI;
  }
  if (spec.kind === 'peak_magnitude' || spec.kind === 'peak_frequency') {
    const complex = complexData(plot, spec.var);
    if (!complex || !axis) return null;
    let best = -1;
    let bestIndex = -1;
    for (let i = 0; i < complex.re.length; i++) {
      const magnitude = Math.hypot(complex.re[i], complex.im[i]);
      if (magnitude > best) {
        best = magnitude;
        bestIndex = i;
      }
    }
    if (bestIndex < 0) return null;
    // The AC sweep is discrete; a parabolic fit in log-log space removes most of
    // the grid quantisation from the reported peak (otherwise the metric would
    // measure the frequency grid, not the solver).
    let peakMagnitude = best;
    let peakFrequency = axis[bestIndex];
    if (bestIndex > 0 && bestIndex < axis.length - 1) {
      const logY0 = Math.log(Math.max(Math.hypot(complex.re[bestIndex - 1], complex.im[bestIndex - 1]), 1e-300));
      const logY1 = Math.log(Math.max(best, 1e-300));
      const logY2 = Math.log(Math.max(Math.hypot(complex.re[bestIndex + 1], complex.im[bestIndex + 1]), 1e-300));
      const denominator = logY0 - 2 * logY1 + logY2;
      if (Math.abs(denominator) > 1e-30) {
        const offset = (0.5 * (logY0 - logY2)) / denominator;
        const logStep = Math.log(axis[bestIndex + 1]) - Math.log(axis[bestIndex]);
        peakFrequency = axis[bestIndex] * Math.exp(offset * logStep);
        peakMagnitude = Math.exp(logY1 - ((logY0 - logY2) ** 2) / (8 * denominator));
      }
    }
    return spec.kind === 'peak_magnitude' ? peakMagnitude : peakFrequency;
  }
  const real = realData(plot, spec.var);
  if (!real) return null;
  if (spec.kind === 'dc_value') return real.length > 0 ? real[0] : null;
  if (spec.kind === 'value_at') {
    if (!axis) return null;
    return interpolateReal(axis, real, spec.at.time);
  }
  const filtered = windowFilter(axis, real, spec.window);
  const values = filtered.ys;
  if (values.length === 0) return null;
  if (spec.kind === 'final') return values[values.length - 1];
  let minimum = Infinity;
  let maximum = -Infinity;
  let sum = 0;
  for (const value of values) {
    if (value < minimum) minimum = value;
    if (value > maximum) maximum = value;
    sum += value;
  }
  if (spec.kind === 'max') return maximum;
  if (spec.kind === 'min') return minimum;
  if (spec.kind === 'mean') return sum / values.length;
  if (spec.kind === 'ripple') return maximum - minimum;
  throw new Error(`unknown metric kind: ${spec.kind}`);
}

function extractMetrics(raw, circuit) {
  const values = {};
  for (const spec of circuit.metrics) {
    const value = computeMetric(raw, circuit.analysis[0], spec);
    if (!Number.isFinite(value)) throw new Error(`missing or non-finite ${circuit.analysis[0]} metric ${spec.id}`);
    values[spec.id] = value;
  }
  if (circuit.metrics.length === 0) throw new Error('no metrics specified');
  return values;
}

function retryWarnings(logText, stdout, stderr) {
  return warningsFor([logText, stdout, stderr].filter(Boolean).join('\n'));
}


async function detectEnvironment(cfg, backend) {
  const versions = { ltspice: null, ngspice: null, tina: null, spicehappy: null };
  const solvers = {
    ltspice: { available: false, version: null, exe: null, problems: [] },
    ngspice: { available: false, version: null, exe: null, problems: [] },
    native: { available: false, version: null, backend: null, problems: [] },
    tina: { available: false, version: null, exe: null, reason: null },
  };
  for (const id of ['ltspice', 'ngspice']) {
    try {
      const info = await SOLVERS[id].detect(cfg);
      solvers[id] = { available: info.available, version: info.version, exe: info.exePath, problems: info.problems };
      versions[id] = info.version;
    } catch (error) {
      solvers[id].problems.push(error.message);
    }
  }
  // TINA-TI: record honest availability and a real probe attempt (no fabrication).
  try {
    const tinaExe = resolveTinaExe(cfg);
    solvers.tina.exe = tinaExe ?? null;
    if (tinaExe) {
      try {
        const version = execFileSync('pwsh', ['-NoProfile', '-Command', `(Get-Item '${tinaExe.replace(/'/g, "''")}').VersionInfo.ProductVersion`], { encoding: 'utf8', timeout: 15_000 }).trim();
        solvers.tina.version = version || null;
        versions.tina = `TINA-TI ${version}`.trim();
      } catch {
        versions.tina = 'TINA-TI (version probe failed)';
      }
    }
    solvers.tina.runner = existsSync(path.join(ROOT, 'tools', 'tina-run', 'tina_run.py'));
    let frida = null;
    try {
      frida = resolveFridaPython(cfg);
    } catch (error) {
      solvers.tina.fridaError = error.message;
    }
    solvers.tina.fridaPython = frida;
    // Real probe: tina-run refuses before launching the GUI when Frida is absent.
    const probeTsc = path.join(ROOT, 'tests', 'fixtures', 'drv632.tsc');
    if (solvers.tina.runner) {
      const probe = spawnSync(process.execPath, [path.join(ROOT, 'dist', 'cli', 'index.js'), 'tina-run', probeTsc, '--export', path.join(os.tmpdir(), 'sh-solver-compare-tina-probe.cir')], { encoding: 'utf8', timeout: 30_000 });
      solvers.tina.probe = {
        command: 'node dist/cli/index.js tina-run tests/fixtures/drv632.tsc --export <tmp>.cir',
        exitCode: probe.status,
        error: (probe.stderr || probe.stdout || '').trim().split(/\r?\n/).slice(0, 3).join('\n') || null,
      };
    }
    const reasons = [];
    if (!frida) reasons.push('tina-run needs Frida (`Frida environment not found`; run `spicehappy setup` or set SPICEHAPPY_FRIDA_PY)');
    reasons.push('tina-run only batch-executes .TSC TINA schematics; this benchmark feeds plain SPICE .cir netlists, which are not accepted as tina-run input');
    solvers.tina.reason = reasons.join('; ');
    solvers.tina.available = false;
  } catch (error) {
    solvers.tina.reason = `TINA detection failed: ${error.message}`;
  }

  // Native engine: warm up once on a tiny netlist to prove it is usable.
  try {
    const parsed = parseNativeNetlist('V1 in 0 1\nR1 in 0 1k\n.op\n.end\n');
    runNativeAnalysisOn(parsed, '.op', backend.options);
    solvers.native = {
      available: true,
      version: JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8')).version,
      backend: backend.warning ? 'dense fallback' : 'WASM loaded (small circuits can use dense path)',
      problems: backend.warning ? [backend.warning] : [],
    };
    versions.spicehappy = solvers.native.version;
  } catch (error) {
    solvers.native.problems.push(error.message);
  }
  return {
    environment: {
      os: `${os.platform()} ${os.release()} (${os.arch()})`,
      node: process.version,
      cpu: `${os.cpus()[0]?.model ?? 'unknown'} x${os.cpus().length}`,
      memoryGb: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
      versions,
      measurement: 'same machine; external timing includes process start and raw parsing; native in-process includes netlist parsing and metric extraction, with a preloaded backend',
      nativePrimaryTimingIncludesNetlistParse: true,
    },
    solvers,
  };
}

const analysisCardOf = (netlist) => {
  for (const line of netlist.split(/\r?\n/)) {
    const match = /^\s*(\.(?:op|tran|ac|dc)\b[^\r\n]*)/i.exec(line);
    if (match) return match[1].trim();
  }
  throw new Error('no analysis card in netlist');
};

async function runExternal(circuit, netlistPath, solverId, solverInfo) {
  const workDir = path.join(os.tmpdir(), `sh-solver-compare-${solverId}-${circuit.id}-${createHash('sha256').update(`${Date.now()}-${Math.random()}`).digest('hex').slice(0, 8)}`);
  let rawText = null;
  let logText = '';
  try {
    const result = await runNetlist(solverId, solverInfo.exe, netlistPath, { timeoutMs: TIMEOUT_MS, workDir });
    rawText = result.rawPath ? await readFile(result.rawPath) : null;
    logText = result.logPath ? await readFile(result.logPath, 'utf8') : '';
    const warnings = retryWarnings(logText, result.stdout, result.stderr);
    let metrics = null;
    let parseError = null;
    if (rawText) {
      try {
        const raw = parseRaw(rawText, solverId);
        metrics = extractMetrics(raw, circuit);
      } catch (error) {
        parseError = `raw parse failed: ${error.message}`;
      }
    }
    return {
      ok: result.ok && metrics !== null,
      metrics,
      warnings,
      parseError,
      error: result.ok ? (metrics === null ? parseError ?? 'no raw/metrics' : null) : [result.stderr, result.stdout].filter(Boolean).join('\n').slice(-600) || 'solver exited non-zero',
    };
  } catch (error) {
    return { ok: false, metrics: null, warnings: [], parseError: null, error: error.message };
  } finally {
    await cleanupWorkDir({ workDir }).catch(() => {});
  }
}

function runNative(circuit, netlist, backend) {
  try {
    const parsed = parseNativeNetlist(netlist);
    const card = analysisCardOf(netlist);
    const result = runNativeAnalysisOn(parsed, card, backend.options);
    return {
      ok: true,
      metrics: extractMetrics(result.raw, circuit),
      warnings: result.warnings,
      parseError: null,
      error: null,
    };
  } catch (error) {
    return { ok: false, metrics: null, warnings: [], parseError: null, error: error.message };
  }
}

async function timedRun(runner) {
  const started = performance.now();
  const outcome = await runner();
  return { ...outcome, ms: performance.now() - started };
}

async function executeSample({ circuit, netlistPath, netlistText, solverId, solverInfo, backend }) {
  if (solverId === 'native') return timedRun(() => runNative(circuit, netlistText, backend));
  return timedRun(() => runExternal(circuit, netlistPath, solverId, solverInfo));
}

function evalRelError(value, reference, scale) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  if (reference === null || reference === undefined || !Number.isFinite(reference)) return null;
  const denominator = Math.max(Math.abs(reference), scale ?? 0);
  if (denominator === 0) return Math.abs(value) === 0 ? 0 : null;
  return Math.abs(value - reference) / denominator;
}

function maxRepeatability(runs, circuit) {
  const successful = runs.filter((run) => run.ok && run.metrics).slice(0, REPEAT_RUNS);
  if (successful.length < 2) return null;
  let worst = 0;
  for (const spec of circuit.metrics) {
    for (let i = 0; i < successful.length; i++) {
      for (let j = i + 1; j < successful.length; j++) {
        const a = successful[i].metrics[spec.id];
        const b = successful[j].metrics[spec.id];
        if (a === null || b === null) continue;
        const denominator = Math.max(Math.abs(a), Math.abs(b), 1e-12);
        worst = Math.max(worst, Math.abs(a - b) / denominator);
      }
    }
  }
  return worst;
}

/** Scale the amplitude token of the first PULSE(...) or SIN(...) source (keeps the rest of the line intact). */
function scaleSourceAmplitude(netlist, kind, factor) {
  const pattern =
    kind === 'pulse_amplitude'
      ? /^([ \t]*V\S+[ \t]+\S+[ \t]+\S+[ \t]*PULSE\([ \t]*[-\d.eE+]+[ \t]+)([-\d.eE+]+)(.*)$/
      : /^([ \t]*V\S+[ \t]+\S+[ \t]+\S+[ \t]*SIN\([ \t]*[-\d.eE+]+[ \t]+)([-\d.eE+]+)(.*)$/;
  let scaled = null;
  const lines = netlist.split(/\r?\n/);
  for (const line of lines) {
    const match = pattern.exec(line);
    if (!match) continue;
    const amplitude = Number(match[2]);
    if (!Number.isFinite(amplitude)) continue;
    const replacement = `${match[1]}${amplitude * factor}${match[3]}`;
    scaled = netlist.replace(line, replacement);
    break;
  }
  if (scaled === null) throw new Error(`cannot scale source amplitude (${kind})`);
  return scaled;
}

async function runSweep(circuit, netlist, solverId, solverInfo, writeRoot, backend) {
  const points = circuit.sweep?.values ?? [];
  const failures = [];
  let okCount = 0;
  for (const factor of points) {
    let variant;
    try {
      variant = scaleSourceAmplitude(netlist, circuit.sweep.kind, Number(factor));
    } catch (error) {
      failures.push({ factor, error: error.message });
      continue;
    }
    const variantPath = path.join(writeRoot, `${circuit.id}-sweep-${String(factor).replace(/[^\w.-]/g, '_')}.cir`);
    await writeFile(variantPath, variant, 'utf8');
    const sample = await executeSample({ circuit, netlistPath: variantPath, netlistText: variant, solverId, solverInfo, backend });
    if (sample.ok) okCount += 1;
    else if (failures.length < 3) failures.push({ factor, error: (sample.error ?? 'unknown failure').slice(0, 240) });
  }
  return { circuit: circuit.id, solver: solverId, points: points.length, okCount, successRate: points.length ? okCount / points.length : null, failed: failures };
}

/** Minimal-circuit process-start floor (same netlist, 5 samples) for honest speed attribution. */
async function measureProcessFloor(activeSolvers, solvers, workRoot, backend) {
  const netlist = '* process floor\nV1 in 0 1\nR1 in 0 1k\n.op\n.end\n';
  const floorPath = path.join(workRoot, '_floor_op.cir');
  await writeFile(floorPath, netlist, 'utf8');
  const rows = [];
  for (const solverId of activeSolvers) {
    const samples = [];
    for (let index = 0; index < SAMPLES; index++) {
      if (solverId === 'native') {
        const started = performance.now();
        try {
          runNativeAnalysisOn(parseNativeNetlist(netlist), '.op', backend.options);
          samples.push(performance.now() - started);
        } catch {
          samples.push(null);
        }
      } else {
        const started = performance.now();
        try {
          const result = await runNetlist(solverId, solvers[solverId].exe, floorPath, { timeoutMs: TIMEOUT_MS });
          const invocationMs = performance.now() - started;
          try {
            if (!result.ok || !result.rawPath) throw new Error('floor invocation produced no valid result');
            const raw = parseRaw(await readFile(result.rawPath), solverId);
            const op = pickPlot(raw, 'op');
            const vin = op ? realData(op, 'v(in)')?.[0] : undefined;
            samples.push(Number.isFinite(vin) && Math.abs(vin - 1) <= 1e-6 ? invocationMs : null);
          } finally {
            await cleanupWorkDir(result).catch(() => {});
          }
        } catch {
          samples.push(null);
        }
      }
    }
    const sampleMs = samples.map((value) => value === null ? null : Number(value.toFixed(3)));
    const times = timingStats(sampleMs);
    rows.push({
      solver: solverId,
      netlist: '* process floor / V1 in 0 1 / R1 in 0 1k / .op',
      includesProcessStart: solverId !== 'native',
      medianMs: times.medianMs,
      minMs: times.minMs,
      samples: sampleMs,
    });
  }
  return rows;
}

async function main(backend) {
  const startedAt = new Date();
  const config = await loadConfig();
  const { environment, solvers } = await detectEnvironment(config, backend);
  const circuitsDoc = JSON.parse(await readFile(path.join(HERE, 'circuits.json'), 'utf8'));
  const circuits = circuitsDoc.circuits.filter((circuit) => !ONLY || ONLY.has(circuit.id));
  const activeSolvers = ['ltspice', 'ngspice', 'native'].filter((id) => solvers[id].available);

  console.log(`solvers: ${activeSolvers.join(', ')} (TINA available: ${solvers.tina.available})`);
  console.log(`circuits: ${circuits.length}, samples/solver: ${SAMPLES}`);

  const results = {
    schemaVersion: 1,
    generatedAt: startedAt.toISOString(),
    environment,
    solvers,
    circuits: circuits.map((circuit) => ({
      id: circuit.id,
      title: circuit.title,
      category: circuit.category,
      description: circuit.description,
      analysis: circuit.analysis,
      netlist: circuit.netlist,
      reference: circuit.reference,
      metrics: circuit.metrics.map((metric) => ({ id: metric.id, kind: metric.kind, unit: metric.unit ?? null, var: metric.var, ...(metric.at ? { at: metric.at } : {}), ...(metric.window ? { window: metric.window } : {}) })),
      sweep: circuit.sweep ? { kind: circuit.sweep.kind, points: circuit.sweep.values.length } : null,
    })),
    accuracy: [],
    speed: [],
    convergence: [],
    repeatability: [],
    sweeps: [],
    processFloor: [],
    rawRuns: [],
    limitations: [],
  };

  const perCircuit = new Map();
  const workRoot = await mkdtemp(path.join(os.tmpdir(), 'sh-solver-compare-'));
  for (const circuit of circuits) {
    const netlistText = await readFile(path.join(HERE, circuit.netlist), 'utf8');
    const netlistPath = path.join(workRoot, `${circuit.id}.cir`);
    await writeFile(netlistPath, netlistText, 'utf8');
    const preparsedNative = activeSolvers.includes('native') ? safeParseNative(netlistText) : null;
    const record = { circuit, netlistText, netlistPath, solvers: {} };
    perCircuit.set(circuit.id, record);
    console.log(`\n== ${circuit.id} (${circuit.category}) ==`);
    for (const solverId of activeSolvers) {
      const runs = [];
      for (let index = 0; index < SAMPLES; index++) {
        const sample = await executeSample({ circuit, netlistPath, netlistText, solverId, solverInfo: solvers[solverId], backend });
        runs.push(sample);
        results.rawRuns.push({
          circuit: circuit.id,
          solver: solverId,
          index,
          ok: sample.ok,
          ms: Number(sample.ms.toFixed(3)),
          warnings: sample.warnings,
          error: sample.error,
          metrics: sample.metrics,
        });
      }
      // Native engine-only timing (parse excluded) for the layered speed picture.
      let engineRuns = null;
      if (solverId === 'native' && preparsedNative) {
        const card = analysisCardOf(netlistText);
        engineRuns = [];
        for (let index = 0; index < SAMPLES; index++) {
          const started = performance.now();
          try {
            runNativeAnalysisOn(preparsedNative, card, backend.options);
            engineRuns.push(performance.now() - started);
          } catch {
            engineRuns.push(null);
          }
        }
      }
      const okRuns = runs.filter((run) => run.ok);
      const firstOk = okRuns[0] ?? null;
      record.solvers[solverId] = { runs, firstOk, engineRuns };
      const speeds = okRuns.map((run) => Number(run.ms.toFixed(3)));
      const times = timingStats(speeds);
      results.speed.push({
        circuit: circuit.id,
        analysis: circuit.analysis[0],
        solver: solverId,
        layer: 'end-to-end',
        medianMs: times.medianMs,
        minMs: times.minMs,
        samples: speeds,
        successfulSamplesOnly: true,
        includesProcessStart: solverId !== 'native',
        okRuns: okRuns.length,
        attempts: runs.length,
      });
      if (engineRuns) {
        const samples = engineRuns.map((ms) => ms === null ? null : Number(ms.toFixed(3)));
        const times = timingStats(samples);
        results.speed.push({
          circuit: circuit.id,
          analysis: circuit.analysis[0],
          solver: solverId,
          layer: 'engine',
          medianMs: times.medianMs,
          minMs: times.minMs,
          samples,
          includesProcessStart: false,
          okRuns: times.sampleCount,
          attempts: engineRuns.length,
        });
      }
      results.convergence.push({
        circuit: circuit.id,
        analysis: circuit.analysis[0],
        solver: solverId,
        ok: okRuns.length === runs.length && runs.length > 0,
        okRuns: okRuns.length,
        runs: runs.length,
        warnings: runs.reduce((sum, run) => sum + run.warnings.length, 0),
        error: runs.find((run) => !run.ok)?.error ?? null,
        iterations: null,
      });
      const repeatability = maxRepeatability(runs, circuit);
      results.repeatability.push({
        circuit: circuit.id,
        analysis: circuit.analysis[0],
        solver: solverId,
        runs: Math.min(REPEAT_RUNS, runs.filter((run) => run.ok).length),
        maxRelDiff: repeatability,
        note: repeatability === null ? 'fewer than 2 successful runs' : null,
      });
      const status = okRuns.length === runs.length ? 'ok' : `FAIL ${okRuns.length}/${runs.length}`;
      const median = results.speed.filter((entry) => entry.circuit === circuit.id && entry.solver === solverId && entry.layer === 'end-to-end')[0]?.medianMs;
      console.log(`  ${solverId.padEnd(8)} ${status.padEnd(16)} median ${String(median).padStart(9)} ms  warnings=${runs.reduce((sum, run) => sum + run.warnings.length, 0)}`);
      if (firstOk === null) console.log(`    last error: ${String(runs[0]?.error).slice(0, 300)}`);
    }
  }

  // ---- accuracy entries ----
  for (const circuit of circuits) {
    const record = perCircuit.get(circuit.id);
    const crossSolver = circuit.reference?.kind === 'cross' ? circuit.reference.solver ?? 'ltspice' : null;
    for (const spec of circuit.metrics) {
      const values = {};
      for (const solverId of ['ltspice', 'ngspice', 'native']) {
        values[solverId] = record.solvers[solverId]?.firstOk?.metrics?.[spec.id] ?? null;
      }
      values.tina = null;
      let referenceValue;
      let method;
      if (crossSolver) {
        referenceValue = values[crossSolver] ?? null;
        method = 'cross';
      } else {
        referenceValue = formulaValue(spec.reference);
        method = 'analytic';
      }
      const relError = {};
      const absDiff = {};
      for (const solverId of ['ltspice', 'ngspice', 'native', 'tina']) {
        relError[solverId] = solverId === 'tina' ? null : evalRelError(values[solverId], referenceValue, spec.scale);
        absDiff[solverId] = solverId === 'tina' || values[solverId] === null || referenceValue === null ? null : Math.abs(values[solverId] - referenceValue);
      }
      results.accuracy.push({
        circuit: circuit.id,
        analysis: circuit.analysis[0],
        category: circuit.category,
        metric: spec.id,
        unit: spec.unit ?? null,
        referenceValue,
        referenceKind: method,
        referenceSolver: method === 'cross' ? crossSolver : null,
        values,
        relError,
        absDiff,
        relativeErrorScale: spec.scale ?? null,
        method,
        note: spec.reference?.note ?? circuit.reference?.note ?? null,
      });
    }
  }

  // ---- amplitude sweeps (convergence stability) ----
  if (!SKIP_SWEEP) {
    for (const circuit of circuits) {
      if (!circuit.sweep) continue;
      const netlistText = perCircuit.get(circuit.id).netlistText;
      for (const solverId of activeSolvers) {
        const sweep = await runSweep(circuit, netlistText, solverId, solvers[solverId], workRoot, backend);
        results.sweeps.push(sweep);
        console.log(`  sweep ${circuit.id}/${solverId}: ${sweep.okCount}/${sweep.points} ok`);
      }
    }
  }

  // ---- process-start floor ----
  results.processFloor = await measureProcessFloor(activeSolvers, solvers, workRoot, backend);

  // ---- limitations (always present, generated honestly) ----
  results.limitations = buildLimitations(results);
  results.environment.command = 'node bench/solver-comparison/run.mjs';
  await writeFile(OUT_PATH, `${JSON.stringify(results, null, 2)}\n`, 'utf8');
  await rm(workRoot, { recursive: true, force: true }).catch(() => {});
  console.log(`\nwrote ${OUT_PATH}`);
  console.log(`accuracy entries: ${results.accuracy.length}, speed: ${results.speed.length}, convergence: ${results.convergence.length}, sweeps: ${results.sweeps.length}`);
}

function safeParseNative(netlistText) {
  try {
    return parseNativeNetlist(netlistText);
  } catch {
    return null;
  }
}

function buildLimitations(results) {
  const limitations = [
    'Data is from one machine and one run session; do not extrapolate absolute timings to other hardware.',
    'External timings include process start and raw parsing. processFloor measures the smallest circuit invocation, not an exact separable cost.',
    'Analytic references are closed-form values for the listed topologies; non-linear circuits instead use LTspice as the cross-solver reference (method="cross").',
    'Cross-solver comparisons mix different device models/implementations (e.g. native BJT lacks Early effect; native diode lacks breakdown), so differences include model differences, not only solver accuracy.',
    'Native timing is in-process with a preloaded backend, including netlist parsing in the main samples and excluding it in the engine layer.',
    'TINA-TI is not usable for this comparison on this machine (see solvers.tina.reason); its values are null everywhere and were not fabricated.',
    'Warning counts are heuristic (log/stdout keyword scan), not a solver-internal convergence diagnostic.',
    'Repeatability uses 3 repeated runs of the same netlist; it does not cover thread scheduling/OS-load variance outside this session.',
  ];
  const failedExternal = results.convergence.filter((entry) => !entry.ok);
  if (failedExternal.length > 0) {
    limitations.push(`Some solver/circuit combinations failed; all failures are kept in convergence/rawRuns (${failedExternal.length} rows).`);
  }
  return limitations;
}

const backend = await loadNativeBackend();
try {
  await main(backend);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  backend.dispose();
}
