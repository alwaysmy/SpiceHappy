#!/usr/bin/env node
/**
 * SpiceHappy benchmark runner.
 *
 * Usage:
 *   npm run build && node bench/run-bench.mjs                 # full baseline (~40 s)
 *   node bench/run-bench.mjs --quick                          # skip the 100-point external sweep
 *   node bench/run-bench.mjs --only native,mcp                # subset
 *   node bench/run-bench.mjs --out /tmp/bench.json            # custom JSON output
 *   node bench/run-bench.mjs --update-baseline                # refresh bench/baseline.json
 *
 * The suite always runs against the compiled `dist/` tree (what npm ships and
 * what users execute); `npm run build` first. Results are written as JSON
 * (bench/results/<timestamp>.json by default) and printed as tables.
 */

import { execFileSync } from 'node:child_process';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, fmtMs, statsOf } from './lib.mjs';
import {
  ascAvailability,
  runCliScenarios,
  runExternalScenarios,
  runMcpScenarios,
  runNativeScenarios,
  runSweepScenarios,
} from './scenarios.mjs';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] ?? fallback : fallback;
};
const has = (name) => args.includes(`--${name}`);

const quick = has('quick');
const only = (flag('only', '') || '').split(',').map((s) => s.trim()).filter(Boolean);
const outFile = flag('out', '');
const updateBaseline = has('update-baseline');

const config = {
  repeats: Number(flag('repeats', quick ? 3 : 5)),
  cliRepeats: Number(flag('cli-repeats', 8)),
  sizes: (flag('sizes', '1000,5000') || '1000,5000').split(',').map(Number).filter((n) => n > 0),
  externalSweepPoints: Number(flag('external-sweep-points', quick ? 10 : 100)),
  mcpToolsListRepeats: Number(flag('mcp-repeats', 5)),
};

function gitInfo() {
  try {
    const rev = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
    const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).trim().length > 0;
    return { rev, branch, dirty };
  } catch {
    return { rev: null, branch: null, dirty: null };
  }
}

async function envInfo() {
  const cpus = os.cpus();
  const { packageVersion } = await import(pathToFileURL(path.join(ROOT, 'dist', 'version.js')).href);
  let distBuiltAt = null;
  try {
    distBuiltAt = (await stat(path.join(ROOT, 'dist', 'cli', 'index.js'))).mtime.toISOString();
  } catch {
    /* dist missing → the scenarios will fail loudly below */
  }
  return {
    node: process.version,
    platform: `${os.platform()} ${os.release()} (${os.arch()})`,
    cpu: cpus[0]?.model ?? 'unknown',
    cpuCount: cpus.length,
    totalMemGiB: Math.round((os.totalmem() / 2 ** 30) * 10) / 10,
    spicehappyVersion: packageVersion(),
    distBuiltAt,
    ...gitInfo(),
  };
}

function checkPreconditions(env) {
  if (!env.distBuiltAt) {
    throw new Error('dist/ not found — run `npm run build` before the benchmark');
  }
  const requiredNgspice = path.join(ROOT, 'tools', 'ngspice', 'Spice64', 'bin', 'ngspice_con.exe');
  void requiredNgspice; // scenarios skip gracefully when a solver is unavailable
}

const GROUP_ORDER = ['cli', 'native', 'external', 'sweep', 'mcp'];
const wants = (group) => only.length === 0 || only.includes(group);

function progress(message) {
  process.stderr.write(`[bench] ${message}\n`);
}

function printTable(scenarios) {
  const groups = new Map();
  for (const s of scenarios) {
    if (!groups.has(s.group)) groups.set(s.group, []);
    groups.get(s.group).push(s);
  }
  for (const group of GROUP_ORDER) {
    const rows = groups.get(group);
    if (!rows?.length) continue;
    console.log(`\n== ${group.toUpperCase()} ==`);
    for (const row of rows) {
      const stats = row.stats;
      console.log(
        `  ${row.name.padEnd(46)} median ${fmtMs(stats.median).padStart(9)}  min ${fmtMs(stats.min).padStart(9)}  p95 ${fmtMs(stats.p95).padStart(9)}  n=${stats.n}`,
      );
      if (row.note) console.log(`      ${row.note}`);
    }
  }
}

async function main() {
  const env = await envInfo();
  checkPreconditions(env);

  console.log('SpiceHappy benchmark');
  console.log('='.repeat(100));
  console.log(`env: ${env.platform} | node ${env.node} | ${env.cpu} x${env.cpuCount} | ${env.totalMemGiB} GiB`);
  console.log(`build: dist ${env.distBuiltAt} | git ${env.branch}@${env.rev}${env.dirty ? ' (dirty)' : ''} | spicehappy ${env.spicehappyVersion}`);
  console.log(`config: ${JSON.stringify(config)}`);

  const scenarios = [];
  const notes = [];

  if (wants('cli')) {
    progress('CLI cold start (dist vs tsx)…');
    scenarios.push(...(await runCliScenarios({ repeats: config.cliRepeats })));
  }
  if (wants('native')) {
    progress('native engine RC ladder (1k/5k nodes: parse/engine/analyze/simulate)…');
    scenarios.push(...(await runNativeScenarios({ sizes: config.sizes, repeatsSmall: config.repeats, repeatsLarge: Math.max(2, Math.min(3, config.repeats)) })));
  }
  if (wants('external')) {
    progress('external solvers (ngspice/LTspice small circuits + start floor)…');
    const ext = await runExternalScenarios({ repeats: Math.max(2, Math.min(3, config.repeats)) });
    scenarios.push(...ext.scenarios);
    notes.push(...ext.notes);
  }
  if (wants('sweep')) {
    progress('sweep / Monte Carlo (native 100 samples + ngspice external expansion)…');
    const sweep = await runSweepScenarios({ mcRepeats: 2, externalSweepPoints: config.externalSweepPoints });
    scenarios.push(...sweep.scenarios);
    notes.push(...sweep.notes);
  }
  if (wants('mcp')) {
    progress('MCP stdio (spawn→initialize, tools/list RTT)…');
    scenarios.push(...(await runMcpScenarios({ toolsListRepeats: config.mcpToolsListRepeats })));
  }

  const asc = await ascAvailability();
  notes.push(asc.note);

  printTable(scenarios);

  const result = {
    schema: 1,
    capturedAt: new Date().toISOString(),
    env,
    config,
    scenarios,
    notes,
  };

  const defaultOut = path.join(ROOT, 'bench', 'results', `bench-${result.capturedAt.replace(/[:.]/g, '-')}.json`);
  const target = outFile || defaultOut;
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(result, null, 2), 'utf8');
  console.log(`\nJSON: ${target}`);

  if (updateBaseline) {
    const baseline = path.join(ROOT, 'bench', 'baseline.json');
    await writeFile(baseline, JSON.stringify(result, null, 2), 'utf8');
    console.log(`baseline updated: ${baseline}`);
  }

  const failedGroups = [];
  for (const group of GROUP_ORDER) {
    if (wants(group) && !scenarios.some((s) => s.group === group)) failedGroups.push(group);
  }
  if (failedGroups.length > 0) {
    console.log(`\nWARNING: no scenarios ran for group(s): ${failedGroups.join(', ')} (see notes)`);
  }
  if (notes.length > 0) {
    console.log('\nnotes:');
    for (const note of notes) console.log(`  - ${note}`);
  }
  console.log(`\ndone in ${fmtMs(process.uptime() * 1000)}`);
}

main().catch((err) => {
  console.error(`bench failed: ${err.stack ?? err.message}`);
  process.exitCode = 1;
});
