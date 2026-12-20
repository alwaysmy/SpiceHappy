import path from 'node:path';
import { loadConfig } from '../config.js';
import { parseSolverList, parseTimeoutMs } from '../core/validate/request.js';
import { simulate } from '../core/sim/execute.js';
import type { SimRequestedSolverId, SimResult } from '../core/sim/contract.js';
import { prepareNetlistInput } from './netlist-input.js';

export interface SimCliOptions {
  solver: string;
  analysis?: string[];
  meas?: string[];
  jobs?: string;
  timeout?: string;
  keep?: boolean;
  diag?: boolean;
  json?: boolean;
  config?: string;
  /**
   * OFFLINE DIAGNOSTICS ONLY: downgrade unsupported native model/instance
   * parameters to non-deliverable warnings. Never use in benchmarks/releases.
   */
  allowUnsupportedModelParams?: boolean;
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

export { collect as collectSimCard };

/**
 * `native` is a bundled backend, not an external solver, so it is accepted
 * here alongside the external ids. `all` keeps its old meaning (all enabled
 * external solvers); native must be requested explicitly. `hspice` is a routed
 * request id (detect HSPICE dialect -> preprocess -> run on ngspice).
 */
function parseSimSolvers(spec: string, config: Awaited<ReturnType<typeof loadConfig>>): SimRequestedSolverId[] {
  const parts = spec.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const ids: SimRequestedSolverId[] = [];
  for (const part of parts) {
    if (part === 'auto') {
      if (!ids.includes('auto')) ids.push('auto');
    } else if (part === 'native') {
      if (!ids.includes('native')) ids.push('native');
    } else if (part === 'hspice') {
      if (!ids.includes('hspice')) ids.push('hspice');
    } else if (part === 'all') {
      for (const id of parseSolverList('all', config, { context: 'sim' })) if (!ids.includes(id)) ids.push(id);
    } else {
      for (const id of parseSolverList(part, config, { context: 'sim' })) if (!ids.includes(id)) ids.push(id);
    }
  }
  if (ids.length === 0) throw new Error(`sim: no solvers requested (use ${'auto,ltspice,ngspice,qspice,native,hspice,all'})`);
  return ids;
}

function printHuman(result: SimResult): void {
  const okRuns = result.runs.filter((r) => r.ok).length;
  console.log(`circuit: ${result.circuit.name}  sha256=${result.circuit.sha256.slice(0, 12)}…`);
  console.log(
    `plan: ${result.circuit.inlineAnalyses.length} inline + ${result.circuit.externalAnalyses.length} external analyses, ` +
      `${result.circuit.inlineMeasures} inline + ${result.circuit.externalMeasures} external .meas`,
  );
  for (const w of result.warnings) console.log(`  ! ${w}`);
  for (const run of result.runs) {
    const tag = run.ok ? 'ok  ' : 'FAIL';
    const analysis = run.analysis || `(${run.analysisType})`;
    const routed = run.routedFrom ? ` [routed from ${run.routedFrom}]` : '';
    console.log(`[${tag}] ${run.solver.padEnd(8)} ${run.analysisId.padEnd(10)} ${String(run.durationMs).padStart(6)} ms  ${analysis}${routed}`);
    if (run.error) console.log(`         ${run.error}`);
    const measures = result.measurements.filter((m) => m.solver === run.solver && m.analysisId === run.analysisId);
    if (measures.length > 0) {
      console.log(`         measures: ${measures.map((m) => `${m.name}=${m.value}`).join(', ')}`);
    } else {
      for (const plot of run.metrics?.plots ?? []) {
        const entries = Object.entries(plot.variables)
          .slice(0, 6)
          .map(([name, v]) =>
            v.kind === 'ac'
              ? `${name}: bw3dB=${v.bw3dB ?? '-'} peak=${v.peakGainDb.toFixed(3)}dB`
              : v.kind === 'noise'
                ? `${name}: rms=${v.integratedRms}`
                : `${name}: final=${v.final}`,
          );
        if (entries.length > 0) console.log(`         ${plot.kind}: ${entries.join(', ')}`);
      }
    }
    if (run.diag) {
      const s = run.diag.summary;
      const devPart =
        s.deviceCount !== undefined && s.deviceRegionCounts
          ? `, devices=${s.deviceCount} (${Object.entries(s.deviceRegionCounts)
              .map(([k, v]) => `${k}=${v}`)
              .join(' ')})`
          : '';
      console.log(
        `         diag: clamped=${s.clampedCount}, nearZeroI=${s.nearZeroBranchCount}, nonFinite=${s.nonFiniteCount}${devPart}`,
      );
    }
    for (const w of run.warnings) console.log(`         ! ${w}`);
  }
  for (const cmp of result.comparisons ?? []) {
    console.log(`compare ${cmp.analysisId}: ${cmp.solver} → ${cmp.verdict}`);
  }
  console.log(`status: ${result.status} (${okRuns}/${result.runs.length} runs ok)`);
  if (result.artifacts?.persisted && result.artifacts.root) console.log(`artifacts: ${result.artifacts.root}`);
}

export async function simCommand(netlist: string, opts: SimCliOptions): Promise<SimResult> {
  const config = await loadConfig(opts.config);
  const solvers = parseSimSolvers(opts.solver, config);
  const timeoutMs = parseTimeoutMs(opts.timeout, { flag: '--timeout' });
  const maxConcurrency = opts.jobs !== undefined ? Number(opts.jobs) : undefined;
  if (maxConcurrency !== undefined && (!Number.isInteger(maxConcurrency) || maxConcurrency < 1)) {
    throw new Error(`--jobs must be a positive integer, got ${opts.jobs}`);
  }

  // `.asc` is imported by the core (`SimRequest`/execute) so the result keeps
  // `circuit.importedFrom` and the import warnings. Pre-materializing it here
  // would hide both. Other inputs still go through the shared CLI preparer
  // (handles .tsc fail-closed hints and temp materialization).
  const isAsc = /\.asc$/i.test(netlist);
  const prepared = isAsc ? null : await prepareNetlistInput(netlist);
  let result: SimResult;
  try {
    result = await simulate(
      {
        circuit: { kind: 'netlist-path', path: isAsc ? path.resolve(netlist) : prepared!.path },
        solvers,
        analyses: opts.analysis ?? [],
        measures: opts.meas ?? [],
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
        keepArtifacts: opts.keep === true,
        ...(opts.diag === true ? { diag: true } : {}),
        ...(opts.allowUnsupportedModelParams === true
          ? { nativeOptions: { allowUnsupportedModelParams: true } }
          : {}),
      },
      { config },
    );
  } finally {
    await prepared?.cleanup();
  }

  if (opts.json) console.log(JSON.stringify(result, null, 2));
  else printHuman(result);

  if (result.status !== 'ok') process.exitCode = 1;
  return result;
}
