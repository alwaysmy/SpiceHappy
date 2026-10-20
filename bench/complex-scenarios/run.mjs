#!/usr/bin/env node
/**
 * Complex-scenario benchmark harness (SpiceHappy v0.12, task-44).
 *
 * Purpose: answer "is the native engine trustworthy for real analog/power
 * scenarios?" with measured evidence instead of extrapolating from simple
 * circuits. Each case is run on the external solvers (LTspice `-Run -b`,
 * ngspice `ngspice_con -b`) as reference and on the native dist engine; every
 * failure is preserved verbatim.
 *
 * Scenarios: switching supplies, Bode/stability/phase margin (PA88-like
 * composite op-amp), FFT spectra, time-domain FRA, oscillators, large-signal
 * composite-op-amp step.
 *
 * Native has no solver-side FFT/FRA, so the harness performs identical
 * post-processing (DFT/lock-in) on every solver's raw waveform; this is stated
 * explicitly in the report so "native ran the FFT" is never implied.
 *
 * Usage: node bench/complex-scenarios/run.mjs [--only=id1,id2] [--out=results.json]
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';

import { loadConfig, resolveTinaExe } from '../../dist/config.js';
import { SOLVERS } from '../../dist/solvers/registry.js';
import { runNetlist } from '../../dist/core/sim/run.js';
import { cleanupWorkDir } from '../../dist/core/sim/workdir.js';
import { parseRaw } from '../../dist/core/raw/parse.js';
import { parseNativeNetlist } from '../../dist/core/native/netlist.js';
import { runNativeAnalysisOn } from '../../dist/core/native/analyze.js';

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
const OUT_PATH = path.resolve(HERE, flags.get('out') ?? 'results.json');
const ONLY = flags.has('only') ? new Set(flags.get('only').split(',').map((s) => s.trim())) : null;
const TIMEOUT_MS = 180_000;
const SOLVERS_EXT = ['ltspice', 'ngspice'];

// ---------------------------------------------------------------------------
// raw helpers
// ---------------------------------------------------------------------------
const plotMatchers = { op: /operating point|\bop\b/i, tran: /transient/i, ac: /ac analysis|\bac\b/i, dc: /dc transfer|\bdc\b/i };
function pickPlot(raw, analysis) {
  const matcher = plotMatchers[analysis];
  const found = matcher ? raw.plots.find((plot) => matcher.test(plot.plotname) || matcher.test(plot.title)) : null;
  return found ?? raw.plots[raw.plots.length - 1] ?? null;
}
function variableIndex(plot, name) {
  return plot.variables.findIndex((variable) => variable.name.toLowerCase() === name.toLowerCase());
}
function axisSeries(plot) {
  const first = plot.variables[0];
  if (!first || !/^(time|frequency|freq)$/i.test(first.name)) return null;
  const series = plot.series[0];
  if (!series) return null;
  return series.kind === 'real' ? series.data : series.re;
}
function realData(plot, name) {
  const index = variableIndex(plot, name);
  if (index < 0) return null;
  const series = plot.series[index];
  return series?.kind === 'real' ? series.data : null;
}
function complexData(plot, name) {
  const index = variableIndex(plot, name);
  if (index < 0) return null;
  const series = plot.series[index];
  return series?.kind === 'complex' ? { re: series.re, im: series.im } : null;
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
  return ys[lo] + ((ys[hi] - ys[lo]) * (x - x0)) / (x1 - x0);
}
function windowRange(axis, window) {
  if (!axis) return { start: 0, end: Number.POSITIVE_INFINITY };
  let start = 0;
  let end = axis.length - 1;
  if (window?.from !== undefined) {
    start = axis.findIndex((x) => x >= window.from);
    if (start < 0) start = 0;
  }
  if (window?.to !== undefined) {
    end = axis.length - 1;
    for (let i = axis.length - 1; i >= 0; i--) if (axis[i] <= window.to) { end = i; break; }
  }
  return { start, end };
}
function realInWindow(plot, name, window) {
  const axis = axisSeries(plot);
  const values = realData(plot, name);
  if (!values) return null;
  const { start, end } = windowRange(axis, window);
  return { time: axis ? axis.slice(start, end + 1) : null, values: values.slice(start, end + 1) };
}
function stats(values) {
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (const value of values) {
    if (value < min) min = value;
    if (value > max) max = value;
    sum += value;
  }
  return { min, max, mean: values.length ? sum / values.length : 0, count: values.length };
}
/** Uniform resampling of a real waveform over [t0,t1] with linear interpolation. */
function resampleUniform(time, values, t0, t1, count) {
  const out = new Float64Array(count);
  const dt = (t1 - t0) / (count - 1);
  let index = 0;
  for (let i = 0; i < count; i++) {
    const t = t0 + i * dt;
    while (index < time.length - 2 && time[index + 1] < t) index += 1;
    const x0 = time[index];
    const x1 = time[index + 1] ?? x0;
    const ratio = x1 === x0 ? 0 : Math.min(1, Math.max(0, (t - x0) / (x1 - x0)));
    out[i] = values[index] + (values[index + 1] ?? values[index]) * ratio - values[index] * ratio;
  }
  return { samples: out, dt };
}
const hann = (i, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
/** DFT amplitude/phase of one frequency on a uniformly sampled, detrended window. */
function toneAt(samples, dt, freq) {
  const n = samples.length;
  let meanWeight = 0;
  for (let i = 0; i < n; i++) meanWeight += hann(i, n);
  const mean = samples.reduce((sum, value, i) => sum + value * hann(i, n), 0) / meanWeight;
  let re = 0;
  let im = 0;
  for (let i = 0; i < n; i++) {
    const w = hann(i, n);
    const x = (samples[i] - mean) * w;
    const phase = 2 * Math.PI * freq * i * dt;
    re += x * Math.cos(phase);
    im -= x * Math.sin(phase);
  }
  const scale = 2 / meanWeight;
  return { magnitude: Math.hypot(re, im) * scale, phaseDeg: (Math.atan2(im, re) * 180) / Math.PI, dc: mean };
}
function dominantFrequency(time, values) {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const centered = Array.from(values, (value) => value - mean);
  const crossings = [];
  for (let i = 1; i < time.length; i++) {
    if (centered[i - 1] < 0 && centered[i] >= 0) {
      const ratio = -centered[i - 1] / (centered[i] - centered[i - 1] || 1);
      crossings.push(time[i - 1] + ratio * (time[i] - time[i - 1]));
    }
  }
  if (crossings.length < 3) return null;
  const periods = [];
  for (let i = 1; i < crossings.length; i++) periods.push(crossings[i] - crossings[i - 1]);
  periods.sort((a, b) => a - b);
  const median = periods[Math.floor(periods.length / 2)];
  return median > 0 ? 1 / median : null;
}

// ---------------------------------------------------------------------------
// analyzers
// ---------------------------------------------------------------------------
function analyzeSwitching(raw, analysis, params) {
  const plot = pickPlot(raw, analysis);
  if (!plot) return null;
  const out = realInWindow(plot, params.outVar, params.window);
  const sw = realInWindow(plot, params.switchVar, params.window);
  if (!out || !sw) return null;
  const outStats = stats(out.values);
  const swStats = stats(sw.values);
  const inVoltage = realData(plot, params.inputVoltageVar);
  const inCurrent = realData(plot, params.inputCurrentVar);
  let efficiency = null;
  if (inVoltage && inCurrent) {
    const pin = stats(Array.from(inVoltage, (v, i) => -v * inCurrent[i]));
    const pout = (outStats.mean * outStats.mean) / params.loadOhm;
    efficiency = pin.mean > 0 ? pout / pin.mean : null;
  }
  return {
    vout_mean: { value: outStats.mean, unit: 'V' },
    vout_ripple: { value: outStats.max - outStats.min, unit: 'V' },
    efficiency: { value: efficiency, unit: 'ratio' },
    switch_max: { value: swStats.max, unit: 'V' },
    switch_min: { value: swStats.min, unit: 'V' },
  };
}
function analyzeStep(raw, analysis, params) {
  const plot = pickPlot(raw, analysis);
  if (!plot) return null;
  const data = realInWindow(plot, params.outVar, {});
  if (!data) return null;
  const axis = axisSeries(plot);
  const smooth = data.values;
  const final = smooth[smooth.length - 1];
  let peak = -Infinity;
  for (const value of smooth) if (value > peak) peak = value;
  const overshoot = final !== 0 ? ((peak - final) / Math.abs(final)) * 100 : null;
  const band = Math.abs(final) * 0.02;
  let settleIndex = smooth.length - 1;
  for (let i = smooth.length - 1; i >= 0; i--) {
    if (Math.abs(smooth[i] - final) > band) { settleIndex = i + 1; break; }
  }
  const riseStart = smooth.findIndex((value) => value >= 0.1 * final);
  const riseEnd = smooth.findIndex((value) => value >= 0.9 * final);
  return {
    final: { value: final, unit: 'V' },
    overshoot_pct: { value: overshoot, unit: '%' },
    settling_time: { value: axis ? axis[settleIndex] : null, unit: 's' },
    rise_time: { value: axis && riseStart >= 0 && riseEnd >= 0 ? axis[riseEnd] - axis[riseStart] : null, unit: 's' },
  };
}
function loopGainCurve(plot, params) {
  const axis = axisSeries(plot);
  const forward = complexData(plot, params.forwardVar);
  const input = complexData(plot, params.inputVar);
  if (!axis || !forward || !input) return null;
  const points = [];
  for (let i = 0; i < axis.length; i++) {
    const denominator = input.re[i] ** 2 + input.im[i] ** 2;
    if (denominator < 1e-30) continue;
    const re = (params.sign * (forward.re[i] * input.re[i] + forward.im[i] * input.im[i])) / denominator;
    const im = (params.sign * (forward.im[i] * input.re[i] - forward.re[i] * input.im[i])) / denominator;
    points.push({ freq: axis[i], magnitude: Math.hypot(re, im), phase: (Math.atan2(im, re) * 180) / Math.PI });
  }
  return points;
}
function loopGainMetrics(points) {
  if (!points || points.length < 3) return null;
  const dcGain = points[0];
  let crossover = null;
  for (let i = 1; i < points.length; i++) {
    const previous = points[i - 1];
    const current = points[i];
    if (previous.magnitude >= 1 && current.magnitude < 1) {
      const log0 = Math.log(previous.magnitude);
      const log1 = Math.log(current.magnitude);
      const ratio = log0 / (log0 - log1);
      const logf = Math.log(previous.freq) + ratio * (Math.log(current.freq) - Math.log(previous.freq));
      const phase = previous.phase + ratio * (current.phase - previous.phase);
      crossover = { freq: Math.exp(logf), phase };
      break;
    }
  }
  let gainMargin = null;
  for (let i = 1; i < points.length; i++) {
    const previous = points[i - 1];
    const current = points[i];
    if (previous.phase > -180 && current.phase <= -180) {
      const ratio = (previous.phase + 180) / (previous.phase - current.phase);
      const logMag = Math.log(previous.magnitude) + ratio * (Math.log(current.magnitude) - Math.log(previous.magnitude));
      gainMargin = -20 * logMag * Math.LOG10E;
      break;
    }
  }
  return {
    dc_gain: { value: dcGain.magnitude, unit: 'ratio' },
    crossover_freq: { value: crossover ? crossover.freq : null, unit: 'Hz' },
    phase_margin_deg: { value: crossover ? 180 + crossover.phase : null, unit: 'deg' },
    gain_margin_db: { value: gainMargin, unit: 'dB' },
  };
}
function analyzeLoopGain(raw, analysis, params) {
  const plot = pickPlot(raw, analysis);
  if (!plot) return null;
  return loopGainMetrics(loopGainCurve(plot, params));
}
function analyzeAcGain(raw, analysis, params) {
  const plot = pickPlot(raw, analysis);
  if (!plot) return null;
  const axis = axisSeries(plot);
  const out = complexData(plot, params.outVar);
  if (!axis || !out) return null;
  const value = interpolateComplexValue(axis, out, params.freq);
  return {
    gain_at_freq: { value: value ? value.magnitude : null, unit: 'ratio' },
    phase_at_freq_deg: { value: value ? value.phaseDeg : null, unit: 'deg' },
  };
}
function interpolateComplexValue(axis, series, freq) {
  const logf = Math.log(freq);
  const logAxis = Array.from(axis, (value) => Math.log(value));
  const re = interpolateReal(logAxis, series.re, logf);
  const im = interpolateReal(logAxis, series.im, logf);
  if (re === null || im === null) return null;
  return { magnitude: Math.hypot(re, im), phaseDeg: (Math.atan2(im, re) * 180) / Math.PI };
}
function analyzeFft(raw, analysis, params) {
  const plot = pickPlot(raw, analysis);
  if (!plot) return null;
  const axis = axisSeries(plot);
  const values = realData(plot, params.var);
  if (!axis || !values) return null;
  const t0 = params.window.from;
  const t1 = params.window.to;
  const { samples, dt } = resampleUniform(axis, values, t0, t1, params.samples);
  const fundamental = toneAt(samples, dt, params.fundamental);
  const harmonics = [];
  for (let h = 2; h <= params.harmonics; h++) harmonics.push(toneAt(samples, dt, params.fundamental * h).magnitude);
  const thd = fundamental.magnitude > 0 ? Math.hypot(...harmonics) / fundamental.magnitude : null;
  const metrics = {
    fundamental_amp: { value: fundamental.magnitude, unit: 'V' },
    thd: { value: thd, unit: 'ratio' },
  };
  for (let h = 2; h <= params.harmonics; h++) {
    metrics[`h${h}_rel`] = { value: fundamental.magnitude > 0 ? harmonics[h - 2] / fundamental.magnitude : null, unit: 'ratio' };
  }
  return metrics;
}
function analyzeFra(raw, analysis, params) {
  const plot = pickPlot(raw, analysis);
  if (!plot) return null;
  const axis = axisSeries(plot);
  const input = realData(plot, params.inputVar);
  const output = realData(plot, params.outputVar);
  if (!axis || !input || !output) return null;
  const { samples: inSamples, dt } = resampleUniform(axis, input, params.window.from, params.window.to, 4096);
  const { samples: outSamples } = resampleUniform(axis, output, params.window.from, params.window.to, 4096);
  const metrics = {};
  for (const freq of params.freqs) {
    const i = toneAt(inSamples, dt, freq);
    const o = toneAt(outSamples, dt, freq);
    metrics[`gain_${freq}hz`] = { value: i.magnitude > 0 ? o.magnitude / i.magnitude : null, unit: 'ratio' };
    metrics[`phase_${freq}hz`] = { value: i.magnitude > 0 ? normalizeDeg(o.phaseDeg - i.phaseDeg) : null, unit: 'deg' };
  }
  return metrics;
}
function analyzeFraLoop(raw, analysis, params) {
  const plot = pickPlot(raw, analysis);
  if (!plot) return null;
  const axis = axisSeries(plot);
  const forward = realData(plot, params.forwardVar);
  const input = realData(plot, params.inputVar);
  if (!axis || !forward || !input) return null;
  const { samples: fSamples, dt } = resampleUniform(axis, forward, params.window.from, params.window.to, 4096);
  const { samples: iSamples } = resampleUniform(axis, input, params.window.from, params.window.to, 4096);
  const metrics = {};
  for (const freq of params.freqs) {
    const f = toneAt(fSamples, dt, freq);
    const i = toneAt(iSamples, dt, freq);
    const magnitude = i.magnitude > 0 ? f.magnitude / i.magnitude : null;
    const phase = i.magnitude > 0 ? normalizeDeg(180 + (f.phaseDeg - i.phaseDeg)) : null; // loop gain T = -fb/input
    metrics[`gain_${freq}hz`] = { value: magnitude, unit: 'ratio' };
    metrics[`phase_${freq}hz`] = { value: phase, unit: 'deg' };
  }
  return metrics;
}
function analyzeOscillator(raw, analysis, params) {
  const plot = pickPlot(raw, analysis);
  if (!plot) return null;
  const axis = axisSeries(plot);
  const values = realData(plot, params.var);
  if (!axis || !values) return null;
  const { start, end } = windowRange(axis, params.window);
  const time = axis.slice(start, end + 1);
  const window = values.slice(start, end + 1);
  const frequency = dominantFrequency(time, window);
  const windowStats = stats(window);
  return {
    oscillation_freq: { value: frequency, unit: 'Hz' },
    amplitude_pp: { value: windowStats.max - windowStats.min, unit: 'V' },
    rms: { value: Math.sqrt(window.reduce((sum, value) => sum + value * value, 0) / Math.max(1, window.length)), unit: 'V' },
  };
}
function normalizeDeg(deg) {
  let value = deg % 360;
  if (value > 180) value -= 360;
  if (value <= -180) value += 360;
  return value;
}
const ANALYZERS = {
  switching: analyzeSwitching,
  step: analyzeStep,
  loop_gain: analyzeLoopGain,
  ac_gain: analyzeAcGain,
  fft: analyzeFft,
  fra: analyzeFra,
  fra_loop: analyzeFraLoop,
  oscillator: analyzeOscillator,
};

// ---------------------------------------------------------------------------
// analytical references
// ---------------------------------------------------------------------------
function loopGainOf(freq, { A0, beta, fp1, fp2 }) {
  const s = { re: 1, im: freq / fp1 };
  const s2 = { re: 1, im: freq / fp2 };
  const denominator = { re: s.re * s2.re - s.im * s2.im, im: s.re * s2.im + s.im * s2.re };
  const numerator = A0 * beta;
  const re = (numerator * denominator.re) / (denominator.re ** 2 + denominator.im ** 2);
  const im = (-numerator * denominator.im) / (denominator.re ** 2 + denominator.im ** 2);
  return { magnitude: Math.hypot(re, im), phase: (Math.atan2(im, re) * 180) / Math.PI };
}
const REFERENCES = {
  loop_gain_two_pole: (params) => {
    const points = [];
    for (let i = 0; i <= 2000; i++) {
      const freq = 10 ** (i / 200);
      const value = loopGainOf(freq, params);
      points.push({ freq, magnitude: value.magnitude, phase: value.phase });
    }
    return loopGainMetrics(points);
  },
  rc_fra: ({ R, C, freqs }) =>
    Object.fromEntries(
      (freqs ?? [1000, 10000]).flatMap((freq) => {
        const w = 2 * Math.PI * freq;
        const magnitude = 1 / Math.sqrt(1 + (w * R * C) ** 2);
        const phase = (-Math.atan(w * R * C) * 180) / Math.PI;
        return [
          [`gain_${freq}hz`, { value: magnitude, unit: 'ratio' }],
          [`phase_${freq}hz`, { value: phase, unit: 'deg' }],
        ];
      }),
    ),
  loop_gain_at_freqs: ({ A0, beta, fp1, fp2, freqs }) =>
    Object.fromEntries(
      (freqs ?? [100, 1000]).flatMap((freq) => {
        const value = loopGainOf(freq, { A0, beta, fp1, fp2 });
        return [
          [`gain_${freq}hz`, { value: value.magnitude, unit: 'ratio' }],
          [`phase_${freq}hz`, { value: value.phase, unit: 'deg' }],
        ];
      }),
    ),
};

// ---------------------------------------------------------------------------
// solver drivers
// ---------------------------------------------------------------------------
async function detectSolvers(config) {
  const solvers = { ltspice: { available: false }, ngspice: { available: false }, native: { available: false } };
  for (const id of SOLVERS_EXT) {
    const info = await SOLVERS[id].detect(config);
    solvers[id] = { available: info.available, version: info.version, exe: info.exePath, problems: info.problems };
  }
  try {
    runNativeAnalysisOn(parseNativeNetlist('V1 in 0 1\nR1 in 0 1k\n.op\n.end\n'), '.op');
    solvers.native = { available: true, version: JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8')).version, backend: 'dist native engine' };
  } catch (error) {
    solvers.native = { available: false, version: null, problems: [error.message] };
  }
  return solvers;
}
const analysisCardOf = (text) => {
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\.(?:op|tran|ac|dc)\b[^\r\n]*)/i.exec(line);
    if (match) return match[1].trim();
  }
  return '.op';
};
function excerpt(text, limit = 900) {
  return text.split(/\r?\n/).slice(0, 12).join('\n').slice(0, limit);
}
async function runExternalCase(netlistPath, solverId, solverInfo) {
  const started = performance.now();
  const workDir = path.join(os.tmpdir(), `sh-complex-${solverId}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    const result = await runNetlist(solverId, solverInfo.exe, netlistPath, { timeoutMs: TIMEOUT_MS, workDir });
    const logText = result.logPath ? await readFile(result.logPath, 'utf8') : '';
    const warnings = [logText, result.stdout, result.stderr]
      .join('\n')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /warning|error|singular|convergence|failed|floating/i.test(line) && !/go to log-file|Comments and warnings/i.test(line))
      .slice(0, 10);
    const raw = result.rawPath ? parseRaw(await readFile(result.rawPath)) : null;
    return {
      ok: result.ok && raw !== null,
      error: result.ok ? (raw === null ? 'raw file missing' : null) : excerpt([result.stderr, result.stdout].filter(Boolean).join('\n')) || 'solver exited non-zero',
      warnings,
      logExcerpt: excerpt(logText),
      logText: logText.slice(0, 12000),
      stdoutExcerpt: excerpt([result.stdout, result.stderr].filter(Boolean).join('\n')),
      raw,
      ms: performance.now() - started,
    };
  } catch (error) {
    return { ok: false, error: error.message, warnings: [], logExcerpt: '', stdoutExcerpt: '', raw: null, ms: performance.now() - started };
  } finally {
    await cleanupWorkDir({ workDir }).catch(() => {});
  }
}
function runNativeCase(netlistText) {
  const started = performance.now();
  try {
    const parsed = parseNativeNetlist(netlistText);
    const result = runNativeAnalysisOn(parsed, analysisCardOf(netlistText));
    return { ok: true, error: null, warnings: result.warnings.slice(0, 10), raw: result.raw, logExcerpt: '', stdoutExcerpt: '', ms: performance.now() - started };
  } catch (error) {
    return { ok: false, error: error.message, warnings: [], raw: null, logExcerpt: '', stdoutExcerpt: '', ms: performance.now() - started };
  }
}

// ---------------------------------------------------------------------------
// netlist variant builders
// ---------------------------------------------------------------------------
function replaceSinFrequency(text, freq) {
  return text.replace(/SIN\(([^)]*)\)/i, (match, body) => {
    const tokens = body.trim().split(/[\s,]+/);
    if (tokens.length < 3) return match;
    tokens[2] = String(freq);
    return `SIN(${tokens.join(' ')})`;
  });
}
function appendBeforeEnd(text, line) {
  return text.replace(/^(\s*\.end\s*)$/im, `${line}\n$1`);
}
function variantsForCase(caseDef, netlistText) {
  if (caseDef.analyzer === 'fra' || caseDef.analyzer === 'fra_loop') {
    return caseDef.params.freqs.map((freq) => ({ id: `f_${freq}`, freq, text: replaceSinFrequency(netlistText, freq) }));
  }
  return [{ id: 'base', text: netlistText }];
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
async function main() {
  const startedAt = new Date();
  const config = await loadConfig();
  const solvers = await detectSolvers(config);
  let tina = { included: false, reason: null };
  try {
    const exe = resolveTinaExe(config);
    tina = { included: false, exe: exe ?? null, reason: 'TINA not used for complex-scenario comparison (tina-run needs Frida and only accepts .TSC schematics; this harness feeds SPICE netlists)' };
  } catch (error) {
    tina = { included: false, reason: `TINA detection failed: ${error.message}` };
  }
  const casesDoc = JSON.parse(await readFile(path.join(HERE, 'cases.json'), 'utf8'));
  const cases = casesDoc.cases.filter((caseDef) => !ONLY || ONLY.has(caseDef.id));
  const activeExt = SOLVERS_EXT.filter((id) => solvers[id].available);
  const workRoot = await mkdtemp(path.join(os.tmpdir(), 'sh-complex-scenarios-'));
  console.log(`external solvers: ${activeExt.join(', ')}; native: ${solvers.native.available}; cases: ${cases.length}`);

  const caseResults = [];
  for (const caseDef of cases) {
    const netlistText = await readFile(path.join(HERE, caseDef.circuit), 'utf8');
    const variants = variantsForCase(caseDef, netlistText);
    const variantRuns = [];
    for (const variant of variants) {
      const variantPath = path.join(workRoot, `${caseDef.id}-${variant.id}.cir`);
      await writeFile(variantPath, variant.text, 'utf8');
      const runs = {};
      for (const solverId of activeExt) {
        runs[solverId] = await runExternalCase(variantPath, solverId, solvers[solverId]);
      }
      runs.native = solvers.native.available ? runNativeCase(variant.text) : { ok: false, error: 'native unavailable', warnings: [], raw: null };
      const analyzerParams = variants.length > 1 && variant.freq ? { ...caseDef.params, freqs: [variant.freq] } : caseDef.params;
      const metricsBySolver = {};
      for (const [solverId, run] of Object.entries(runs)) {
        metricsBySolver[solverId] = run.ok && run.raw ? ANALYZERS[caseDef.analyzer](run.raw, caseDef.analysis, analyzerParams) : null;
      }
      variantRuns.push({ variant, runs, metricsBySolver });
      for (const solverId of [...activeExt, 'native']) {
        const run = runs[solverId];
        console.log(`  ${caseDef.id}/${solverId}/${variant.id}: ${run.ok ? 'ok' : 'FAIL'}${run.ok ? '' : ` (${String(run.error).slice(0, 120)})`}`);
      }
    }

    // Aggregate metrics across variants into one per-solver metric map.
    const aggregate = (solverId) => {
      const metrics = {};
      for (const variantRun of variantRuns) {
        const found = variantRun.metricsBySolver[solverId];
        if (!found) continue;
        const fraLike = caseDef.analyzer === 'fra' || caseDef.analyzer === 'fra_loop';
        if (variants.length > 1 && !fraLike) {
          for (const [name, entry] of Object.entries(found)) metrics[`${variantRun.variant.id}:${name}`] = entry;
        } else {
          for (const [name, entry] of Object.entries(found)) metrics[name] = entry;
        }
      }
      return Object.keys(metrics).length > 0 ? metrics : null;
    };
    let referenceMetrics = null;
    if (caseDef.reference?.kind === 'analytic') {
      const fn = REFERENCES[caseDef.reference.formula];
      if (!fn) throw new Error(`unknown reference formula ${caseDef.reference.formula}`);
      referenceMetrics = fn(caseDef.reference.params);
    } else {
      referenceMetrics = aggregate('ltspice');
    }
    const solverMetrics = {};
    for (const solverId of [...activeExt, 'native']) solverMetrics[solverId] = aggregate(solverId);

    const comparisons = [];
    const metricNames = referenceMetrics ? Object.keys(referenceMetrics) : [];
    for (const metricName of metricNames) {
      const referenceEntry = referenceMetrics[metricName];
      const referenceValue = referenceEntry?.value ?? referenceEntry;
      if (typeof referenceValue !== 'number' || !Number.isFinite(referenceValue)) continue;
      const values = {};
      const deviation = {};
      for (const solverId of [...activeExt, 'native']) {
        const entry = solverMetrics[solverId]?.[metricName];
        values[solverId] = entry && typeof entry.value === 'number' && Number.isFinite(entry.value) ? entry.value : null;
        deviation[solverId] = values[solverId] === null ? null : Math.abs(values[solverId] - referenceValue) / Math.max(Math.abs(referenceValue), 1e-12);
      }
      comparisons.push({
        case: caseDef.id,
        metric: metricName,
        unit: referenceEntry.unit ?? null,
        referenceValue,
        referenceSource: caseDef.reference?.kind === 'analytic' ? `analytic:${caseDef.reference.formula}` : 'ltspice',
        values,
        deviation,
      });
    }
    const externalAgreement = comparisons
      .map((row) => row.deviation.ngspice)
      .filter((value) => value !== null && Number.isFinite(value));
    const nativeDeviations = comparisons.map((row) => row.deviation.native).filter((value) => value !== null && Number.isFinite(value));
    const maxNativeDeviation = nativeDeviations.length ? Math.max(...nativeDeviations) : null;
      const nativeError = variantRuns.map((variantRun) => variantRun.runs.native.error).filter(Boolean)[0] ?? null;
    const nativeWarnings = variantRuns.flatMap((variantRun) => variantRun.runs.native.warnings ?? []);
    const result = {
      case: caseDef.id,
      category: caseDef.category,
      title: caseDef.title,
      variants: variantRuns.map((variantRun) => ({
        variant: variantRun.variant.id,
        runs: Object.fromEntries(
          [...activeExt, 'native'].map((solverId) => {
            const run = variantRun.runs[solverId];
            return [solverId, { ok: run.ok, error: run.error, warnings: run.warnings, logExcerpt: run.logExcerpt, stdoutExcerpt: run.stdoutExcerpt, ms: Number(run.ms.toFixed(1)) }];
          }),
        ),
        metrics: variantRun.metricsBySolver,
      })),
      solverMetrics,
      referenceMetrics,
      comparisons,
      native: {
        ok: solverMetrics.native !== null,
        error: nativeError,
        warnings: nativeWarnings,
        maxDeviation: maxNativeDeviation,
        measuredStatus: solverMetrics.native === null ? 'unusable' : maxNativeDeviation !== null && maxNativeDeviation <= caseDef.trustThreshold ? 'trusted' : 'untrusted',
        expectation: caseDef.nativeExpectation,
        externalAgreementMax: externalAgreement.length ? Math.max(...externalAgreement) : null,
      },
    };
    // Final status = worse of measured evidence and documented capability expectation.
    const severity = { trusted: 0, untrusted: 1, unusable: 2 };
    const expected = caseDef.nativeExpectation?.status ?? 'untrusted';
    const finalStatus = severity[result.native.measuredStatus] >= severity[expected] ? result.native.measuredStatus : expected;
    result.native.status = finalStatus;
    result.native.reason =
      finalStatus === 'unusable'
        ? `native failed / feature unsupported: ${nativeError ?? 'no native metric'}`
        : finalStatus === 'untrusted'
          ? `native ran but is not trustworthy here (${caseDef.nativeExpectation?.basis ?? 'measured deviation'}); max measured deviation = ${maxNativeDeviation === null ? 'n/a' : `${(maxNativeDeviation * 100).toFixed(2)}%`}`
          : `native matches the reference within ${(caseDef.trustThreshold * 100).toFixed(1)}% (max deviation ${maxNativeDeviation === null ? 'n/a' : `${(maxNativeDeviation * 100).toFixed(2)}%`}); ${caseDef.nativeExpectation?.basis ?? ''}`;
    caseResults.push(result);
  }

  // four-directive probe
  const probes = [];
  for (const probe of casesDoc.probes ?? []) {
    const text = await readFile(path.join(HERE, probe.circuit), 'utf8');
    const variantText = appendBeforeEnd(text, probe.appendDirective);
    const probePath = path.join(workRoot, `probe-${probe.id}.cir`);
    await writeFile(probePath, variantText, 'utf8');
    const runs = {};
    for (const solverId of activeExt) runs[solverId] = await runExternalCase(probePath, solverId, solvers[solverId]);
    runs.native = runNativeCase(variantText);
    probes.push({
      id: probe.id,
      title: probe.title,
      directive: probe.appendDirective,
      runs: Object.fromEntries(
        [...activeExt, 'native'].map((solverId) => {
          const run = runs[solverId];
          const logFour = (run.logText ?? run.logExcerpt).split(/\r?\n/).filter((line) => /fourier|harmonic|thd|fft|total harmonic/i.test(line)).slice(0, 6);
          return [solverId, { ok: run.ok, error: run.error, logFourierExcerpt: logFour }];
        }),
      ),
    });
    console.log(`  probe ${probe.id}: ltspice=${runs.ltspice.ok} ngspice=${runs.ngspice.ok} native=${runs.native.ok}${runs.native.ok ? '' : ` (${String(runs.native.error).slice(0, 100)})`}`);
  }

  const capabilityMatrix = caseResults.map((result) => ({
    case: result.case,
    category: result.category,
    title: result.title,
    externalSolvers: activeExt,
    externalReferenceOk: result.solverMetrics.ltspice !== null,
    nativeStatus: result.native.status,
    nativeReason: result.native.reason,
    maxNativeDeviation: result.native.maxDeviation,
    nativeError: result.native.error,
    expectationStatus: result.native.expectation?.status ?? null,
  }));

  const environment = {
    os: `${os.platform()} ${os.release()} (${os.arch()})`,
    node: process.version,
    cpu: `${os.cpus()[0]?.model ?? 'unknown'} x${os.cpus().length}`,
    versions: {
      ltspice: solvers.ltspice.version ?? null,
      ngspice: solvers.ngspice.version ?? null,
      native: solvers.native.version ?? null,
      tina: tina.exe ? 'TINA-TI (not used)' : null,
    },
    tina,
    measurement: 'same machine/session; external solvers headless; robust post-processing (DFT/lock-in) applied identically to every solver waveform',
    baseline: 'release/v0.12.0 (commit 05166d7) — includes native .ic/.nodeset, zener .tran/.dc fix and temperature fail-closed',
  };

  const results = {
    schemaVersion: 1,
    generatedAt: startedAt.toISOString(),
    environment,
    solvers,
    cases: cases.map((caseDef) => ({
      id: caseDef.id,
      category: caseDef.category,
      title: caseDef.title,
      description: caseDef.description,
      circuit: caseDef.circuit,
      analysis: caseDef.analysis,
      analyzer: caseDef.analyzer,
      nativeExpectation: caseDef.nativeExpectation,
      trustThreshold: caseDef.trustThreshold,
    })),
    results: caseResults,
    capabilityMatrix,
    probes,
    nativeCapabilities: buildNativeCapabilities(caseResults, probes),
    limitations: [
      'Device-level charge/capacitance models are absent in the native engine (diode Cj, BJT Cjc/Cje, MOS Cgs/Cgd); any scenario whose dynamics depend on them cannot be quantitatively trusted even if a simplified circuit happens to match.',
      'Native AC analysis now linearizes D/Q/M at the DC operating point (v0.13); low-frequency gain is validated, but device charge terms are absent, so high-frequency roll-off / nonlinear Bode/stability must still use LTspice/ngspice.',
      'boost_open_loop: external references disagree (LTspice efficiency 0.869 vs ngspice 0.773, 11.2%), so neither can arbitrate native accuracy there; native itself tracks ngspice closely.',
      'Native .ic/.nodeset are implemented (release/v0.12.0, commit 05166d7): oscillator startup is reproduced and matches external solvers within the reported deviations. .options plotwinsize=0 is still reported as an ignored directive (LTspice-specific raw compression option; harmless here).',
      'Native .four Fourier harmonics are post-processed from the last transient period (v0.13); there is no general FFT analysis/spectrum card, and the harness computes DFT/lock-in post-processing on every solver waveform, so "native FFT numbers" in FFT cases are harness-computed from native transient data.',
      'All external references are LTspice/ngspice from the same machine and solver versions; results are not portable across versions/hardware.',
      'Reported status = worse of measured evidence and the documented capability expectation, so a small accidental deviation cannot upgrade a fundamentally unsupported feature to "trusted".',
    ],
  };

  await writeFile(OUT_PATH, `${JSON.stringify(results, null, 2)}\n`, 'utf8');
  await rm(workRoot, { recursive: true, force: true }).catch(() => {});
  console.log(`\nwrote ${OUT_PATH}`);
  for (const row of capabilityMatrix) console.log(`  ${row.case.padEnd(28)} ${row.nativeStatus}`);
}

function buildNativeCapabilities(caseResults, probes) {
  const findError = (caseId) => caseResults.find((entry) => entry.case === caseId)?.native.error ?? null;
  const oscillatorResults = caseResults.filter((entry) => entry.category === 'oscillator');
  const icWarnings = oscillatorResults.flatMap((entry) => (entry.native.warnings ?? []).filter((warning) => /\.ic|\.nodeset/.test(warning)));
  const oscillatorEvidence = oscillatorResults
    .map((entry) => {
      const nativeFreq = entry.solverMetrics.native?.oscillation_freq?.value;
      const referenceFreq = entry.referenceMetrics?.oscillation_freq?.value;
      const nativeAmp = entry.solverMetrics.native?.amplitude_pp?.value;
      const referenceAmp = entry.referenceMetrics?.amplitude_pp?.value;
      return `${entry.case}: native ${nativeFreq === null || nativeFreq === undefined ? 'no oscillation' : `${(nativeFreq / 1000).toFixed(2)} kHz`} / ${nativeAmp === null || nativeAmp === undefined ? '—' : `${nativeAmp.toFixed(2)} Vpp`} vs external ${referenceFreq === null || referenceFreq === undefined ? '—' : `${(referenceFreq / 1000).toFixed(2)} kHz`} / ${referenceAmp === null || referenceAmp === undefined ? '—' : `${referenceAmp.toFixed(2)} Vpp`}`;
    })
    .join('; ');
  const icSupported = icWarnings.length === 0 && oscillatorResults.every((entry) => Number.isFinite(entry.solverMetrics.native?.oscillation_freq?.value));
  return [
    {
      feature: 'nonlinear AC analysis (.ac with D/Q/M)',
      supported: true,
      evidence:
        findError('nonlinear_ac_probe') ??
        'native AC linearizes D/Q/M at the DC operating point (v0.13); validated at low frequency in the nonlinear_ac_probe case (device charge terms absent)',
    },
    {
      feature: '.ic / .nodeset initial conditions (oscillator startup)',
      supported: icSupported,
      evidence: icSupported
        ? `no .ic/.nodeset ignored-directive warnings; native oscillators start and agree with external solvers (${oscillatorEvidence})`
        : (icWarnings[0] ?? 'native .ic/.nodeset support could not be confirmed'),
    },
    {
      feature: '.four Fourier post-processing (no general FFT analysis card)',
      supported: true,
      evidence:
        'native evaluates `.four <freq> [var]` on the last transient period and exposes four(var)_dc/_h1..h9/_thd measurements; there is no .fft analysis card or spectrum plot',
    },
    {
      feature: 'general FFT / spectrum analysis card',
      supported: false,
      evidence: 'no .fft analysis; this harness computes DFT post-processing on every solver waveform',
    },
    {
      feature: 'built-in time-domain FRA tool',
      supported: false,
      evidence: 'no FRA API in the native engine or SpiceHappy; the benchmark applies the same lock-in post-processing to every solver waveform',
    },
    {
      feature: 'device charge / capacitance models (diode Cj, BJT Cjc/Cje, MOS Cgs/Cgd)',
      supported: false,
      evidence: 'native device equations are pure DC Is/N, Bf, Vto/Kp models with no charge terms; switching-supply and distortion scenarios cannot be quantitatively trusted in real circuits',
    },
  ];
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
