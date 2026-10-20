/**
 * SpiceHappy benchmark scenarios.
 *
 * Groups:
 *   cli       — cold start of the shipped `dist` CLI vs running the TS source via tsx
 *   native    — RC ladder 1k/5k nodes: parse / engine / analyze(+metrics) / full `simulate`
 *   external  — ngspice/LTspice small-circuit end-to-end, plus a minimal "process floor"
 *   sweep     — native Monte Carlo 100 samples + ngspice external expansion 100 points
 *   mcp       — `spicehappy mcp` spawn→initialize and tools/list round-trips
 *
 * Every scenario is timed with bench/lib.mjs `benchFn` (median/min/max/p95).
 * A scenario throws (failing the bench) when the run it times is not actually
 * successful — timings of failed runs are meaningless.
 */

import { access } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  ANALYSIS,
  ROOT,
  benchFn,
  dividerNet,
  loadDist,
  rcLadder,
  runNode,
  statsOf,
  tempNetlist,
  withMcpStdio,
} from './lib.mjs';

const HAS = async (p) => {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
};

const fileExists = HAS;

/* ------------------------------------------------------------------ *
 * CLI cold start: shipped dist vs tsx-source
 * ------------------------------------------------------------------ */

export async function runCliScenarios({ repeats = 8 } = {}) {
  const childScenario = (args, label, note) =>
    benchFn(label, 'cli', () => runNode(args), { warmup: 0, repeats, note });

  // sanity: the dist binary must actually work before we time it
  const probe = await runNode(['dist/cli/index.js', '--version']);
  if (probe.code !== 0) throw new Error(`dist CLI --version failed: ${probe.stderr}`);
  if (!probe.stdout.trim()) throw new Error('dist CLI --version printed nothing');
  const tsxProbe = await runNode(['--import', 'tsx', 'src/cli/index.ts', '--version']);
  if (tsxProbe.code !== 0) throw new Error(`tsx CLI --version failed: ${tsxProbe.stderr}`);

  return [
    await childScenario(['dist/cli/index.js', '--version'], 'cli --version (dist)', 'spawn→exit, wall clock'),
    await childScenario(['dist/cli/index.js', '--help'], 'cli --help (dist)', 'spawn→exit, wall clock'),
    await childScenario(['--import', 'tsx', 'src/cli/index.ts', '--version'], 'cli --version (tsx source)', 'spawn→exit (tsx transpile included)'),
    await childScenario(['--import', 'tsx', 'src/cli/index.ts', '--help'], 'cli --help (tsx source)', 'spawn→exit (tsx transpile included)'),
  ];
}

/* ------------------------------------------------------------------ *
 * Native engine: RC ladder, 1k / 5k nodes
 * ------------------------------------------------------------------ */

