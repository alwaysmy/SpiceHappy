#!/usr/bin/env npx tsx
import { fileURLToPath } from 'node:url';
/**
 * bench-native.ts —— 原生引擎收敛性 / 精度 / 耗时回归基准脚本。
 *
 * 自动读取 `examples/regression/*.net`（44 个覆盖线性/非线性/多级/反馈/开关电源/斩波器/LED 驱动/稀疏矩阵的电路）
 * 与本机可用外部参考求解器（优先 ngspice，其次 LTspice）交叉比对，并校验 LHS 正态蒙特卡洛。
 * 退出码：0 全部所需门禁通过；1 未通过；2 未配置/找不到必需的参考求解器。
 * --native-only 单独执行收敛性/解析参考 smoke，不宣称交叉精度通过。
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { loadConfig, isSolverEnabled } from '../src/config.js';
import { evaluateNativeGate, pairedTiming, parseBenchMode, type ReferenceSolver } from './bench-native-gates.js';
import { SOLVERS } from '../src/solvers/registry.js';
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
]);

// The two ideal-circuit OP fixtures use exact analytic references: external engines
// can drift on parallel ideal inductors or reject the 0 Ω jumper.
const ANALYTICAL_OP_CHECKS: Record<string, { variable: string; expected: number; tolPct: number }> = {
  '22_neg_parallel_inductor_loop_op.net': { variable: 'v(out)', expected: 2.5, tolPct: 0.05 },
  '23_neg_zero_ohm_jumper_op.net': { variable: 'v(mid)', expected: 2.5, tolPct: 0.05 },
};

/**
 * 硬开关电力电子电路（Buck / Boost / LED 驱动 / 互补 PWM 斩波器）：
 * 硬开关节点的单步尖峰（v(sw).max / v(snub_c).max）受固定步长与自适应步长相位差影响，
 * 因此按下列电路的容差门禁检查每个输出节点的 mean/rms/final（以 V 比较，绝对下限 100 µV）。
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

async function detectReferenceSolver(
  config: Awaited<ReturnType<typeof loadConfig>>,
  requested: ReferenceSolver | undefined,
): Promise<ReferenceSolver | null> {
  const order: readonly ReferenceSolver[] = requested ? [requested] : ['ngspice', 'ltspice'];
  for (const id of order) {
    if (!isSolverEnabled(id, config)) {
      console.error(`Reference ${id}: disabled`);
      continue;
    }
    try {
      const info = await SOLVERS[id].detect(config);
      if (info.available && info.exePath) return id;
      console.error(`Reference ${id}: unavailable${info.problems.length ? ': ' + info.problems.join('; ') : ''}`);
    } catch (err) {
      console.error(`Reference ${id}: detection failed: ${(err as Error).message}`);
    }
  }
  return null;
}

async function main(): Promise<void> {
  const mode = parseBenchMode(process.argv.slice(2), process.env['BENCH_REF']);
  const config = await loadConfig();
  const refSolver = mode.nativeOnly ? null : await detectReferenceSolver(config, mode.reference);
  if (!refSolver && !mode.nativeOnly) {
    console.error('Required reference unavailable; comparison benchmark not run. Use --native-only for a native smoke test.');
    process.exitCode = 2;
    return;
  }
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
  let timedPairs = 0;
  let verified = 0;
  let convergenceOnly = 0;
  let nativeOnly = 0;

  for (const file of files) {
    const fullPath = path.join(REGRESSION_DIR, file);
    const solvers = refSolver ? [refSolver, 'native' as const] : (['native' as const]);
    let circuitInput: { kind: 'netlist-path'; path: string } | { kind: 'netlist-text'; text: string; name: string } = {
      kind: 'netlist-path',
      path: fullPath,
    };
    if (refSolver === 'ltspice') {
      // 1) Disable LTspice lossy .raw waveform compression (default plotwinsize=300)
      //    so transient statistics (mean/rms/min/max) compare against uncompressed samples.
      // 2) LTspice 24.1.3 parser bug: uppercase `UIC` on `.tran` is rejected with
      //    "Expected end of line here.", while lowercase `uic` succeeds.
      let injected = readFileSync(fullPath, 'utf8').replace(
        /^(\s*\.tran\b[^\r\n]*)\bUIC\b/gm,
        '$1uic',
      );
      if (!/plotwinsize\s*=\s*0/i.test(injected)) {
        injected = /^\s*\.end\b/im.test(injected)
          ? injected.replace(/^(\s*\.end\b)/im, '.options plotwinsize=0\n$1')
          : `${injected.trimEnd()}\n.options plotwinsize=0\n.end\n`;
      }
      circuitInput = { kind: 'netlist-text', text: injected, name: file };
    }
    const res = await simulate({ circuit: circuitInput, solvers }, { config });

    const natRuns = res.runs.filter((r) => r.solver === 'native');
    const refRuns = refSolver ? res.runs.filter((r) => r.solver === refSolver) : [];
    const analytical = ANALYTICAL_OP_CHECKS[file];
    const outputs = SWITCHING_OUTPUT_CHECKS[file];
    const gate = evaluateNativeGate(natRuns, refRuns, res.comparisons ?? [], analytical
      ? { kind: 'analytical-op', ...analytical }
      : CONVERGENCE_ONLY_FILES.has(file)
        ? { kind: 'convergence-only' }
        : outputs ? { kind: 'voltage-outputs', ...outputs } : { kind: 'all-metrics' },
    mode.nativeOnly);
    const timing = gate.kind === 'verified' && !analytical ? pairedTiming(natRuns, refRuns) : null;
    if (timing) {
      timedPairs++;
      totalNatMs += timing.nativeMs;
      totalRefMs += timing.referenceMs;
    }
    if (gate.kind === 'fail') failures++;
    else if (gate.kind === 'verified') verified++;
    else if (gate.kind === 'convergence-only') convergenceOnly++;
    else nativeOnly++;

    const label = { fail: 'FAIL', verified: 'PASS', 'convergence-only': 'CONV-ONLY', 'native-only': 'NATIVE-ONLY' }[gate.kind];
    const runStatus = (runs: typeof natRuns) => `${runs.filter((r) => r.ok && !r.timedOut).length}/${runs.length}`;
    const speed = timing ? `${timing.nativeMs}ms vs ${timing.referenceMs}ms (${timing.speedup.toFixed(2)}x)` : 'n/a';
    console.log(`${label} | ${file.padEnd(36)} | native=${runStatus(natRuns)}`
      + (refSolver ? ` | ${refSolver}=${runStatus(refRuns)} | paired speed=${speed}` : '')
      + ` | ${gate.detail}`);
    for (const r of [...natRuns, ...refRuns]) {
      if (!r.ok || r.timedOut) console.error(`       ${r.solver} ${r.analysisId} error: ${r.error ?? 'unknown failure'}`);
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
  console.log(`Circuits: ${verified} accuracy-verified, ${convergenceOnly} convergence-only, ${nativeOnly} native-only, ${failures - Number(!mcOk)} failed.`);
  if (refSolver && timedPairs > 0) {
    console.log(`Matched timings (${timedPairs}/${files.length} circuits, verified with nonzero measurements): native=${totalNatMs}ms vs ${refSolver}=${totalRefMs}ms (${(totalRefMs / totalNatMs).toFixed(2)}x)`);
  } else {
    console.log('Matched timings: n/a');
  }
  if (failures > 0) {
    console.error(`❌ Native regression failed (${failures} failure(s))`);
    process.exitCode = 1;
  } else if (mode.nativeOnly) {
    console.log('✅ Native-only smoke passed; external accuracy and comparative speed were not verified');
  } else {
    console.log('✅ Native regression benchmark passed (only explicitly declared convergence-only cases exempt from accuracy)');
  }
}

try {
  await main();
} catch (error) {
  console.error(`bench-native: ${(error as Error).message}`);
  process.exitCode = 2;
}
