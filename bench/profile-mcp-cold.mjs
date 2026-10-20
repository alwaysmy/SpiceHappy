/**
 * Cold-start micro-profile for `spicehappy mcp` (task-35).
 *
 * Measures wall time (spawn → exit) of minimal `node` invocations, isolating:
 *   - Node process floor
 *   - CLI entry (commander) floor
 *   - zod import
 *   - MCP SDK import
 *   - catalog/registry import (zod + 16 schemas)
 *   - server module import (+ SDK)
 *   - buildServer() (register 5 tools)
 * and the real JSON-RPC cold path (spawn → initialize, tools/list).
 *
 * Usage: node bench/profile-mcp-cold.mjs [--rounds 5]
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const ROOT = path.resolve(import.meta.dirname, '..');
const roundsArg = process.argv.indexOf('--rounds');
const ROUNDS = roundsArg > 0 ? Number(process.argv[roundsArg + 1]) : 5;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function runNode(args, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (err += d.toString()));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`timeout: node ${args.join(' ')}`));
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      const elapsed = performance.now() - t0;
      if (code !== 0) reject(new Error(`exit ${code}: node ${args.join(' ')}\n${err.slice(0, 500)}`));
      else resolve({ ms: elapsed, out });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

const CASES = [
  { name: 'node -e 0 (process floor)', args: ['-e', '0'] },
  { name: 'node dist/cli/index.js --version', args: [path.join(ROOT, 'dist/cli/index.js'), '--version'] },
  {
    name: 'import zod',
    args: ['--input-type=module', '-e', "await import('zod')"],
  },
  {
    name: 'import MCP SDK (server/mcp.js)',
    args: ['--input-type=module', '-e', "await import('@modelcontextprotocol/sdk/server/mcp.js')"],
  },
  {
    name: 'import registry (zod + catalog)',
    args: ['--input-type=module', '-e', "await import('./dist/mcp/registry.js')"],
  },
  {
    name: 'import server module (SDK + registry)',
    args: ['--input-type=module', '-e', "await import('./dist/mcp/server.js')"],
  },
  {
    name: 'buildServer() (register 5 tools)',
    args: [
      '--input-type=module',
      '-e',
      "const m = await import('./dist/mcp/server.js'); m.buildServer();",
    ],
  },
];

const results = [];
for (const c of CASES) {
  const samples = [];
  for (let i = 0; i < ROUNDS; i++) {
    const { ms } = await runNode(c.args);
    samples.push(ms);
  }
  results.push({ name: c.name, samples, median: median(samples), min: Math.min(...samples) });
}

// Real stdio cold path: spawn → initialize, then tools/list RTT.
async function mcpColdRound() {
  const child = spawn(process.execPath, [path.join(ROOT, 'dist/cli/index.js'), 'mcp'], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const t0 = performance.now();
  let buf = '';
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const resolve = pending.get(msg.id);
      if (resolve) {
        pending.delete(msg.id);
        resolve({ msg, at: performance.now() - t0 });
      }
    }
  });
  const send = (id, method, params) =>
    new Promise((resolve) => {
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  const init = await send(1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'spicehappy-profile', version: '1.0.0' },
  });
  const initializeMs = init.at;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const list = await send(2, 'tools/list', {});
  const toolsListMs = list.at - initializeMs;
  const tools = list.msg.result?.tools ?? [];
  const describe = await send(3, 'tools/call', {
    name: 'spicehappy',
    arguments: { action: 'describe', name: 'models_decrypt' },
  });
  const describeMs = describe.at - list.at;
  const call = await send(4, 'tools/call', {
    name: 'spicehappy',
    arguments: { action: 'call', name: 'measure', arguments: { raw: 'no-such.raw' } },
  });
  const callFirstMs = call.at - describe.at;
  child.stdin.end();
  await new Promise((resolve) => child.on('close', resolve));
  return { initializeMs, toolsListMs, describeMs, callFirstMs, toolCount: tools.length };
}

const cold = [];
for (let i = 0; i < ROUNDS; i++) cold.push(await mcpColdRound());

const summary = {
  node: process.version,
  platform: `${process.platform} ${process.arch}`,
  rounds: ROUNDS,
  import: results,
  stdio: {
    initialize: cold.map((c) => c.initializeMs),
    initializeMedian: median(cold.map((c) => c.initializeMs)),
    initializeMin: Math.min(...cold.map((c) => c.initializeMs)),
    toolsListMedian: median(cold.map((c) => c.toolsListMs)),
    describeFirstMedian: median(cold.map((c) => c.describeMs)),
    callFirstMedian: median(cold.map((c) => c.callFirstMs)),
    exposedTools: cold[0].toolCount,
  },
};
console.log(JSON.stringify(summary, null, 2));
