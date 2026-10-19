/**
 * SpiceHappy benchmark harness — shared helpers (pure Node ESM, no deps).
 *
 * All timings are wall-clock `performance.now()` around a function call, with
 * `warmup` discarded iterations and `repeats` measured ones. We report median /
 * min / max / p95 rather than mean so a stray GC pause does not define a number.
 *
 * Scenarios that spawn child processes time spawn→exit (includes interpreter
 * startup), with `windowsHide` so no GUI window can appear.
 */

import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Import a module from the compiled `dist/` tree (what npm ships / users run). */
export async function loadDist(relativePath) {
  return import(pathToFileURL(path.join(ROOT, 'dist', relativePath)).href);
}

export function percentile(sorted, p) {
  if (sorted.length === 0) return NaN;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

/** Summary of an array of millisecond samples. */
export function statsOf(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = samples.reduce((a, b) => a + b, 0);
  return {
    n: samples.length,
    median: sorted[Math.floor(sorted.length / 2)] ?? NaN,
    min: sorted[0] ?? NaN,
    max: sorted[sorted.length - 1] ?? NaN,
    mean: samples.length ? sum / samples.length : NaN,
    p95: percentile(sorted, 95),
  };
}

/**
 * Run `fn` `warmup` times (discarded), then `repeats` times (measured).
 * `fn` may be sync or async. Returns a scenario record.
 */
export async function benchFn(name, group, fn, { warmup = 1, repeats = 5, unit = 'ms', note } = {}) {
  for (let i = 0; i < warmup; i++) await fn();
  const samples = [];
  for (let i = 0; i < repeats; i++) {
    const t0 = performance.now();
    const result = await fn();
    samples.push(performance.now() - t0);
    if (i === 0 && typeof result === 'string') {
      // scenario may return a one-line observation string
    }
  }
  return { name, group, unit, samples, stats: statsOf(samples), ...(note ? { note } : {}) };
}

/** Spawn `node <args>` (no shell), wait for exit; returns duration and captured output. */
export function runNode(args, { cwd = ROOT, env = process.env, timeoutMs = 180_000 } = {}) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let finished = false;
    const finish = (code, error) => {
      if (finished) return;
      finished = true;
      resolve({
        durationMs: performance.now() - t0,
        code,
        stdout,
        stderr,
        ...(error ? { error } : {}),
      });
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(null, `timeout after ${timeoutMs} ms`);
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      finish(null, err.message);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish(code);
    });
  });
}

/** Spawn a child, feed JSON-RPC lines to stdin, resolve each response by id. */
export async function withMcpStdio(args, fn, { cwd = ROOT, timeoutMs = 60_000 } = {}) {
  const t0 = performance.now();
  const child = spawn(process.execPath, args, { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  const pending = new Map();
  const stderr = [];
  child.stderr.on('data', (d) => stderr.push(d.toString()));
  const spawnedAt = t0;
  let readyAt = null;
  const ready = new Promise((resolve) => {
    child.stdout.on('data', (d) => {
      buffer += d.toString();
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== undefined && pending.has(msg.id)) {
          const { resolve: res } = pending.get(msg.id);
          pending.delete(msg.id);
          res(msg);
        }
      }
      if (!readyAt) {
        readyAt = performance.now();
        resolve();
      }
    });
  });
  const send = (id, method, params) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP ${method} timed out`)), timeoutMs);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  try {
    return await fn({
      child,
      ready,
      spawnedAt,
      send,
      timeSinceSpawn: () => performance.now() - spawnedAt,
      stderr: () => stderr.join(''),
    });
  } finally {
    child.kill('SIGKILL');
    await new Promise((resolve) => {
      if (child.exitCode !== null) resolve();
      else child.once('close', resolve);
    });
  }
}

/** Write a temp netlist file outside the repo; returns path + cleanup. */
export async function tempNetlist(text, name = 'bench.cir') {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'spicehappy-bench-'));
  const file = path.join(dir, name);
  await writeFile(file, text, 'utf8');
  return {
    dir,
    path: file,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

/**
 * RC ladder with `nodes` nodes (`n1..nN`), one 1 kΩ series resistor and one
 * 1 µF shunt capacitor per node. PULSE+AC source so both AC and TRAN do real
 * work (a pure AC/DC source would make the transient a no-op).
 */
export function rcLadder(nodes, { title = 'RC ladder bench' } = {}) {
  const lines = [`* ${title} (${nodes} nodes)`, 'V1 in 0 DC 0 AC 1 PULSE(0 1 0 1u 1u 1m 2m)'];
  let prev = 'in';
  for (let i = 1; i <= nodes; i++) {
    const n = `n${i}`;
    lines.push(`R${i} ${prev} ${n} 1k`);
    lines.push(`C${i} ${n} 0 1u`);
    prev = n;
  }
  return lines.join('\n') + '\n';
}

/** Simple RC + divider netlist (small external-solver scenarios). */
export function rcSmall(title = 'RC small') {
  return `* ${title}\nV1 in 0 DC 0 AC 1 PULSE(0 1 0 1u 1u 1m 2m)\nR1 in out 1k\nC1 out 0 1u\nR2 out 0 1meg\n`;
}

export function dividerNet(title = 'divider') {
  return `* ${title}\nV1 in 0 10\nR1 in out 1k\nR2 out 0 2k\n`;
}

/** Compose the standard analysis cards used by the bench. */
export const ANALYSIS = {
  ac: (points = 10, fstart = 1, fstop = '1meg') => `.ac dec ${points} ${fstart} ${fstop}`,
  tran: (tstep = '10u', tstop = '1m') => `.tran ${tstep} ${tstop} UIC`,
};

export function fmtMs(value) {
  if (!Number.isFinite(value)) return 'n/a';
  if (value >= 1000) return `${(value / 1000).toFixed(2)} s`;
  if (value >= 10) return `${value.toFixed(1)} ms`;
  return `${value.toFixed(2)} ms`;
}
