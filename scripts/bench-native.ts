#!/usr/bin/env npx tsx
import { fileURLToPath } from 'node:url';
/**
 * bench-native.ts —— 原生引擎收敛性 / 精度 / 耗时回归基准脚本。
 *
 * 自动读取 `examples/regression/*.net`（44 个覆盖线性/非线性/多级/反馈/开关电源/斩波器/LED 驱动/稀疏矩阵的电路）
 * 与本机可用外部参考求解器（优先 ltspice，其次 ngspice）交叉比对，并校验 LHS 正态蒙特卡洛。
 * 任一必过用例失败或精度超差返回退出码 1（可直接接入 CI）。
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { loadConfig, isSolverEnabled } from '../src/config.js';
import { SOLVERS } from '../src/solvers/registry.js';
import type { SolverId } from '../src/solvers/types.js';
import { simulate } from '../src/core/sim/execute.js';
import { runMonteCarlo } from '../src/core/native/montecarlo.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REGRESSION_DIR = path.join(ROOT, 'examples', 'regression');

/**
 * 含浮地 AC 节点（共模偏置取决于求解器）或强滞回切换边缘（步长相位敏感）的电路，
 * 硬要求是原生引擎稳定收敛。
 */
const CONVERGENCE_ONLY_FILES = new Set([
  '08_diode_bridge_rectifier_tran.net',
  '09_bjt_schmitt_trigger_tran.net',
  // ngspice-39 drifts to 4.35V on parallel ideal inductor DC loops while LTspice & native
  // both match the exact 2.500V analytical solution (verified via ANALYTICAL_OP_CHECKS below).
  '22_neg_parallel_inductor_loop_op.net',
  // ngspice on Windows drifts to 2.56V & LTspice exits 1 on R=0 jumper, while native matches exact 2.500V.
  '23_neg_zero_ohm_jumper_op.net',
]);

const ANALYTICAL_OP_CHECKS: Record<string, { variable: string; expected: number; tolPct: number }> = {
  '22_neg_parallel_inductor_loop_op.net': { variable: 'v(out)', expected: 2.5, tolPct: 0.05 },
  '23_neg_zero_ohm_jumper_op.net': { variable: 'v(mid)', expected: 2.5, tolPct: 0.05 },
};

/**
 * 硬开关电力电子电路（Buck / Boost / LED 驱动 / 互补 PWM 斩波器）：
 * 硬开关节点的单步尖峰（v(sw).max / v(snub_c).max）受固定步长与自适应步长相位差影响，
 * 因此对稳态输出节点（keyVars）执行严格的 < 2% 精度硬门禁，同时要求 100% 收敛。
 */
const SWITCHING_OUTPUT_CHECKS: Record<string, { vars: string[]; maxDiffPct: number }> = {
  '11_buck_chopper_tran.net': { vars: ['v(out)'], maxDiffPct: 2.0 },
  '12_boost_converter_tran.net': { vars: ['v(out)'], maxDiffPct: 2.0 },
  '13_led_buck_driver_tran.net': { vars: ['v(led_k)', 'v(led1)', 'v(led2)'], maxDiffPct: 2.0 },
  '14_pwm_chopper_lc_filter_tran.net': { vars: ['v(out)'], maxDiffPct: 2.0 },
  '15_switched_cap_integrator_tran.net': { vars: ['v(out)'], maxDiffPct: 2.0 },
  '16_switching_lia_demod_tran.net': { vars: ['v(out)'], maxDiffPct: 2.0 },
  '17_chopper_stabilized_amp_tran.net': { vars: ['v(out)'], maxDiffPct: 2.0 },
  '18_stiff_bjt_latch_converge_dc_tran.net': { vars: ['v(c1)', 'v(c2)'], maxDiffPct: 5.0 },
  '19_hard_edge_1ns_buck_killer_tran.net': { vars: ['v(out)'], maxDiffPct: 2.0 },
  '21_neg_floating_cap_divider_tran.net': { vars: ['v(mid)'], maxDiffPct: 1.0 },
  '24_neg_inline_cap_ic_tran.net': { vars: ['v(out)'], maxDiffPct: 1.0 },
  '25_neg_inline_inductor_ic_tran.net': { vars: ['v(out)'], maxDiffPct: 1.0 },
  '26_neg_zero_tr_tf_pulse_tran.net': { vars: ['v(out)'], maxDiffPct: 1.0 },
  '28_neg_unparen_waveforms_tran.net': { vars: ['v(out1)', 'v(out2)'], maxDiffPct: 1.0 },
  // 31/32 输出节点门禁说明：LTspice 24.x 默认开启 .raw 波形压缩（plotwinsize），会丢弃理想 PULSE/SIN
  // 源 v(in) 与直流偏置节点 v(b1)/v(b2) 的平坦段采样，导致梯形积分统计出现 0.69%–3.68% 压缩偏移
  // （实测 31: v(in).mean 差 3.68%；32: v(b1)/v(b2)/v(in).rms 差 0.69%–0.75%）。
  // Native 与 ngspice 在这两个电路上全节点一致（<= 0.01%），因此对 LTspice 仅门禁物理输出节点 v(d)/v(out)。
  '31_real_1n4148_recovery.net': { vars: ['v(d)'], maxDiffPct: 2.0 },
  '32_real_classab_npn_pnp.net': { vars: ['v(out)'], maxDiffPct: 1.5 },
  '33_real_cmos_inverter_wl.net': { vars: ['v(out)'], maxDiffPct: 0.5 },
  '35_max44246_dual_opamp.net': { vars: ['v(outa)', 'v(outb)'], maxDiffPct: 0.5 },
};

