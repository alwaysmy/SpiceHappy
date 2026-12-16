import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectWasmSimd128 } from '../sim/sparse-solver.js';
import type { CompiledMos } from './devices.js';

interface WasmMemoryLike {
  buffer: ArrayBuffer;
  grow(delta: number): number;
}
interface WasmApi {
  Module: new (bytes: Uint8Array) => object;
  Instance: new (mod: object) => { exports: unknown };
  validate: (bytes: Uint8Array) => boolean;
}
function getWasmApi(): WasmApi | undefined {
  return (globalThis as unknown as { WebAssembly?: WasmApi }).WebAssembly;
}

export interface NativeSimdExports {
  memory: WasmMemoryLike;
  norm_inf_diff: (ptrA: number, ptrB: number, n: number) => number;
  eval_mos_level1_batch: (nMos: number, strideBytes: number, soaPtr: number, vPtr: number, outPtr: number) => void;
}

let cachedModule: object | null | undefined;

function getNativeSimdModule(): object | null {
  if (cachedModule !== undefined) return cachedModule;
  if (!detectWasmSimd128()) {
    cachedModule = null;
    return null;
  }
  const wa = getWasmApi();
  if (!wa) {
    cachedModule = null;
    return null;
  }
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.resolve(here, '../../../wasm/dist/native_simd.wasm'),
      path.resolve(here, '../../wasm/dist/native_simd.wasm'),
    ];
    const wasmPath = candidates.find((p) => existsSync(p));
    if (!wasmPath) {
      cachedModule = null;
      return null;
    }
    const bytes = readFileSync(wasmPath);
    cachedModule = new wa.Module(bytes);
    return cachedModule;
  } catch {
    cachedModule = null;
    return null;
  }
}

export class MosSimdBatch {
  readonly nMos: number;
  readonly stride: number;
  readonly strideBytes: number;
  readonly soaPtr: number;
  readonly vPtr: number;
  readonly outPtr: number;
  readonly vgs: Float64Array;
  readonly vds: Float64Array;
  readonly vsb: Float64Array;
  readonly gm: Float64Array;
  readonly gds: Float64Array;
  readonly gmb: Float64Array;
  readonly ieq: Float64Array;
  private readonly fn: NativeSimdExports['eval_mos_level1_batch'];

  private constructor(
    nMos: number,
    stride: number,
    exports: NativeSimdExports,
  ) {
    this.nMos = nMos;
    this.stride = stride;
    this.strideBytes = stride * 8;
    this.soaPtr = 0;
    this.vPtr = 7 * this.strideBytes;
    this.outPtr = 10 * this.strideBytes;
    const totalBytes = 14 * this.strideBytes;
    const neededPages = Math.ceil(totalBytes / 65536);
    const curPages = exports.memory.buffer.byteLength / 65536;
    if (neededPages > curPages) exports.memory.grow(neededPages - curPages);
    const buf = exports.memory.buffer;
    this.vgs = new Float64Array(buf, this.vPtr, stride);
    this.vds = new Float64Array(buf, this.vPtr + this.strideBytes, stride);
    this.vsb = new Float64Array(buf, this.vPtr + 2 * this.strideBytes, stride);
    this.gm = new Float64Array(buf, this.outPtr, stride);
    this.gds = new Float64Array(buf, this.outPtr + this.strideBytes, stride);
    this.gmb = new Float64Array(buf, this.outPtr + 2 * this.strideBytes, stride);
    this.ieq = new Float64Array(buf, this.outPtr + 3 * this.strideBytes, stride);
    this.fn = exports.eval_mos_level1_batch;
  }

  static create(mos: readonly CompiledMos[]): MosSimdBatch | undefined {
    if (mos.length < 8) return undefined;
    for (let i = 0; i < mos.length; i++) {
      const m = mos[i]!;
      if (m.hasCap || m.isVdmos || m.mtriode !== 1) return undefined;
    }
    const mod = getNativeSimdModule();
    const wa = getWasmApi();
    if (!mod || !wa) return undefined;
    const inst = new wa.Instance(mod);
    const exports = inst.exports as unknown as NativeSimdExports;
    const stride = (mos.length + 1) & ~1;
    const batch = new MosSimdBatch(mos.length, stride, exports);
    const f64 = new Float64Array(exports.memory.buffer, 0, 7 * stride);
    for (let i = 0; i < mos.length; i++) {
      const m = mos[i]!;
      f64[i] = m.pol;
      f64[stride + i] = m.vto0;
      f64[2 * stride + i] = m.beta;
      f64[3 * stride + i] = m.lam;
      f64[4 * stride + i] = m.gamma;
      f64[5 * stride + i] = m.phi;
      f64[6 * stride + i] = Math.sqrt(m.phi);
    }
    if (mos.length < stride) {
      f64[mos.length] = 1;
      f64[5 * stride + mos.length] = 0.6;
      f64[6 * stride + mos.length] = Math.sqrt(0.6);
    }
    return batch;
  }

  evalAll(vm: Float64Array): void {
    const vgs = this.vgs;
    const vds = this.vds;
    const vsb = this.vsb;
    const n = this.nMos;
    for (let i = 0, b = 0; i < n; i++, b += 5) {
      vgs[i] = vm[b]!;
      vds[i] = vm[b + 1]!;
      vsb[i] = vm[b + 2]!;
    }
    this.fn(n, this.strideBytes, this.soaPtr, this.vPtr, this.outPtr);
  }
}
