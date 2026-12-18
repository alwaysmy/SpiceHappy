import type { SimComparison, SimRunResult } from '../src/core/sim/contract.js';

export type ReferenceSolver = 'ngspice' | 'ltspice';

export function parseBenchMode(
  args: string[],
  envReference: string | undefined,
): { nativeOnly: boolean; reference: ReferenceSolver | undefined } {
  if (args.some((arg) => arg !== '--native-only' && !arg.startsWith('--ref='))) {
    throw new Error('usage: bench-native [--ref=ngspice|ltspice | --native-only]');
  }
  const choices = args.filter((arg) => arg.startsWith('--ref='));
  const nativeOnly = args.includes('--native-only');
  if (choices.length > 1 || (nativeOnly && choices.length > 0)) throw new Error('select one reference mode');
  if (nativeOnly) return { nativeOnly, reference: undefined };
  const reference = choices[0]?.slice('--ref='.length) ?? envReference;
  if (reference !== undefined && reference !== 'ngspice' && reference !== 'ltspice') {
    throw new Error('reference must be ngspice or ltspice');
  }
  return { nativeOnly, reference };
}

export function allRunsOk(runs: readonly SimRunResult[]): boolean {
  return runs.length > 0 && runs.every((r) => r.ok && !r.timedOut);
}

function pairAnalyses(native: readonly SimRunResult[], reference: readonly SimRunResult[]): boolean {
  const referenceSolver = reference[0]?.solver;
  const refById = new Map(reference.map((r) => [r.analysisId, r]));
  return (referenceSolver === 'ngspice' || referenceSolver === 'ltspice')
    && reference.every((r) => r.solver === referenceSolver)
    && native.length === reference.length
    && refById.size === reference.length
    && new Set(native.map((r) => r.analysisId)).size === native.length
    && native.every((r) => {
      const ref = refById.get(r.analysisId);
      return r.solver === 'native' && ref?.analysis === r.analysis && ref.analysisType === r.analysisType;
    });
}

type AccuracyCheck =
  | { kind: 'convergence-only' }
  | { kind: 'analytical-op'; variable: string; expected: number; tolPct: number }
  | { kind: 'voltage-outputs'; vars: string[]; maxDiffPct: number }
  | { kind: 'all-metrics' };

type Gate = { kind: 'verified' | 'convergence-only' | 'native-only' | 'fail'; detail: string };

// Unit-specific local floor in volts; do not reuse comparator's mixed-unit .diff.
const TRANSIENT_VOLTAGE_ABS_FLOOR_V = 100e-6;
const REQUIRED_TRAN_METRICS = ['mean', 'rms', 'final'] as const;
const isFiniteNumber = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const fail = (detail: string): Gate => ({ kind: 'fail', detail });