async function detectReferenceSolver(): Promise<SolverId | null> {
  const config = await loadConfig();
  const argRef = process.argv.find((a) => a.startsWith('--ref='))?.slice('--ref='.length) ?? process.env['BENCH_REF'];
  const order: ReadonlyArray<'ltspice' | 'ngspice'> =
    argRef === 'ltspice'
      ? ['ltspice']
      : argRef === 'ngspice'
        ? ['ngspice']
        : ['ngspice', 'ltspice'];
  for (const id of order) {
    if (!isSolverEnabled(id, config)) continue;
    const info = await SOLVERS[id].detect(config);
    if (info.available && info.exePath) return id;
  }
  return null;
}

async function main(): Promise<void> {
  const config = await loadConfig();
  const refSolver = await detectReferenceSolver();
  const files = readdirSync(REGRESSION_DIR)
    .filter((f) => f.endsWith('.net'))
    .sort();

  if (files.length === 0) {
    console.error(`❌ no regression netlists found in ${REGRESSION_DIR}`);
    process.exit(1);
  }

  console.log(`Native regression benchmark (${files.length} circuits, reference: ${refSolver ?? 'none — native-only'})`);
  console.log('----------------------------------------------------------------------------------------');

  let failures = 0;
  let totalNatMs = 0;
  let totalRefMs = 0;

  for (const file of files) {
    const fullPath = path.join(REGRESSION_DIR, file);
    const solvers = refSolver ? [refSolver, 'native' as const] : (['native' as const]);
    let circuitInput: { kind: 'netlist-path'; path: string } | { kind: 'netlist-text'; text: string; name: string } = {
      kind: 'netlist-path',
      path: fullPath,
    };
    if (refSolver === 'ltspice') {
      // Disable LTspice lossy .raw waveform compression (default plotwinsize=300)
      // so transient statistics (mean/rms/min/max) compare against uncompressed samples.
      const rawText = readFileSync(fullPath, 'utf8');
      if (!/plotwinsize\s*=\s*0/i.test(rawText)) {
        const injected = /^\s*\.end\b/im.test(rawText)
          ? rawText.replace(/^(\s*\.end\b)/im, '.options plotwinsize=0\n$1')
          : `${rawText.trimEnd()}\n.options plotwinsize=0\n.end\n`;
        circuitInput = { kind: 'netlist-text', text: injected, name: file };
      }
    }
    const res = await simulate({ circuit: circuitInput, solvers }, { config });

    const natRuns = res.runs.filter((r) => r.solver === 'native');
    const refRuns = refSolver ? res.runs.filter((r) => r.solver === refSolver) : [];
    const natOk = natRuns.length > 0 && natRuns.every((r) => r.ok);
    const natMs = natRuns.reduce((s, r) => s + r.durationMs, 0);
    const refMs = refRuns.reduce((s, r) => s + r.durationMs, 0);
    totalNatMs += natMs;
    totalRefMs += refMs;

    const swCheck = SWITCHING_OUTPUT_CHECKS[file];
    const convOnly = CONVERGENCE_ONLY_FILES.has(file);
    let cmpOk = true;
    let cmpTag: string = res.comparisonVerdict;
    let maxSwDiff = 0;

    const anaCheck = ANALYTICAL_OP_CHECKS[file];
    if (anaCheck && natOk) {
      const plot = natRuns[0]?.metrics?.plots?.[0];
      const vEntry = plot?.variables?.[anaCheck.variable];
      const actual = vEntry?.final ?? vEntry?.mean;
      const errPct = actual !== undefined ? (Math.abs(actual - anaCheck.expected) / Math.abs(anaCheck.expected)) * 100 : 100;
      if (errPct > anaCheck.tolPct) {
        cmpOk = false;
        cmpTag = `fail(ana=${actual?.toFixed(4)}!=2.5)`;
      } else {
        cmpTag = `pass(ana=${actual?.toFixed(4)}V,err=${errPct.toFixed(4)}%)`;
      }
    } else if (refSolver) {
      const refOk = refRuns.length > 0 && refRuns.every((r) => r.ok);
      if (!refOk) {
        // External reference solver itself failed (e.g., LTspice exit=1 on synthetic edge case)
        // while native succeeded — do not penalize native for a reference-solver failure.
        cmpOk = true;
        cmpTag = `ref-fail(native-pass)`;
      } else if (convOnly) {
        cmpTag = `${res.comparisonVerdict}(conv)`;
      } else if (swCheck) {
        const keyMetrics = (res.comparisons ?? []).flatMap((c) =>
          c.metrics.filter(
            (m) =>
              swCheck.vars.includes(m.variable) &&
              (m.metric === 'mean' || m.metric === 'rms' || m.metric === 'final'),
          ),
        );
        maxSwDiff = keyMetrics.reduce((mx, m) => Math.max(mx, m.diff), 0);
        cmpOk = keyMetrics.length > 0 && maxSwDiff <= swCheck.maxDiffPct;
        cmpTag = cmpOk ? `pass(out<=${maxSwDiff.toFixed(2)}%)` : `fail(out=${maxSwDiff.toFixed(2)}%)`;
      } else {
        cmpOk = res.comparisonVerdict === 'pass';
      }
    }

    const passed = natOk && cmpOk;
    if (!passed) failures++;

    const speedup = refSolver && natMs > 0 ? `${(refMs / natMs).toFixed(2)}x` : refSolver ? '>10x' : '-';
    console.log(
      `${passed ? 'PASS' : 'FAIL'} | ${file.padEnd(36)} | native=${String(natMs).padStart(4)}ms` +
        (refSolver ? ` | ${refSolver}=${String(refMs).padStart(4)}ms | ${speedup.padStart(6)} | cmp=${cmpTag}` : ''),
    );
    if (!natOk) {
      for (const r of natRuns.filter((x) => !x.ok)) {
        console.error(`       native ${r.analysisId} error: ${r.error}`);
      }
    }
    if (!cmpOk) {
      for (const cmp of res.comparisons ?? []) {
        const bad = cmp.metrics.filter((m) => m.verdict === 'fail');
        for (const m of bad.slice(0, 3)) {
          console.error(`       ${cmp.analysisId} ${m.variable}.${m.metric}: diff=${m.diff.toFixed(2)}% (abs=${m.absDiff.toExponential(2)})`);
        }
      }
    }
  }

  // Native LHS normal Monte Carlo regression
  const mcNet = 'V1 in 0 5\nR1 in out 1k\nR2 out 0 2k\n.op\n.end\n';
  const t0 = performance.now();
  const mcNorm = runMonteCarlo({
    netlist: mcNet,
    analysis: '.op',
    variations: [
      { element: 'R1', tolerance: 0.05, distribution: 'normal' },
      { element: 'R2', tolerance: 0.05, distribution: 'normal' },
    ],
    runs: 200,
    seed: 42,
    sampling: 'lhs',
    measure: { node: 'v(out)', mode: 'final' },
    spec: { min: 3.2, max: 3.46 },
  });
  const mcMs = performance.now() - t0;
  const mcOk = mcNorm.completed === 200 && Math.abs(mcNorm.stats.mean - 10 / 3) < 0.01 && mcNorm.stats.std > 0.01;
  if (!mcOk) failures++;
  console.log(
    `${mcOk ? 'PASS' : 'FAIL'} | ${'Native LHS Normal MC (200 runs)'.padEnd(36)} | time=${mcMs.toFixed(1)}ms | mean=${mcNorm.stats.mean.toFixed(4)} std=${mcNorm.stats.std.toFixed(4)}`,
  );

  console.log('----------------------------------------------------------------------------------------');
  if (refSolver && totalNatMs > 0) {
    console.log(`Total: native=${totalNatMs}ms vs ${refSolver}=${totalRefMs}ms (overall ${(totalRefMs / totalNatMs).toFixed(2)}x)`);
  }
  if (failures > 0) {
    console.error(`❌ Native regression benchmark failed (${failures} failure(s))`);
    process.exit(1);
  }
  console.log('✅ Native regression benchmark passed');
}

await main();