export async function runNativeScenarios({ sizes = [1000, 5000], repeatsSmall = 5, repeatsLarge = 3 } = {}) {
  const { parseNativeNetlist } = await loadDist('core/native/netlist.js');
  const { runNativeAnalysis } = await loadDist('core/native/analyze.js');
  const { loadNativeBackend } = await loadDist('core/native/backend.js');
  const { NativeCircuit } = await loadDist('core/native/circuit.js');
  const { simulate } = await loadDist('core/sim/execute.js');

  const backend = await loadNativeBackend();
  const out = [];
  try {
    for (const nodes of sizes) {
      const netlist = rcLadder(nodes);
      const elementCount = netlist.split('\n').filter((l) => /^[RCV]/.test(l)).length;
      const acCard = ANALYSIS.ac(10, 1, '1meg'); // 61 frequency points
      const tranStep = nodes >= 5000 ? '50u' : '10u'; // 20 vs 100 steps to keep the run sane
      const tranCard = ANALYSIS.tran(tranStep, '1m');
      const tag = `RC ${nodes} nodes`;
      const config = `${acCard}; ${tranCard}`;
      const repeats = nodes >= 5000 ? repeatsLarge : repeatsSmall;
      const parsed = parseNativeNetlist(netlist); // reused by the engine-only scenarios

      out.push(
        await benchFn(`native parse (${tag})`, 'native', () => parseNativeNetlist(netlist), {
          warmup: 1,
          repeats: 5,
          note: `${elementCount} elements / ${config}`,
        }),
      );
      out.push(
        await benchFn(
          `native engine TRAN (${tag})`,
          'native',
          () => {
            const c = new NativeCircuit(parsed, backend.options);
            try {
              return c.solveTran(1e-3, nodes >= 5000 ? 50e-6 : 10e-6, 'trap', { uic: true });
            } finally {
              c.dispose();
            }
          },
          { warmup: 1, repeats, note: `${tranCard} — engine only (WASM solvers injected)` },
        ),
      );
      out.push(
        await benchFn(
          `native engine AC (${tag})`,
          'native',
          () => {
            const c = new NativeCircuit(parsed, backend.options);
            try {
              return c.acSweep(1, 1e6, 10, 'dec');
            } finally {
              c.dispose();
            }
          },
          { warmup: 1, repeats, note: `${acCard} — engine only (WASM solvers injected)` },
        ),
      );
      out.push(
        await benchFn(
          `native analyze TRAN (${tag})`,
          'native',
          () => {
            const r = runNativeAnalysis(netlist, tranCard, backend.options);
            if (r.metrics.plots[0]?.kind !== 'tran') throw new Error('TRAN analyze returned no tran plot');
            return r;
          },
          { warmup: 1, repeats, note: `${tranCard} — parse+engine+metrics` },
        ),
      );
      out.push(
        await benchFn(
          `native analyze AC (${tag})`,
          'native',
          () => {
            const r = runNativeAnalysis(netlist, acCard, backend.options);
            if (r.metrics.plots[0]?.kind !== 'ac') throw new Error('AC analyze returned no ac plot');
            return r;
          },
          { warmup: 1, repeats, note: `${acCard} — parse+engine+metrics` },
        ),
      );
      out.push(
        await benchFn(
          `native simulate TRAN end-to-end (${tag})`,
          'native',
          async () => {
            const r = await simulate({ circuit: { kind: 'netlist-text', name: 'bench.cir', text: netlist }, solvers: ['native'], analyses: [tranCard] });
            if (r.status !== 'ok') throw new Error(`simulate status ${r.status}: ${r.runs[0]?.error ?? ''}`);
            return r;
          },
          { warmup: 1, repeats, note: 'full SimResult contract: plan + temp root + WASM load + run' },
        ),
      );
      out.push(
        await benchFn(
          `native simulate AC end-to-end (${tag})`,
          'native',
          async () => {
            const r = await simulate({ circuit: { kind: 'netlist-text', name: 'bench.cir', text: netlist }, solvers: ['native'], analyses: [acCard] });
            if (r.status !== 'ok') throw new Error(`simulate status ${r.status}: ${r.runs[0]?.error ?? ''}`);
            return r;
          },
          { warmup: 1, repeats, note: 'full SimResult contract: plan + temp root + WASM load + run' },
        ),
      );
    }
  } finally {
    backend.dispose();
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * External solvers: process start floor vs small-circuit end-to-end
 * ------------------------------------------------------------------ */

export async function runExternalScenarios({ repeats = 3 } = {}) {
  const { SOLVERS } = await loadDist('solvers/registry.js');
  const { runNetlist } = await loadDist('core/sim/run.js');
  const out = [];
  const notes = [];

  const runVia = (solverId, exe, file, note) =>
    benchFn(`external ${solverId} ${path.basename(file)}`, 'external', async () => {
      const r = await runNetlist(solverId, exe, file, { timeoutMs: 120_000 });
      if (!r.ok) throw new Error(`${solverId} run failed: exit=${r.exitCode} ${r.stderr.slice(-300)}`);
      return r;
    }, { warmup: 0, repeats, note });

  const ngInfo = await SOLVERS.ngspice.detect({});
  const ltInfo = await SOLVERS.ltspice.detect({});
  if (!ngInfo.available || !ngInfo.exePath) notes.push('ngspice unavailable — external ngspice scenarios skipped');
  if (!ltInfo.available || !ltInfo.exePath) notes.push('LTspice unavailable — external LTspice scenarios skipped');

  const floor = (ext) => tempNetlist(`* floor\nV1 in 0 1\nR1 in 0 1k\n.op\n.end\n`, `floor.${ext}`);

  if (ngInfo.available && ngInfo.exePath) {
    const f = await floor('cir');
    try {
      out.push(await runVia('ngspice', ngInfo.exePath, f.path, 'minimal .op — interpreter start floor (ngspice_con -b)'));
    } finally {
      await f.cleanup();
    }
    const acFile = path.join(ROOT, 'examples', 'smoke', 'rc_ac.net');
    if (await fileExists(acFile)) out.push(await runVia('ngspice', ngInfo.exePath, acFile, 'RC lowpass .ac — small circuit end-to-end'));
    const tranFile = path.join(ROOT, 'examples', 'smoke', 'rc_tran.net');
    if (await fileExists(tranFile)) out.push(await runVia('ngspice', ngInfo.exePath, tranFile, 'RC transient — small circuit end-to-end'));
  }

  if (ltInfo.available && ltInfo.exePath) {
    const f = await floor('net');
    try {
      out.push(await runVia('ltspice', ltInfo.exePath, f.path, 'minimal .op — LTspice -Run -b start floor'));
    } finally {
      await f.cleanup();
    }
    const acFile = path.join(ROOT, 'examples', 'smoke', 'ltspice', 'rc_ac.net');
    if (await fileExists(acFile)) out.push(await runVia('ltspice', ltInfo.exePath, acFile, 'RC lowpass .ac — small circuit end-to-end'));
    else notes.push('examples/smoke/ltspice/rc_ac.net missing — LTspice circuit scenario skipped');
  }
  return { scenarios: out, notes };
}

/* ------------------------------------------------------------------ *
 * Sweep / Monte Carlo
 * ------------------------------------------------------------------ */

export async function runSweepScenarios({ mcRepeats = 2, externalSweepPoints = 100 } = {}) {
  const { runMonteCarlo } = await loadDist('core/native/montecarlo.js');
  const { runSweep } = await loadDist('core/sweep/run-sweep.js');
  const { SOLVERS } = await loadDist('solvers/registry.js');
  const out = [];
  const notes = [];

  out.push(
    await benchFn(
      'native Monte Carlo 100 samples (.op divider)',
      'sweep',
      () => {
        const r = runMonteCarlo({
          netlist: dividerNet(),
          analysis: '.op',
          variations: [
            { element: 'R1', tolerance: 0.01 },
            { element: 'R2', tolerance: 0.01 },
          ],
          runs: 100,
          seed: 7,
          measure: { node: 'out', mode: 'final' },
        });
        if (r.completed !== 100) throw new Error(`MC completed ${r.completed}/100`);
        return r;
      },
      {
        warmup: 1,
        repeats: mcRepeats,
        note: 'native engine has no .step; native 100-point parameter sweep is this MC path',
      },
    ),
  );

  const ngInfo = await SOLVERS.ngspice.detect({});
  if (!ngInfo.available || !ngInfo.exePath) {
    notes.push('ngspice unavailable — external sweep skipped');
    return { scenarios: out, notes };
  }
  const sweepFile = path.join(ROOT, 'examples', 'sweep', 'rc_sweep_ngspice.net');
  if (!(await fileExists(sweepFile))) {
    notes.push('examples/sweep/rc_sweep_ngspice.net missing — external sweep skipped');
    return { scenarios: out, notes };
  }
  out.push(
    await benchFn(
      `external ngspice sweep ${externalSweepPoints} points`,
      'sweep',
      async () => {
        const r = await runSweep(sweepFile, {
          solver: 'ngspice',
          // lin: points = total samples (log would mean points/decade → not an exact count)
          sweeps: [{ param: 'Rval', kind: 'lin', start: 1000, stop: 100_000, points: externalSweepPoints }],
          forceExternal: true,
          config: {},
          timeoutMs: 300_000,
        });
        if (r.mode !== 'external') throw new Error(`sweep mode ${r.mode}`);
        if (r.accounting.completed !== externalSweepPoints) {
          throw new Error(`sweep completed ${r.accounting.completed}/${externalSweepPoints}`);
        }
        return r;
      },
      {
        warmup: 0,
        repeats: 1,
        note: `${externalSweepPoints}-point linear R sweep = ${externalSweepPoints} independent ngspice invocations (external expansion; ngspice has no .step)`,
      },
    ),
  );
  return { scenarios: out, notes };
}

/* ------------------------------------------------------------------ *
 * MCP over stdio
 * ------------------------------------------------------------------ */

export async function runMcpScenarios({ toolsListRepeats = 5, coldRuns = 3 } = {}) {
  // 冷启动用多次独立 spawn 的 median：单次样本会被 GC/杀软扫描/系统负载定义结论。
  const coldInitializeSamples = [];
  const rtts = [];
  let toolCount = 0;

  for (let run = 0; run < coldRuns; run++) {
    const result = await withMcpStdio(['dist/cli/index.js', 'mcp'], async (mcp) => {
      const spawnToReady = await new Promise(async (resolve) => {
        // `send` resolves on the JSON-RPC response; the promise resolves when data arrives.
        const init = mcp.send(1, 'initialize', {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'spicehappy-bench', version: '1.0.0' },
        });
        const response = await init;
        resolve({ response, at: mcp.timeSinceSpawn() });
      });
      const init = spawnToReady.response;
      if (!init.result) throw new Error(`initialize failed: ${JSON.stringify(init).slice(0, 300)}`);
      mcp.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

      const runRtts = [];
      let runToolCount = 0;
      for (let i = 0; i < toolsListRepeats; i++) {
        const t0 = performance.now();
        const msg = await mcp.send(100 + i, 'tools/list', {});
        runRtts.push(performance.now() - t0);
        const tools = msg.result?.tools;
        if (!Array.isArray(tools) || tools.length === 0) throw new Error('tools/list returned no tools');
        runToolCount = tools.length;
      }
      return { coldInitializeMs: spawnToReady.at, rtts: runRtts, toolCount: runToolCount };
    });
    coldInitializeSamples.push(result.coldInitializeMs);
    rtts.push(...result.rtts);
    toolCount = result.toolCount;
  }

  return [
    {
      name: 'MCP spawn→initialize response (cold)',
      group: 'mcp',
      unit: 'ms',
      samples: coldInitializeSamples,
      stats: statsOf(coldInitializeSamples),
      note: `node dist/cli/index.js mcp: process spawn + JSON-RPC initialize; median of ${coldRuns} independent spawns`,
    },
    {
      name: 'MCP tools/list round-trip',
      group: 'mcp',
      unit: 'ms',
      samples: rtts,
      stats: statsOf(rtts),
      note: `${toolsListRepeats} calls after initialize × ${coldRuns} runs; ${toolCount} exposed tools`,
    },
  ];
}

/* ------------------------------------------------------------------ *
 * ASC import availability (feat/asc-import not merged → skipped)
 * ------------------------------------------------------------------ */

export async function ascAvailability() {
  const candidates = ['src/core/import', 'src/core/asc', 'src/core/netlist'];
  for (const candidate of candidates) {
    if (await fileExists(path.join(ROOT, candidate))) {
      return { merged: true, note: `ASC import path found: ${candidate}` };
    }
  }
  return { merged: false, note: 'ASC import (feat/asc-import) not in this tree — ASC bench skipped' };
}