export function evaluateNativeGate(
  native: readonly SimRunResult[],
  reference: readonly SimRunResult[],
  comparisons: readonly SimComparison[],
  check: AccuracyCheck,
  nativeOnly: boolean,
): Gate {
  if (!allRunsOk(native) || native.some((r) => r.solver !== 'native')) return fail('native run failed, absent or wrong solver');
  if (check.kind === 'analytical-op') {
    const op = native[0];
    const plot = op?.metrics?.plots[0];
    const entry = plot?.variables[check.variable];
    if (native.length !== 1 || op?.analysisType !== 'op' || plot?.kind !== 'op' || entry?.kind !== 'op' || !isFiniteNumber(entry.final)) {
      return fail(`analytical OP: missing finite ${check.variable}`);
    }
    const absError = Math.abs(entry.final - check.expected);
    const limit = Math.abs(check.expected) * check.tolPct / 100;
    const detail = `analytical OP: ${check.variable}, abs error ${absError.toExponential(3)} V, limit ${limit.toExponential(3)} V`;
    return absError <= limit ? { kind: 'verified', detail } : fail(detail);
  }
  if (check.kind === 'convergence-only') {
    return { kind: 'convergence-only', detail: 'declared convergence-only fixture; no accuracy claim' };
  }
  if (nativeOnly) return { kind: 'native-only', detail: 'reference comparison not run' };
  if (!allRunsOk(reference)) return fail('reference failed or absent; accuracy unverified');
  if (!pairAnalyses(native, reference)) return fail('native/reference analysis sets do not match');

  // SimComparison has no reference-solver field. simulate() uses the first backend
  // as reference, and the benchmark always invokes it with [reference, 'native'].
  const byId = new Map<string, SimComparison>();
  for (const cmp of comparisons) {
    if (cmp.solver !== 'native' || !native.some((r) => r.analysisId === cmp.analysisId)) {
      return fail(`${cmp.analysisId}: comparison does not belong to this native/reference pair`);
    }
    if (byId.has(cmp.analysisId)) return fail(`${cmp.analysisId}: duplicate cross-solver comparison`);
    byId.set(cmp.analysisId, cmp);
  }
  let checked = 0;
  let worstAllowance = 0;
  let hasTranVoltageCheck = false;
  if (check.kind === 'voltage-outputs' && check.vars.length === 0) {
    return fail('voltage-outputs check requires at least one target variable');
  }
  for (const r of native) {
    const cmp = byId.get(r.analysisId);
    if (!cmp) return fail(`${r.analysisId}: no cross-solver comparison`);
    if (check.kind === 'voltage-outputs' && r.analysisType === 'tran') {
      hasTranVoltageCheck = true;
      for (const variable of check.vars) {
        for (const metric of REQUIRED_TRAN_METRICS) {
          const matches = cmp.metrics.filter((m) => m.variable === variable && m.metric === metric);
          const m = matches[0];
          if (matches.length !== 1 || !m || (m.verdict !== 'pass' && m.verdict !== 'fail')
            || !/^v\(.+\)$/i.test(variable) || !isFiniteNumber(m.ref) || !isFiniteNumber(m.other)) {
            return fail(`${r.analysisId}: missing or incomparable ${variable}.${metric}`);
          }
          const absError = Math.abs(m.other - m.ref);
          const limit = Math.max(TRANSIENT_VOLTAGE_ABS_FLOOR_V, Math.abs(m.ref) * check.maxDiffPct / 100);
          if (absError > limit) {
            return fail(`${r.analysisId}: ${variable}.${metric} error=${absError.toExponential(3)} V > ${limit.toExponential(3)} V (max(${check.maxDiffPct}% of reference, 100 µV))`);
          }
          checked++;
          worstAllowance = Math.max(worstAllowance, absError / limit);
        }
      }
    } else {
      const compared = cmp.metrics.filter((m) => m.verdict !== 'skip');
      const valid = compared.filter((m) => m.verdict === 'pass'
        && isFiniteNumber(m.ref) && isFiniteNumber(m.other) && isFiniteNumber(m.absDiff)).length;
      if (cmp.verdict !== 'pass' || valid === 0 || valid !== compared.length) {
        const score = (m: typeof compared[number]): number => {
          if (!isFiniteNumber(m.ref) || !isFiniteNumber(m.other) || !isFiniteNumber(m.absDiff)) {
            return Number.POSITIVE_INFINITY;
          }
          return isFiniteNumber(m.diff) ? Math.abs(m.diff) : Math.abs(m.absDiff);
        };
        const failed = compared
          .filter((m) => m.verdict !== 'pass' || !isFiniteNumber(m.ref) || !isFiniteNumber(m.other) || !isFiniteNumber(m.absDiff))
          .sort((a, b) => {
            const sa = score(a);
            const sb = score(b);
            return sb === sa ? 0 : sb > sa ? 1 : -1;
          });
        const worst = failed[0];
        const worstNote = worst
          ? ` | worst=${worst.variable}.${worst.metric} ref=${isFiniteNumber(worst.ref) ? worst.ref.toExponential(3) : String(worst.ref)} native=${isFiniteNumber(worst.other) ? worst.other.toExponential(3) : String(worst.other)} absDiff=${isFiniteNumber(worst.absDiff) ? worst.absDiff.toExponential(3) : String(worst.absDiff)}`
          : '';
        return fail(`${r.analysisId}: comparison ${cmp.verdict} (${valid}/${compared.length} valid passing metrics)${worstNote}`);
      }
      checked += valid;
    }
  }
  if (checked === 0) return fail('no valid comparative metrics');
  const voltageNote = hasTranVoltageCheck ? `; transient voltage error used at most ${(worstAllowance * 100).toFixed(1)}% of its allowance` : '';
  return { kind: 'verified', detail: `${checked} metrics passed${voltageNote}` };
}

export function pairedTiming(
  native: readonly SimRunResult[],
  reference: readonly SimRunResult[],
): { nativeMs: number; referenceMs: number; speedup: number } | null {
  if (!allRunsOk(native) || !allRunsOk(reference) || !pairAnalyses(native, reference)) return null;
  // Sub-millisecond analyses report 0; dropping such durations from a multi-analysis
  // sum still biases the denominator. Reject the entire pair instead.
  if ([...native, ...reference].some((r) => !isFiniteNumber(r.durationMs) || r.durationMs <= 0)) return null;
  const nativeMs = native.reduce((total, r) => total + r.durationMs, 0);
  const referenceMs = reference.reduce((total, r) => total + r.durationMs, 0);
  // Per-run durations are integer milliseconds; zero is below resolution, not evidence of infinite speed.
  if (!(nativeMs > 0 && referenceMs > 0 && Number.isFinite(nativeMs) && Number.isFinite(referenceMs))) return null;
  return { nativeMs, referenceMs, speedup: referenceMs / nativeMs };
}
