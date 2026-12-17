#!/usr/bin/env node
/**
 * Builds `wasm/dist/native_simd.wasm` — a WebAssembly 1.0 + SIMD128 (v128 f64x2)
 * companion kernel module for NativeCircuit (SoA MOSFET Level-1 batch evaluation
 * and vector norms). Zero external toolchain dependencies; validated via
 * `WebAssembly.validate()` on every build.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const T = { i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c, v128: 0x7b, func: 0x60, void: 0x40 };

function uleb(n) {
  const out = [];
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n !== 0) b |= 0x80;
    out.push(b);
  } while (n !== 0);
  return out;
}

function sleb(n) {
  const out = [];
  let more = true;
  while (more) {
    let b = n & 0x7f;
    n >>= 7;
    if ((n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)) more = false;
    else b |= 0x80;
    out.push(b);
  }
  return out;
}

function f64Bytes(val) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, val, true);
  return Array.from(new Uint8Array(buf));
}

function strBytes(s) {
  const b = Buffer.from(s, 'utf8');
  return [...uleb(b.length), ...b];
}

function section(id, payload) {
  return [id, ...uleb(payload.length), ...payload];
}

function simd(subOp, ...args) {
  return [0xfd, ...uleb(subOp), ...args];
}

const OP = {
  block: 0x02, loop: 0x03, br: 0x0c, br_if: 0x0d, end: 0x0b, return: 0x0f, call: 0x10, drop: 0x1a, select: 0x1b,
  local_get: 0x20, local_set: 0x21, local_tee: 0x22,
  i32_load: 0x28, f64_load: 0x2b, f64_store: 0x39,
  i32_const: 0x41, f64_const: 0x44,
  i32_eqz: 0x45, i32_eq: 0x46, i32_lt_s: 0x48, i32_lt_u: 0x49, i32_ge_s: 0x4e,
  f64_lt: 0x63, f64_gt: 0x64,
  i32_add: 0x6a, i32_sub: 0x6b, i32_mul: 0x6c, i32_and: 0x71, i32_shl: 0x74,
  f64_abs: 0x99, f64_sub: 0xa1, f64_max: 0xa5,

  // SIMD128 (0xFD prefix)
  v128_load: (align = 3, offset = 0) => simd(0x00, ...uleb(align), ...uleb(offset)),
  v128_store: (align = 3, offset = 0) => simd(0x0b, ...uleb(align), ...uleb(offset)),
  f64x2_splat: () => simd(0x14),
  f64x2_extract: (lane) => simd(0x21, lane),
  f64x2_ne: () => simd(0x48),
  f64x2_lt: () => simd(0x49),
  f64x2_gt: () => simd(0x4a),
  v128_and: () => simd(0x4e),
  v128_bitselect: () => simd(0x52),
  v128_any_true: () => simd(0x53),
  f64x2_abs: () => simd(0xec),
  f64x2_neg: () => simd(0xed),
  f64x2_sqrt: () => simd(0xef),
  f64x2_add: () => simd(0xf0),
  f64x2_sub: () => simd(0xf1),
  f64x2_mul: () => simd(0xf2),
  f64x2_div: () => simd(0xf3),
  f64x2_min: () => simd(0xf4),
  f64x2_max: () => simd(0xf5),
};

function encodeFunc(locals, body) {
  const localGroups = [];
  for (const t of locals) {
    if (localGroups.length > 0 && localGroups[localGroups.length - 1].type === t) {
      localGroups[localGroups.length - 1].count++;
    } else {
      localGroups.push({ count: 1, type: t });
    }
  }
  const header = [...uleb(localGroups.length), ...localGroups.flatMap((g) => [...uleb(g.count), g.type])];
  const full = [...header, ...body, OP.end];
  return [...uleb(full.length), ...full];
}

// ---------------------------------------------------------------------------
// Function 0: norm_inf_diff(ptrA: i32, ptrB: i32, n: i32) -> f64
// ---------------------------------------------------------------------------
function buildNormInfDiff() {
  // params: 0=ptrA, 1=ptrB, 2=n
  // locals: 3=i (i32), 4=n2 (i32), 5=acc (v128), 6=maxS (f64), 7=off (i32), 8=d (f64)
  const locals = [T.i32, T.i32, T.v128, T.f64, T.i32, T.f64];
  const b = [
    OP.f64_const, ...f64Bytes(0),
    ...OP.f64x2_splat(),
    OP.local_set, 5, // acc = [0, 0]
    OP.local_get, 2,
    OP.i32_const, ...sleb(-2),
    OP.i32_and,
    OP.local_set, 4, // n2 = n & ~1
    OP.i32_const, 0,
    OP.local_set, 3, // i = 0
    OP.block, T.void,
      OP.loop, T.void,
        OP.local_get, 3,
        OP.local_get, 4,
        OP.i32_ge_s,
        OP.br_if, 1,
        OP.local_get, 3,
        OP.i32_const, 3,
        OP.i32_shl,
        OP.local_set, 7, // off = i * 8
        OP.local_get, 5,
        OP.local_get, 0, OP.local_get, 7, OP.i32_add, ...OP.v128_load(3, 0),
        OP.local_get, 1, OP.local_get, 7, OP.i32_add, ...OP.v128_load(3, 0),
        ...OP.f64x2_sub(),
        ...OP.f64x2_abs(),
        ...OP.f64x2_max(),
        OP.local_set, 5,
        OP.local_get, 3, OP.i32_const, 2, OP.i32_add, OP.local_set, 3,
        OP.br, 0,
      OP.end,
    OP.end,
    OP.local_get, 5, ...OP.f64x2_extract(0),
    OP.local_get, 5, ...OP.f64x2_extract(1),
    OP.f64_max,
    OP.local_set, 6,
    OP.local_get, 3,
    OP.local_get, 2,
    OP.i32_lt_s,
    0x04, T.void, // if
      OP.local_get, 3, OP.i32_const, 3, OP.i32_shl, OP.local_set, 7,
      OP.local_get, 0, OP.local_get, 7, OP.i32_add, OP.f64_load, 3, 0,
      OP.local_get, 1, OP.local_get, 7, OP.i32_add, OP.f64_load, 3, 0,
      OP.f64_sub, OP.f64_abs,
      OP.local_get, 6,
      OP.f64_max,
      OP.local_set, 6,
    OP.end,
    OP.local_get, 6,
  ];
  return encodeFunc(locals, b);
}

// ---------------------------------------------------------------------------
// Function 1: eval_mos_level1_batch(nMos: i32, strideBytes: i32, soaPtr: i32, vPtr: i32, outPtr: i32)
// Evaluates 2 MOSFETs per iteration in f64x2 SIMD128 (forward & reverse Vds, body effect, polarity).
// ---------------------------------------------------------------------------
function buildEvalMosLevel1Batch() {
  // params: 0=nMos, 1=strideBytes, 2=soaPtr, 3=vPtr, 4=outPtr
  // locals:
  //   5=off (i32), 6=endOff (i32)
  //   7=vgsIn, 8=vdsIn, 9=vsbIn (v128)
  //   10=revMask, 11=vds, 12=vgs, 13=vsb (v128)
  //   14=gamma, 15=phi, 16=vth, 17=dvth (v128)
  //   18=sArg, 19=vov, 20=beta, 21=lam, 22=onePlusLam (v128)
  //   23=linMask, 24=quad, 25=iddLin, 26=gmLin, 27=gdsLin (v128)
  //   28=halfVov2, 29=iddSat, 30=gmSat, 31=gdsSat (v128)
  //   32=onMask, 33=idd, 34=gm, 35=gds, 36=gmb (v128)
  //   37=zero, 38=half, 39=one, 40=two, 41=p01 (v128)
  //   42=pol, 43=ieq, 44=tmpMask (v128)
  const locals = [
    T.i32, T.i32,
    ...Array(38).fill(T.v128),
  ];

  const cSplat = (val, dst) => [OP.f64_const, ...f64Bytes(val), ...OP.f64x2_splat(), OP.local_set, dst];
  const loadSoa = (slot, dst) => [
    OP.local_get, 2, OP.local_get, 1, OP.i32_const, slot, OP.i32_mul, OP.i32_add, OP.local_get, 5, OP.i32_add,
    ...OP.v128_load(3, 0), OP.local_set, dst,
  ];
  const loadV = (slot, dst) => [
    OP.local_get, 3, OP.local_get, 1, OP.i32_const, slot, OP.i32_mul, OP.i32_add, OP.local_get, 5, OP.i32_add,
    ...OP.v128_load(3, 0), OP.local_set, dst,
  ];
  const storeOut = (slot, src) => [
    OP.local_get, 4, OP.local_get, 1, OP.i32_const, slot, OP.i32_mul, OP.i32_add, OP.local_get, 5, OP.i32_add,
    OP.local_get, src,
    ...OP.v128_store(3, 0),
  ];

  const b = [
    ...cSplat(0, 37),
    ...cSplat(0.5, 38),
    ...cSplat(1.0, 39),
    ...cSplat(2.0, 40),
    ...cSplat(0.01, 41),

    OP.i32_const, 0, OP.local_set, 5,
    OP.local_get, 0, OP.i32_const, 3, OP.i32_shl, OP.local_set, 6, // endOff = nMos * 8 (assumes stride is multiple of 2)

    OP.block, T.void,
      OP.loop, T.void,
        OP.local_get, 5, OP.local_get, 6, OP.i32_ge_s, OP.br_if, 1,

        ...loadV(0, 7),  // vgsIn
        ...loadV(1, 8),  // vdsIn
        ...loadV(2, 9),  // vsbIn

        // revMask = vdsIn < 0
        OP.local_get, 8, OP.local_get, 37, ...OP.f64x2_lt(), OP.local_set, 10,
        // vds = rev ? -vdsIn : vdsIn
        OP.local_get, 8, ...OP.f64x2_neg(), OP.local_get, 8, OP.local_get, 10, ...OP.v128_bitselect(), OP.local_set, 11,
        // vgs = rev ? (vgsIn - vdsIn) : vgsIn
        OP.local_get, 7, OP.local_get, 8, ...OP.f64x2_sub(), OP.local_get, 7, OP.local_get, 10, ...OP.v128_bitselect(), OP.local_set, 12,
        // vsb = rev ? (vsbIn + vdsIn) : vsbIn
        OP.local_get, 9, OP.local_get, 8, ...OP.f64x2_add(), OP.local_get, 9, OP.local_get, 10, ...OP.v128_bitselect(), OP.local_set, 13,

        ...loadSoa(1, 16), // vth0
        ...loadSoa(4, 14), // gamma
        ...loadSoa(5, 15), // phi
        OP.local_get, 37, OP.local_set, 17, // dvth = 0

        // body effect: if any (gamma > 0) — note dvth/dvsb is non-zero at vsb == 0
        OP.local_get, 14, OP.local_get, 37, ...OP.f64x2_gt(),
        OP.local_tee, 44,
        ...OP.v128_any_true(),
        0x04, T.void, // if
          // phiPlusVsb in 19; sArg = sqrt(max(0.01, phiPlusVsb))
          OP.local_get, 15, OP.local_get, 13, ...OP.f64x2_add(),
          OP.local_tee, 19,
          OP.local_get, 41,
          ...OP.f64x2_max(),
          ...OP.f64x2_sqrt(),
          OP.local_set, 18,
          // unclampedMask in 32 (overwritten by onMask below): (phi + vsb > 0.01) && (gamma > 0)
          OP.local_get, 19, OP.local_get, 41, ...OP.f64x2_gt(),
          OP.local_get, 44, ...OP.v128_and(),
          OP.local_set, 32,
          // vth_new = vth0 + gamma * (sArg - sqrtPhi)
          OP.local_get, 16,
          OP.local_get, 14,
          OP.local_get, 18,
          ...loadSoa(6, 19), // temp: sqrtPhi in 19
          OP.local_get, 19,
          ...OP.f64x2_sub(),
          ...OP.f64x2_mul(),
          ...OP.f64x2_add(),
          OP.local_get, 16,
          OP.local_get, 44,
          ...OP.v128_bitselect(),
          OP.local_set, 16,
          // dvth = (phi + vsb > 0.01 && gamma > 0) ? gamma / (2 * sArg) : 0
          OP.local_get, 14,
          OP.local_get, 40, OP.local_get, 18, ...OP.f64x2_mul(),
          ...OP.f64x2_div(),
          OP.local_get, 37,
          OP.local_get, 32,
          ...OP.v128_bitselect(),
          OP.local_set, 17,
        OP.end,

        // vov = vgs - vth
        OP.local_get, 12, OP.local_get, 16, ...OP.f64x2_sub(), OP.local_set, 19,
        // onMask = vov > 0
        OP.local_get, 19, OP.local_get, 37, ...OP.f64x2_gt(), OP.local_set, 32,

        ...loadSoa(2, 20), // beta
        ...loadSoa(3, 21), // lam
        // onePlusLam = 1 + lam * vds
        OP.local_get, 39, OP.local_get, 21, OP.local_get, 11, ...OP.f64x2_mul(), ...OP.f64x2_add(), OP.local_set, 22,

        // linMask = vds < vov
        OP.local_get, 11, OP.local_get, 19, ...OP.f64x2_lt(), OP.local_set, 23,

        // Linear region:
        // quad = vov * vds - 0.5 * vds * vds
        OP.local_get, 19, OP.local_get, 11, ...OP.f64x2_mul(),
        OP.local_get, 38, OP.local_get, 11, ...OP.f64x2_mul(), OP.local_get, 11, ...OP.f64x2_mul(),
        ...OP.f64x2_sub(),
        OP.local_set, 24,
        // iddLin = beta * quad * onePlusLam
        OP.local_get, 20, OP.local_get, 24, ...OP.f64x2_mul(), OP.local_get, 22, ...OP.f64x2_mul(), OP.local_set, 25,
        // gmLin = beta * vds * onePlusLam
        OP.local_get, 20, OP.local_get, 11, ...OP.f64x2_mul(), OP.local_get, 22, ...OP.f64x2_mul(), OP.local_set, 26,
        // gdsLin = beta * (vov - vds) * onePlusLam + beta * quad * lam
        OP.local_get, 20, OP.local_get, 19, OP.local_get, 11, ...OP.f64x2_sub(), ...OP.f64x2_mul(), OP.local_get, 22, ...OP.f64x2_mul(),
        OP.local_get, 20, OP.local_get, 24, ...OP.f64x2_mul(), OP.local_get, 21, ...OP.f64x2_mul(),
        ...OP.f64x2_add(),
        OP.local_set, 27,

        // Saturation region:
        // halfVov2 = 0.5 * vov * vov
        OP.local_get, 38, OP.local_get, 19, ...OP.f64x2_mul(), OP.local_get, 19, ...OP.f64x2_mul(), OP.local_set, 28,
        // iddSat = beta * halfVov2 * onePlusLam
        OP.local_get, 20, OP.local_get, 28, ...OP.f64x2_mul(), OP.local_get, 22, ...OP.f64x2_mul(), OP.local_set, 29,
        // gmSat = beta * vov * onePlusLam
        OP.local_get, 20, OP.local_get, 19, ...OP.f64x2_mul(), OP.local_get, 22, ...OP.f64x2_mul(), OP.local_set, 30,
        // gdsSat = beta * halfVov2 * lam
        OP.local_get, 20, OP.local_get, 28, ...OP.f64x2_mul(), OP.local_get, 21, ...OP.f64x2_mul(), OP.local_set, 31,

        // Select lin vs sat, then mask by onMask
        OP.local_get, 25, OP.local_get, 29, OP.local_get, 23, ...OP.v128_bitselect(),
        OP.local_get, 37, OP.local_get, 32, ...OP.v128_bitselect(), OP.local_set, 33, // idd

        OP.local_get, 26, OP.local_get, 30, OP.local_get, 23, ...OP.v128_bitselect(),
        OP.local_get, 37, OP.local_get, 32, ...OP.v128_bitselect(), OP.local_set, 34, // gm

        OP.local_get, 27, OP.local_get, 31, OP.local_get, 23, ...OP.v128_bitselect(),
        OP.local_get, 37, OP.local_get, 32, ...OP.v128_bitselect(), OP.local_set, 35, // gds

        // gmb = gm * dvth
        OP.local_get, 34, OP.local_get, 17, ...OP.f64x2_mul(), OP.local_set, 36,

        // Reverse-mode transform if revMask:
        // gds = rev ? (gds + gm + gmb) : gds
        OP.local_get, 35, OP.local_get, 34, ...OP.f64x2_add(), OP.local_get, 36, ...OP.f64x2_add(),
        OP.local_get, 35, OP.local_get, 10, ...OP.v128_bitselect(), OP.local_set, 35,
        // idd = rev ? -idd : idd
        OP.local_get, 33, ...OP.f64x2_neg(), OP.local_get, 33, OP.local_get, 10, ...OP.v128_bitselect(), OP.local_set, 33,
        // gm = rev ? -gm : gm
        OP.local_get, 34, ...OP.f64x2_neg(), OP.local_get, 34, OP.local_get, 10, ...OP.v128_bitselect(), OP.local_set, 34,
        // gmb = rev ? -gmb : gmb
        OP.local_get, 36, ...OP.f64x2_neg(), OP.local_get, 36, OP.local_get, 10, ...OP.v128_bitselect(), OP.local_set, 36,

        // ieq = pol * (idd - gm * vgsIn - gds * vdsIn + gmb * vsbIn)
        ...loadSoa(0, 42), // pol
        OP.local_get, 33,
        OP.local_get, 34, OP.local_get, 7, ...OP.f64x2_mul(), ...OP.f64x2_sub(),
        OP.local_get, 35, OP.local_get, 8, ...OP.f64x2_mul(), ...OP.f64x2_sub(),
        OP.local_get, 36, OP.local_get, 9, ...OP.f64x2_mul(), ...OP.f64x2_add(),
        OP.local_get, 42, ...OP.f64x2_mul(),
        OP.local_set, 43,

        ...storeOut(0, 34), // gm
        ...storeOut(1, 35), // gds
        ...storeOut(2, 36), // gmb
        ...storeOut(3, 43), // ieq

        OP.local_get, 5, OP.i32_const, 16, OP.i32_add, OP.local_set, 5,
        OP.br, 0,
      OP.end,
    OP.end,
  ];
  return encodeFunc(locals, b);
}

// Assemble WASM binary
const typeSec = section(1, [
  ...uleb(2),
  // type 0: (i32, i32, i32) -> f64
  T.func, 3, T.i32, T.i32, T.i32, 1, T.f64,
  // type 1: (i32, i32, i32, i32, i32) -> ()
  T.func, 5, T.i32, T.i32, T.i32, T.i32, T.i32, 0,
]);

const funcSec = section(3, [2, 0, 1]);
const memSec = section(5, [1, 0, 16]); // 1 memory, min 16 pages (1 MiB)
const exportSec = section(7, [
  3,
  ...strBytes('memory'), 2, 0,
  ...strBytes('norm_inf_diff'), 0, 0,
  ...strBytes('eval_mos_level1_batch'), 0, 1,
]);
const codeSec = section(10, [
  2,
  ...buildNormInfDiff(),
  ...buildEvalMosLevel1Batch(),
]);

const wasmBytes = Uint8Array.from([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  ...typeSec,
  ...funcSec,
  ...memSec,
  ...exportSec,
  ...codeSec,
]);

if (!WebAssembly.validate(wasmBytes)) {
  new WebAssembly.Module(wasmBytes);
  throw new Error('Generated WASM failed WebAssembly.validate()!');
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, 'dist');
mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, 'native_simd.wasm');
writeFileSync(outPath, wasmBytes);
console.log(`Built & validated ${outPath} (${wasmBytes.length} bytes)`);
