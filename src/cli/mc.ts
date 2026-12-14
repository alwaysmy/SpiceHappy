import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { loadNativeBackend } from '../core/native/backend.js';
import { runMonteCarlo, type McDistribution, type McMeasureMode, type McSampling, type McVariation } from '../core/native/montecarlo.js';

export interface McCliOptions {
  mc: string;
  analysis?: string;
  runs?: string;
  seed?: string;
  sampling?: string;
  distribution?: string;
  measure?: string;
  spec?: string;
  json?: boolean;
}

function parseVariations(spec: string, defaultDistribution: McDistribution): McVariation[] {
  const out: McVariation[] = [];
  for (const part of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
    const bits = part.split(':').map((s) => s.trim());
    if (bits.length < 2) throw new Error(`--mc entry '${part}' must be <element>:<tolerance>[:uniform|normal]`);
    const tolerance = Number(bits[1]);
    if (!Number.isFinite(tolerance) || tolerance < 0) throw new Error(`--mc entry '${part}': tolerance must be >= 0`);
    const dist = (bits[2] ?? defaultDistribution).toLowerCase();
    if (dist !== 'uniform' && dist !== 'normal') throw new Error(`--mc entry '${part}': unknown distribution '${dist}'`);
    out.push({ element: bits[0]!.toUpperCase(), tolerance, distribution: dist });
  }
  if (out.length === 0) throw new Error('--mc needs at least one <element>:<tolerance> entry');
  return out;
}

function parseMeasure(spec: string): { node: string; mode: McMeasureMode } {
  const bits = spec.split(':').map((s) => s.trim()).filter(Boolean);
  if (bits.length !== 2) throw new Error(`--measure must be <node>:<mode>, got '${spec}'`);
  const modes: McMeasureMode[] = [
    'final', 'max', 'min', 'mean', 'rms', 'riseTime1090',
    'bw3dB', 'peakGainDb', 'dcGainDb', 'unityGainFreq', 'phaseAtBw',
  ];
  if (!(modes as string[]).includes(bits[1]!)) throw new Error(`--measure mode '${bits[1]}'; expected one of ${modes.join(', ')}`);
  return { node: bits[0]!, mode: bits[1] as McMeasureMode };
}

function parseSpec(spec: string | undefined): { min?: number; max?: number } | undefined {
  if (!spec) return undefined;
  const bits = spec.split(':');
  if (bits.length !== 2) throw new Error(`--spec must be <min>:<max> (either side may be empty), got '${spec}'`);
  const out: { min?: number; max?: number } = {};
  if (bits[0]!.trim()) {
    const v = Number(bits[0]);
    if (!Number.isFinite(v)) throw new Error(`--spec min '${bits[0]}' is not a number`);
    out.min = v;
  }
  if (bits[1]!.trim()) {
    const v = Number(bits[1]);
    if (!Number.isFinite(v)) throw new Error(`--spec max '${bits[1]}' is not a number`);
    out.max = v;
  }
  if (out.min === undefined && out.max === undefined) throw new Error('--spec needs at least one bound');
  return out;
}

export async function mcCommand(netlist: string, opts: McCliOptions): Promise<void> {
  const text = await readFile(netlist, 'utf8');
  const runs = opts.runs !== undefined ? Number(opts.runs) : 100;
  if (!Number.isInteger(runs) || runs < 1) throw new Error(`--runs must be a positive integer, got ${opts.runs}`);
  const seed = opts.seed !== undefined ? Number(opts.seed) : 1;
  if (!Number.isFinite(seed)) throw new Error(`--seed must be a number, got ${opts.seed}`);
  const sampling = (opts.sampling ?? 'mc').toLowerCase();
  if (sampling !== 'mc' && sampling !== 'lhs') throw new Error(`--sampling must be mc or lhs, got ${opts.sampling}`);
  const distribution = (opts.distribution ?? 'uniform').toLowerCase();
  if (distribution !== 'uniform' && distribution !== 'normal') {
    throw new Error(`--distribution must be uniform or normal, got ${opts.distribution}`);
  }

  const variations = parseVariations(opts.mc, distribution);
  const measure = parseMeasure(opts.measure ?? 'out:final');
  const spec = parseSpec(opts.spec);
  const backend = await loadNativeBackend();
  try {
    const result = runMonteCarlo({
      netlist: text,
      analysis: opts.analysis ?? '.op',
      variations,
      runs,
      seed,
      sampling: sampling as McSampling,
      measure,
      ...(spec ? { spec } : {}),
      nativeOptions: { ...backend.options, baseDir: dirname(resolve(netlist)) },
    });

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const s = result.stats;
      console.log(`monte carlo: ${result.completed}/${result.runs} samples in ${result.durationMs} ms (seed ${result.seed}, ${result.sampling})`);
      console.log(`variations: ${result.variations.map((v) => `${v.element} ±${(v.tolerance * 100).toFixed(3)}% ${v.distribution ?? 'uniform'}`).join(', ')}`);
      console.log(`measure: ${result.measure.node}:${result.measure.mode}`);
      console.log(`  mean=${s.mean.toPrecision(7)} std=${s.std.toPrecision(6)} min=${s.min.toPrecision(7)} max=${s.max.toPrecision(7)}`);
      console.log(`  p1=${s.p1.toPrecision(7)} p5=${s.p5.toPrecision(7)} p50=${s.p50.toPrecision(7)} p95=${s.p95.toPrecision(7)} p99=${s.p99.toPrecision(7)}`);
      if (s.yield !== undefined) console.log(`  yield=${(s.yield * 100).toFixed(2)}% (${spec?.min ?? '-inf'} .. ${spec?.max ?? '+inf'})`);
      for (const w of [...result.warnings, ...(backend.warning ? [backend.warning] : [])]) console.log(`  ! ${w}`);
    }
  } finally {
    backend.dispose();
  }
}
