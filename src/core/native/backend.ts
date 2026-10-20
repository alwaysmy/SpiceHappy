/**
 * Native backend bootstrap: one place that decides between the bundled WASM
 * sparse solver and the dense TypeScript fallback.
 */

import { createWasmSolver } from '../sim/sparse-solver.js';
import type { NativeEngineOptions } from './circuit.js';

export interface NativeBackend {
  options: NativeEngineOptions;
  warning?: string;
  dispose(): void;
}

/** Truthy env switch used by tests/CI to exercise the dense fallback deterministically. */
function wasmDisabledByEnv(): boolean {
  const value = process.env['SPICEHAPPY_DISABLE_WASM'];
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== '' && normalized !== '0' && normalized !== 'false';
}

/**
 * Optional artifact directory override (A/B canary for wasm ABI experiments).
 * Default: the committed `wasm/dist`. Used by the symbolic-reuse spike
 * (`wasm/build-symbolic-prototype.ps1` produces `wasm/proto/dist`), and by tests
 * that point the engine at a different artifact without touching the repo.
 */
function wasmDistOverride(): string | undefined {
  const value = process.env['SPICEHAPPY_WASM_DIST'];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * Load the WASM solver pair (real + complex). The instances are shared by all
 * analyses in one call; native runs are synchronous, so this is safe. When the
 * artifact is missing, fall back to dense solvers with a visible warning.
 *
 * `SPICEHAPPY_DISABLE_WASM=1` forces the dense fallback (used by tests to verify
 * the fallback warning path without moving the committed artifact).
 */
export async function loadNativeBackend(override?: NativeEngineOptions): Promise<NativeBackend> {
  if (override) {
    return { options: override, dispose: () => {} };
  }
  if (wasmDisabledByEnv()) {
    return {
      options: {},
      warning: 'WASM sparse solver disabled by SPICEHAPPY_DISABLE_WASM; using the dense fallback — small circuits only',
      dispose: () => {},
    };
  }
  try {
    const distDir = wasmDistOverride();
    const [real, complex] = await Promise.all([createWasmSolver(distDir), createWasmSolver(distDir)]);
    return {
      options: {
        createRealSolver: () => real,
        createComplexSolver: () => complex,
        ownsSolvers: false,
      },
      dispose: () => {
        real.dispose();
        complex.dispose();
      },
    };
  } catch (err) {
    return {
      options: {},
      warning: `WASM sparse solver unavailable (${(err as Error).message}); using the dense fallback — small circuits only`,
      dispose: () => {},
    };
  }
}
