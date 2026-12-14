#!/usr/bin/env npx tsx
/**
 * bench-sparse-nonlinear.ts — Real-world sparse nonlinear benchmark (N > 128)
 * Compares Native engine (sparse KLU WASM) vs ngspice-46 vs LTspice 24.1.3
 * on a 100-stage CMOS inverter chain (N=202, 200 MOSFETs) and a 150-node diode ladder.
 */
import { performance } from 'node:perf_hooks';
import { simulate } from '../src/core/sim/execute.js';
import { loadConfig } from '../src/config.js';

function buildCmosChainNetlist(stages: number): string {
  const lines = [
    `* ${stages}-stage CMOS inverter chain (N>${stages}, ${stages * 2} MOSFETs)`,
    'Vdd vdd 0 3.3',
    'Vin n0 0 PULSE(0 3.3 10n 2n 2n 40n 100n)',
    '.model NMOS1 NMOS (VTO=0.7 KP=200u LAMBDA=0.02)',
    '.model PMOS1 PMOS (VTO=-0.7 KP=100u LAMBDA=0.02)',
  ];
  for (let i = 0; i < stages; i++) {
    const inp = `n${i}`;
    const out = `n${i + 1}`;
    lines.push(`Mn${i} ${out} ${inp} 0 0 NMOS1 W=10u L=1u`);
    lines.push(`Mp${i} ${out} ${inp} vdd vdd PMOS1 W=20u L=1u`);
    lines.push(`C${i} ${out} 0 50f`);
  }
  lines.push('.tran 0.5n 200n');
  lines.push('.end');
  return lines.join('\n');
}

function buildDiodeLadderNetlist(stages: number): string {
  const lines = [
    `* ${stages}-stage Diode-clamped RC ladder (N=${stages + 2})`,
    'Vin n0 0 PULSE(0 5 1u 100n 100n 5u 10u)',
    'Vclamp vref 0 2.5',
    '.model D1 D (IS=1e-14 N=1.05 CJO=5p)',
  ];
  for (let i = 0; i < stages; i++) {
    lines.push(`R${i} n${i} n${i + 1} 1k`);
    lines.push(`C${i} n${i + 1} 0 100p`);
    lines.push(`D${i} n${i + 1} vref D1`);
  }
  lines.push('.tran 100n 20u');
  lines.push('.end');
  return lines.join('\n');
}

async function runOne(label: string, netlist: string, probe: string) {
  const cfg = loadConfig();
  console.log(`\n=== ${label} ===`);
  for (const solver of ['native', 'ngspice', 'ltspice'] as const) {
    const t0 = performance.now();
    try {
      const res = await simulate({ circuit: { kind: 'netlist-text', text: netlist }, solvers: [solver] }, cfg);
      const dt = performance.now() - t0;
      const run = res.runs[0];
      const plot = run?.metrics?.plots?.[0];
      const v = plot?.variables?.[probe];
      console.log(
        `  ${solver.padEnd(8)}: ${dt.toFixed(1).padStart(7)} ms | ok=${run?.ok} | ${probe}.mean=${v?.mean?.toFixed(5) ?? 'n/a'} final=${v?.final?.toFixed(5) ?? 'n/a'}${run?.error ? ` | err=${run.error}` : ''}`,
      );
    } catch (e) {
      console.log(`  ${solver.padEnd(8)}: ERROR ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

async function main() {
  // 140 stages -> 142 nodes (>128 dense threshold -> forces sparse KLU WASM!) + 280 MOSFETs
  await runOne('140-stage CMOS Inverter Chain (N=142, 280 MOSFETs)', buildCmosChainNetlist(140), 'v(n140)');
  // 150 stages -> 152 nodes (>128 dense threshold) + 150 Diodes with Cjo
  await runOne('150-stage Diode-Clamped RC Ladder (N=152, 150 Diodes)', buildDiodeLadderNetlist(150), 'v(n150)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
