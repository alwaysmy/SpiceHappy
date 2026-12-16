import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { evalMosLevel1, type CompiledMos } from '../src/core/native/devices.js';
import { detectWasmSimd128 } from '../src/core/sim/sparse-solver.js';
import { MosSimdBatch } from '../src/core/native/simd-kernels.js';

describe('WASM SIMD128 native kernels', () => {
  it('validates native_simd.wasm and matches norm_inf_diff', () => {
    if (!detectWasmSimd128()) return;
    const wasmPath = path.resolve(process.cwd(), 'wasm/dist/native_simd.wasm');
    const bytes = readFileSync(wasmPath);
    const wa = (globalThis as unknown as { WebAssembly: {
      validate(b: Uint8Array): boolean;
      Module: new (b: Uint8Array) => object;
      Instance: new (m: object) => { exports: { memory: { buffer: ArrayBuffer }; norm_inf_diff: (a: number, b: number, n: number) => number } };
    } }).WebAssembly;
    expect(wa.validate(bytes)).toBe(true);
    const mod = new wa.Module(bytes);
    const inst = new wa.Instance(mod);
    const { memory, norm_inf_diff } = inst.exports;
    const f64 = new Float64Array(memory.buffer);
    // Odd length (11) to test both f64x2 loop and scalar tail
    const a = [1, -2, 3.5, 4, -5, 6, 7, -8, 9, 10, -11.25];
    const b = [1, -2.5, 3.5, 4.1, -5, 1.25, 7, -8, 9.5, 10, -10.0];
    for (let i = 0; i < a.length; i++) {
      f64[i] = a[i]!;
      f64[64 + i] = b[i]!;
    }
    const expected = Math.max(...a.map((v, i) => Math.abs(v - b[i]!)));
    expect(norm_inf_diff(0, 64 * 8, a.length)).toBeCloseTo(expected, 15);
  });

  it('matches scalar evalMosLevel1 across forward/reverse Vds, NMOS/PMOS, and body effect', () => {
    if (!detectWasmSimd128()) return;
    const devs: CompiledMos[] = Array.from({ length: 17 }, (_, i) => ({
      d: 0, g: 1, s: 2, b: 3,
      pol: i % 2 === 0 ? 1 : -1,
      isVdmos: false,
      mtriode: 1,
      vto0: 0.7,
      beta: 2e-3 + i * 1e-4,
      lam: 0.02,
      gamma: i % 3 === 0 ? 0.45 : 0,
      phi: 0.6,
      isat: 0,
      vt: 0.02585,
      vcrit: 0.7,
      oxideCap: 0,
      cgsOvl: 0,
      cgdOvl: 0,
      cgbOvl: 0,
      cgdmax: 0,
      cgdmin: 0,
      vdmosA: 1,
      cgsVdmos: 0,
      czbd: 0,
      czbs: 0,
      pb: 0.8,
      mj: 0.5,
      fc: 0.5,
      fcpb: 0.4,
      f1: 0, f2: 0, f3: 0,
      hasCap: false,
    }));
    const batch = MosSimdBatch.create(devs);
    expect(batch).toBeDefined();
    const vm = new Float64Array(devs.length * 5);
    for (let i = 0; i < devs.length; i++) {
      vm[5 * i] = (i % 5) - 0.8;
      vm[5 * i + 1] = (i % 4) - 1.2;
      vm[5 * i + 2] = i % 2 === 0 ? 0 : 0.4;
    }
    batch!.evalAll(vm);
    for (let i = 0; i < devs.length; i++) {
      const vgs = vm[5 * i]!;
      const vds = vm[5 * i + 1]!;
      const vsb = vm[5 * i + 2]!;
      const ref = evalMosLevel1(devs[i]!, vgs, vds, vsb);
      const refIeq = devs[i]!.pol * (ref.idd - ref.gm * vgs - ref.gds * vds + ref.gmb * vsb);
      expect(batch!.gm[i]!).toBeCloseTo(ref.gm, 14);
      expect(batch!.gds[i]!).toBeCloseTo(ref.gds, 14);
      expect(batch!.gmb[i]!).toBeCloseTo(ref.gmb, 14);
      expect(batch!.ieq[i]!).toBeCloseTo(refIeq, 14);
    }
  });
});
