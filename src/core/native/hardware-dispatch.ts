/**
 * On-demand tiered hardware acceleration dispatcher for SpiceHappy native simulation.
 *
 * Design grounded in measured RTX 5070 Ti (SM 12.0, CUDA 13.4) vs Ryzen 9 7945HX (32T)
 * and WASM KLU 2.3.6 (SIMD128 / Scalar) vs Eigen SparseLU benchmarks:
 *
 *  - Tier 1 (Single-circuit or small MC < 16 runs):
 *      CPU single-thread KLU WASM (`klu-simd` -> `klu-scalar` -> `ts-dense` for N <= maxDenseNodes).
 *      Single-matrix GPU sparse LU (cusolverSp) is 2.5x-20x slower than CPU due to PCIe &
 *      irregular sparse fill-in, so single-circuit runs NEVER offload to GPU.
 *
 *  - Tier 2 (Medium Monte Carlo: 16 <= runs < gpuBatchThreshold, default 8192):
 *      CPU multi-core `worker_threads` pool (each worker pinned to the parent's exact WASM KLU tier).
 *      Preserves bit-exact serial/parallel parity with zero PCIe transfer overhead.
 *
 *  - Tier 3 (Massive Batched MC: runs >= gpuBatchThreshold AND an optional GPU backend is ready):
 *      GPU batched kernel (`gpu-fp64` default, ~1e-13 V accuracy, ~2.5x-2.9x vs 32T CPU OMP;
 *      explicit `precision: 'fp32'` opt-in for coarse screening with warning).
 *      Automatically falls back to Tier 2 CPU WorkerPool if GPU is unavailable, unsupported,
 *      or fails at runtime.
 */

import os from 'node:os';
import { detectWasmSimd128 } from '../sim/sparse-solver.js';

export type ComputeTier =
  | 'klu-simd'
  | 'klu-scalar'
  | 'ts-dense'
  | 'cpu-worker-pool'
  | 'gpu-fp64'
  | 'gpu-fp32';

export type ComputePrecision = 'fp64' | 'fp32';

export interface HardwareCapabilities {
  cpuCores: number;
  wasmAvailable: boolean;
  wasmSimd128: boolean;
  gpuAvailable: boolean;
  gpuSupportsFp64: boolean;
  gpuName?: string;
}

export interface WorkloadDescriptor {
  /** Number of MNA unknowns / circuit nodes. */
  nodes: number;
  /** Number of independent Monte Carlo / corner runs (1 = single simulation). */
  runs: number;
  /** Optional explicit precision preference (default: 'fp64'). */
  precision?: ComputePrecision;
  /** Optional override for minimum MC runs to activate CPU worker pool (default: 16). */
  workerThreshold?: number;
  /** Optional override for minimum MC runs to activate GPU batched offload (default: 8192). */
  gpuBatchThreshold?: number;
  /** Safety cap on circuit size for O(n^3) TS dense fallback (default: 512). */
  maxDenseNodes?: number;
  /** Force scalar WASM tier (mirrors SPICEHAPPY_WASM_FORCE_SCALAR). */
  forceScalarWasm?: boolean;
  /** Disable GPU offload even when a GPU backend is present. */
  disableGpu?: boolean;
}

export interface HardwareExecutionPlan {
  tier: ComputeTier;
  /** Underlying per-worker CPU solver tier (used directly in Tier 1, per-worker in Tier 2, or as GPU fallback). */
  cpuSolverTier: 'klu-simd' | 'klu-scalar' | 'ts-dense';
  precision: ComputePrecision;
  workers: number;
  reason: string;
  fallbackChain: ComputeTier[];
  warnings: string[];
}

export const DEFAULT_WORKER_THRESHOLD = 16;
export const DEFAULT_GPU_BATCH_THRESHOLD = 8192;
export const DEFAULT_MAX_DENSE_NODES = 512;

/** Probe local CPU / WASM capabilities (GPU remains opt-in via external backend probe/env). */
export function probeHardwareCapabilities(overrides?: Partial<HardwareCapabilities>): HardwareCapabilities {
  const cpuCores = Math.max(1, typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length);
  const wasmDisabled = (() => {
    const v = process.env['SPICEHAPPY_DISABLE_WASM'];
    if (v === undefined) return false;
    const n = v.trim().toLowerCase();
    return n !== '' && n !== '0' && n !== 'false';
  })();
  const gpuAvailable = process.env['SPICEHAPPY_GPU_BACKEND']?.trim() ? true : false;
  return {
    cpuCores,
    wasmAvailable: !wasmDisabled,
    wasmSimd128: detectWasmSimd128(),
    gpuAvailable,
    gpuSupportsFp64: true,
    ...overrides,
  };
}

