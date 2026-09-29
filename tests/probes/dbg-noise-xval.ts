// dbg-noise-xval.ts — show noise metrics from both solvers side by side
import { readFileSync } from 'node:fs';
import { parseRaw } from '../../src/core/raw/parse.js';
import { extractMetrics } from '../../src/core/validate/metrics.js';

for (const [name, f] of [
  ['ltspice', 'C:/Users/dell/AppData/Local/Temp/noise_xval/rc_noise.raw'],
  ['ngspice', 'C:/Users/dell/AppData/Local/Temp/noise_xval/rc_noise_ng.raw'],
] as const) {
  const m = extractMetrics(parseRaw(readFileSync(f)));
  const noise = m.plots.find((p) => p.kind === 'noise');
  console.log(name, JSON.stringify(noise?.variables, null, 1));
}
