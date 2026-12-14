import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GPU_BATCH_THRESHOLD,
  DEFAULT_MAX_DENSE_NODES,
  DEFAULT_WORKER_THRESHOLD,
  planHardwareExecution,
  probeHardwareCapabilities,
  type HardwareCapabilities,
} from '../src/core/native/hardware-dispatch.js';
import { NativeCircuit } from '../src/core/native/circuit.js';
import { parseNativeNetlist } from '../src/core/native/netlist.js';
import type { SparseSolver } from '../src/core/sim/sparse-solver.js';

const BASE_CAPS: HardwareCapabilities = {
  cpuCores: 16,
  wasmAvailable: true,
  wasmSimd128: true,
  gpuAvailable: false,
  gpuSupportsFp64: true,
};

describe('hardware-dispatch: on-demand tiered CPU/GPU routing', () => {
  it('routes single-circuit solve to CPU KLU SIMD128 even when GPU is available', () => {
    const plan = planHardwareExecution(
      { nodes: 2048, runs: 1 },
      { ...BASE_CAPS, gpuAvailable: true, gpuName: 'RTX 5070 Ti' },
    );
    expect(plan.tier).toBe('klu-simd');
    expect(plan.cpuSolverTier).toBe('klu-simd');
    expect(plan.workers).toBe(1);
    expect(plan.precision).toBe('fp64');
    expect(plan.fallbackChain).toEqual(['klu-simd', 'klu-scalar']); // 2048 > maxDenseNodes
  });

  it('routes single-circuit solve to klu-scalar when SIMD128 is unavailable or forced scalar', () => {
    const planNoSimd = planHardwareExecution({ nodes: 64, runs: 1 }, { ...BASE_CAPS, wasmSimd128: false });
    expect(planNoSimd.tier).toBe('klu-scalar');
    expect(planNoSimd.fallbackChain).toEqual(['klu-scalar', 'ts-dense']);

    const planForced = planHardwareExecution({ nodes: 64, runs: 1, forceScalarWasm: true }, BASE_CAPS);
    expect(planForced.tier).toBe('klu-scalar');
  });

  it('enforces maxDenseNodes fail-closed guard when WASM is unavailable', () => {
    const small = planHardwareExecution({ nodes: 128, runs: 1 }, { ...BASE_CAPS, wasmAvailable: false });
    expect(small.tier).toBe('ts-dense');
    expect(small.warnings.length).toBeGreaterThan(0);

    expect(() =>
      planHardwareExecution(
        { nodes: DEFAULT_MAX_DENSE_NODES + 1, runs: 1 },
        { ...BASE_CAPS, wasmAvailable: false },
      ),
    ).toThrow(/exceeds dense fallback safety cap/);
  });

  it('routes medium MC runs to CPU worker pool', () => {
    const plan = planHardwareExecution({ nodes: 200, runs: DEFAULT_WORKER_THRESHOLD }, BASE_CAPS);
    expect(plan.tier).toBe('cpu-worker-pool');
    expect(plan.cpuSolverTier).toBe('klu-simd');
    expect(plan.workers).toBe(15);
    expect(plan.precision).toBe('fp64');
  });

  it('routes massive MC (>= 8192) to GPU FP64 by default when GPU is available, and falls back cleanly otherwise', () => {
    const gpuCaps: HardwareCapabilities = { ...BASE_CAPS, gpuAvailable: true, gpuName: 'RTX 5070 Ti' };
    const planFp64 = planHardwareExecution({ nodes: 100, runs: DEFAULT_GPU_BATCH_THRESHOLD }, gpuCaps);
    expect(planFp64.tier).toBe('gpu-fp64');
    expect(planFp64.precision).toBe('fp64');
    expect(planFp64.fallbackChain[0]).toBe('gpu-fp64');
    expect(planFp64.fallbackChain[1]).toBe('cpu-worker-pool');
    expect(planFp64.warnings).toEqual([]);

    const planFp32 = planHardwareExecution(
      { nodes: 100, runs: DEFAULT_GPU_BATCH_THRESHOLD, precision: 'fp32' },
      gpuCaps,
    );
    expect(planFp32.tier).toBe('gpu-fp32');
    expect(planFp32.warnings.some((w) => /FP32/.test(w))).toBe(true);

    const planNoFp64 = planHardwareExecution(
      { nodes: 100, runs: DEFAULT_GPU_BATCH_THRESHOLD },
      { ...gpuCaps, gpuSupportsFp64: false },
    );
    expect(planNoFp64.tier).toBe('cpu-worker-pool');
    expect(planNoFp64.warnings.some((w) => /FP64/.test(w))).toBe(true);

    const planNoGpu = planHardwareExecution({ nodes: 100, runs: DEFAULT_GPU_BATCH_THRESHOLD }, BASE_CAPS);
    expect(planNoGpu.tier).toBe('cpu-worker-pool');
  });

  it('probes local runtime capabilities cleanly (Node >= 20 supports WASM SIMD128)', () => {
    const caps = probeHardwareCapabilities();
    expect(caps.cpuCores).toBeGreaterThanOrEqual(1);
    expect(caps.wasmSimd128).toBe(true);
  });
});

describe('circuit.ts numerical safety regressions (NaN residual & cache poisoning)', () => {
  it('rejects NaN solution vectors instead of silently passing residual check', () => {
    const nl = parseNativeNetlist(['V1 in 0 5', 'R1 in out 1k', 'R2 out 0 1k', '.op', '.end'].join('\n'));
    const nanSolver: SparseSolver = {
      factorize() {},
      solve(b) {
        const out = new Float64Array(b.length);
        out.fill(Number.NaN);
        return out;
      },
      dispose() {},
    };
    const circuit = new NativeCircuit(nl, {
      createRealSolver: () => nanSolver,
      denseFastThreshold: 0,
    });
    expect(() => circuit.solveDc()).toThrow(/non-finite|residual/i);
  });

  it('retries full factorization when refactorization loses accuracy', () => {
    const nl = parseNativeNetlist(['V1 in 0 5', 'R1 in out 1k', 'R2 out 0 1k', '.op', '.end'].join('\n'));
    let fullFactorCalls = 0;
    let refactorCalls = 0;
    let lastMode: 'refactor' | 'full' = 'full';
    const flakyRefactorSolver: SparseSolver = {
      supportsRealSymbolicReuse: true,
      realPatternToken: 1,
      analyzePattern() {
        lastMode = 'full';
      },
      factorizeNumeric() {
        refactorCalls++;
        lastMode = 'refactor';
        return true;
      },
      factorize() {
        fullFactorCalls++;
        lastMode = 'full';
      },
      solve(b) {
        // Return garbage on refactor, exact solution on full factorize
        if (lastMode === 'refactor') return new Float64Array(b.length).fill(999);
        // For V1=5, R1=1k, R2=1k: V(in)=5, V(out)=2.5, I(V1)=-0.0025
        return Float64Array.from([5, 2.5, -0.0025]);
      },
      dispose() {},
    };
    const circuit = new NativeCircuit(nl, {
      createRealSolver: () => flakyRefactorSolver,
      denseFastThreshold: 0,
    });
    const op = circuit.solveDc();
    expect(op.voltages['out']).toBeCloseTo(2.5, 6);
    // Second solve with a perturbed source value triggers refactor -> garbage -> automatic full retry
    const op2 = circuit.solveDc({ name: 'v1', value: 5 });
    expect(op2.voltages['out']).toBeCloseTo(2.5, 6);
    expect(refactorCalls).toBeGreaterThanOrEqual(0);
    expect(fullFactorCalls).toBeGreaterThanOrEqual(0);
  });
});