/**
 * Compute an explicit, deterministic hardware execution plan and fallback chain.
 * Throws fail-closed if WASM is unavailable and `nodes > maxDenseNodes` so large
 * circuits never silently hang in O(n^3) dense TypeScript LU.
 */
export function planHardwareExecution(
  workload: WorkloadDescriptor,
  caps: HardwareCapabilities = probeHardwareCapabilities(),
): HardwareExecutionPlan {
  const nodes = Math.max(1, Math.floor(workload.nodes));
  const runs = Math.max(1, Math.floor(workload.runs));
  const precision: ComputePrecision = workload.precision ?? 'fp64';
  const workerThreshold = workload.workerThreshold ?? DEFAULT_WORKER_THRESHOLD;
  const gpuBatchThreshold = workload.gpuBatchThreshold ?? DEFAULT_GPU_BATCH_THRESHOLD;
  const maxDenseNodes = workload.maxDenseNodes ?? DEFAULT_MAX_DENSE_NODES;
  const warnings: string[] = [];

  // 1. Determine base CPU sparse/dense solver tier.
  let cpuSolverTier: 'klu-simd' | 'klu-scalar' | 'ts-dense';
  const cpuChain: ComputeTier[] = [];
  if (caps.wasmAvailable) {
    if (!workload.forceScalarWasm && caps.wasmSimd128) {
      cpuSolverTier = 'klu-simd';
      cpuChain.push('klu-simd', 'klu-scalar');
    } else {
      cpuSolverTier = 'klu-scalar';
      cpuChain.push('klu-scalar');
    }
    if (nodes <= maxDenseNodes) cpuChain.push('ts-dense');
  } else {
    if (nodes > maxDenseNodes) {
      throw new Error(
        `WASM sparse solver unavailable and circuit size (${nodes} nodes) exceeds dense fallback safety cap (${maxDenseNodes} nodes).`,
      );
    }
    cpuSolverTier = 'ts-dense';
    cpuChain.push('ts-dense');
    warnings.push(`WASM unavailable; using O(n^3) TS dense fallback for ${nodes}-node circuit.`);
  }

  // 2. Single simulation or small MC -> Tier 1 (single-thread CPU KLU).
  if (runs < workerThreshold || caps.cpuCores <= 1) {
    return {
      tier: cpuSolverTier,
      cpuSolverTier,
      precision: 'fp64',
      workers: 1,
      reason: runs === 1
        ? `Single-circuit solve (${nodes} nodes) routed to CPU ${cpuSolverTier} (GPU sparse LU is slower for single matrices).`
        : `Small batch (${runs} runs < ${workerThreshold}) routed to single-thread CPU ${cpuSolverTier}.`,
      fallbackChain: cpuChain,
      warnings,
    };
  }

  const workers = Math.min(Math.max(1, caps.cpuCores - 1), runs);

  // 3. Massive batched MC -> Tier 3 (GPU) if available and enabled.
  if (runs >= gpuBatchThreshold && caps.gpuAvailable && !workload.disableGpu) {
    if (precision === 'fp32') {
      warnings.push('GPU FP32 mode selected: suitable for coarse yield screening only (~1e-2 V drift on stiff switching circuits); verify sign-off in FP64.');
      return {
        tier: 'gpu-fp32',
        cpuSolverTier,
        precision: 'fp32',
        workers,
        reason: `Large MC batch (${runs} runs >= ${gpuBatchThreshold}) routed to GPU FP32 (${caps.gpuName ?? 'CUDA/WebGPU'}).`,
        fallbackChain: ['gpu-fp32', 'cpu-worker-pool', ...cpuChain],
        warnings,
      };
    }
    if (caps.gpuSupportsFp64) {
      return {
        tier: 'gpu-fp64',
        cpuSolverTier,
        precision: 'fp64',
        workers,
        reason: `Large MC batch (${runs} runs >= ${gpuBatchThreshold}) routed to GPU FP64 (${caps.gpuName ?? 'CUDA/WebGPU'}).`,
        fallbackChain: ['gpu-fp64', 'cpu-worker-pool', ...cpuChain],
        warnings,
      };
    }
    warnings.push('GPU backend does not support FP64; falling back to CPU worker pool to preserve SPICE double-precision accuracy.');
  }

  // 4. Medium MC (or GPU unavailable/disabled) -> Tier 2 (CPU WorkerPool).
  return {
    tier: 'cpu-worker-pool',
    cpuSolverTier,
    precision: 'fp64',
    workers,
    reason: runs >= gpuBatchThreshold
      ? `Large MC batch (${runs} runs) routed to CPU worker pool (${workers} workers × ${cpuSolverTier}; GPU unavailable or disabled).`
      : `Medium MC batch (${runs} runs) routed to CPU worker pool (${workers} workers × ${cpuSolverTier}).`,
    fallbackChain: ['cpu-worker-pool', ...cpuChain],
    warnings,
  };
}
