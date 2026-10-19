/**
 * Native backend benchmark (WASM sparse solver vs dense fallback).
 *
 * Usage: npx tsx scripts/bench-native.ts [nodes...]
 * Default: 100 400 1000
 */
import { simulate } from '../src/core/sim/execute.js';
import { DenseComplexSolver, DenseSolver } from '../src/core/sim/sparse-solver.js';

function ladder(n: number): string {
  const lines = ['* rc ladder', 'V1 in 0 1'];
  let prev = 'in';
  for (let i = 1; i <= n; i++) {
    const node = `n${i}`;
    lines.push(`R${i} ${prev} ${node} 1k`);
    lines.push(`C${i} ${node} 0 1u`);
    prev = node;
  }
  lines.push('.op');
  lines.push('.ac dec 10 1 1meg');
  lines.push('.end');
  return `${lines.join('\n')}\n`;
}

const nodes = process.argv.slice(2).map((v) => Number(v)).filter((v) => Number.isFinite(v) && v > 0);
const sizes = nodes.length > 0 ? nodes : [100, 400, 1000];

for (const n of sizes) {
  const text = ladder(n);

  const dense = await simulate(
    { circuit: { kind: 'netlist-text', name: `ladder${n}.cir`, text }, solvers: ['native'] },
    { nativeOptions: { createRealSolver: () => new DenseSolver(), createComplexSolver: () => new DenseComplexSolver() } },
  );
  const wasm = await simulate({ circuit: { kind: 'netlist-text', name: `ladder${n}.cir`, text }, solvers: ['native'] });

  const fmt = (r: typeof dense): string =>
    r.runs.map((run) => `${run.analysisId}=${run.durationMs}ms${run.ok ? '' : '!(FAIL)'}`).join(' ');
  console.log(`n=${String(n).padEnd(5)} dense: ${fmt(dense)}`);
  console.log(`n=${String(n).padEnd(5)} wasm : ${fmt(wasm)}`);
  for (const r of [dense, wasm]) {
    if (r.status !== 'ok') console.log(r.runs.map((x) => x.error ?? '').join('\n'));
  }

  const tranText = text.replace('.op\n', '.tran 1u 1ms\n').replace('.ac dec 10 1 1meg\n', '');
  const tran = await simulate({ circuit: { kind: 'netlist-text', name: `ladder${n}.cir`, text: tranText }, solvers: ['native'] });
  console.log(`n=${String(n).padEnd(5)} tran : ${fmt(tran)}`);
  if (tran.status !== 'ok') console.log(tran.runs.map((x) => x.error ?? '').join('\n'));
}
