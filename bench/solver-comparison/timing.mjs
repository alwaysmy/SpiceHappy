// Shared statistics for the runner, report and showcase. Preserve failed attempts in rawRuns,
// never feed their latency into a successful-run percentile. Required for older datasets too.
const usableMs = (value) => Number.isFinite(value) && value >= 0;

export function timingStats(samples) {
  const sorted = samples.filter(usableMs).sort((a, b) => a - b);
  const upper = Math.floor(sorted.length / 2);
  const middle = sorted[upper];
  return {
    medianMs: middle === undefined ? null : (sorted.length % 2 ? middle : (sorted[upper - 1] + middle) / 2),
    minMs: sorted[0] ?? null,
    sampleCount: sorted.length,
  };
}

export function summarizeSpeed(data) {
  const raw = new Map();
  for (const r of data.rawRuns ?? []) {
    const key = JSON.stringify([r.circuit, r.solver]);
    if (!raw.has(key)) raw.set(key, []);
    raw.get(key).push(r);
  }
  return (data.speed ?? []).map((row) => {
    const attempts = Number.isInteger(row.attempts) ? row.attempts : row.samples?.length ?? 0;
    const outcomes = row.layer === 'end-to-end' ? raw.get(JSON.stringify([row.circuit, row.solver])) : undefined;
    let samples = [];
    if (outcomes
      && outcomes.length === attempts
      && new Set(outcomes.map((o) => o.index)).size === attempts
      && outcomes.filter((o) => o.ok === true).length === row.okRuns) {
      samples = outcomes.filter((o) => o.ok === true).map((o) => o.ms);
    } else if (!outcomes && (row.successfulSamplesOnly === true || row.okRuns === attempts)) {
      // Legacy primary timings lacking raw outcomes are trustworthy only when all attempts succeeded.
      // The engine rows already use null for each failed attempt.
      samples = row.samples ?? [];
    } else if (row.layer === 'engine') {
      samples = row.samples ?? [];
    }
    const stats = timingStats(samples);
    // Missing sample accounting must not manufacture usable timings from inconsistent metadata.
    if (stats.sampleCount !== row.okRuns) return { ...row, ...timingStats([]) };
    return { ...row, ...stats };
  });
}

/** Comparable aggregate means every active solver completed all attempts on the same circuit/analysis. */
export function commonSpeedRows(rows, solvers) {
  if (solvers.length === 0) return [];
  const groups = new Map();
  for (const r of rows) {
    if (r.layer !== 'end-to-end' || !solvers.includes(r.solver)) continue;
    const key = JSON.stringify([r.circuit, r.analysis]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  return Array.from(groups.values()).flatMap((group) =>
    group.length === solvers.length && new Set(group.map((row) => row.solver)).size === solvers.length
      && group.every((row) => row.attempts > 0 && row.sampleCount === row.attempts) ? group : [],
  );
}
