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

/**
 * Load the WASM solver pair (real + complex). The instances are shared by all
 * analyses in one call; native runs are synchronous, so this is safe. When the
 * artifact is missing, fall back to dense solvers with a visible warning.
 */
export async function loadNativeBackend(override?: NativeEngineOptions): Promise<NativeBackend> {
  if (override) {
    return { options: override, dispose: () => {} };
  }
  try {
    const [real, complex] = await Promise.all([createWasmSolver(), createWasmSolver()]);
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
