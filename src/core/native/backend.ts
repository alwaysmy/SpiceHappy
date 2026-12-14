/**
 * Native backend bootstrap: decides between the bundled WASM sparse solver and
 * the dense TypeScript fallback.
 *
 * Uses a single pooled WasmSparseSolver per distDir (real and complex C++ state
 * are independent inside the module), avoiding repeated Emscripten instantiation
 * across MCP/HTTP requests.
 */

import { resolve } from 'node:path';
import { createWasmSolver, type WasmSparseSolver } from '../sim/sparse-solver.js';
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

function wasmDistOverride(): string | undefined {
  const value = process.env['SPICEHAPPY_WASM_DIST'];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : resolve(trimmed);
}

/** Pooled WASM solver instance per distDir (reused across requests in long-lived servers). */
const solverPool = new Map<string, Promise<WasmSparseSolver>>();

export function resetNativeBackendPool(): void {
  for (const pending of solverPool.values()) {
    void pending.then((s) => s.dispose()).catch(() => {});
  }
  solverPool.clear();
}

async function getPooledWasmSolver(distDir?: string): Promise<WasmSparseSolver> {
  const key = distDir ?? '__default__';
  let pending = solverPool.get(key);
  if (!pending) {
    pending = createWasmSolver(distDir).catch((err) => {
      solverPool.delete(key);
      throw err;
    });
    solverPool.set(key, pending);
  }
  return pending;
}

/** Track only factories we created. A user-supplied closure is not cloneable. */
const wasmFactories = new WeakMap<object, { distDir: string | undefined }>();

export interface NativeWorkerConfig {
  options: Omit<NativeEngineOptions, 'createRealSolver' | 'createComplexSolver'>;
  wasm?: { distDir: string | undefined };
}

export function nativeWorkerConfig(opts: NativeEngineOptions = {}): NativeWorkerConfig | null {
  const { createRealSolver, createComplexSolver, ...options } = opts;
  if (!createRealSolver && !createComplexSolver) return { options };
  const wasm = createRealSolver && wasmFactories.get(createRealSolver);
  if (!wasm || !createComplexSolver || wasmFactories.get(createComplexSolver) !== wasm) return null;
  return { options, wasm };
}

/** Reproduce the parent's backend, never silently switch a WASM request to dense JS. */
export async function restoreNativeWorkerOptions(config: NativeWorkerConfig): Promise<NativeEngineOptions> {
  if (!config.wasm) return config.options;
  try {
    const shared = await getPooledWasmSolver(config.wasm.distDir);
    return { ...config.options, createRealSolver: () => shared, createComplexSolver: () => shared };
  } catch (err) {
    throw new Error('MC worker failed to initialize the selected WASM solver: ' + (err as Error).message);
  }
}

/**
 * Load the WASM solver (real + complex backed by one shared module instance).
 * Native runs are synchronous, so sharing across analyses and requests is safe.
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
    const shared = await getPooledWasmSolver(distDir);
    const factory = () => shared;
    wasmFactories.set(factory, { distDir });
    return {
      options: {
        createRealSolver: factory,
        createComplexSolver: factory,
        ownsSolvers: false,
        denseFastThreshold: 128,
      },
      // Pooled singleton stays warm for subsequent requests; explicit release via resetNativeBackendPool().
      dispose: () => {},
    };
  } catch (err) {
    return {
      options: {},
      warning: `WASM sparse solver unavailable (${(err as Error).message}); using the dense fallback — small circuits only`,
      dispose: () => {},
    };
  }
}
