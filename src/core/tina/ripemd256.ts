/**
 * RIPEMD-256（纯 TS 实现，无依赖）。
 *
 * 移植自 TINA-RE `scripts/tina_static_decrypt.py` 的自包含实现；该实现已经
 * 官方测试向量 + Ghidra p-code 模拟双重验证（TINA-RE docs/findings.md §11.3）。
 * 用途：TINA 加密库静态解密的密钥派生 key = RIPEMD-256(镜像内 40B 常量)。
 */

const M = 0xffffffff;

const IV = [
  0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476,
  0x76543210, 0xfedcba98, 0x89abcdef, 0x01234567,
];

const F = [
  (x: number, y: number, z: number) => (x ^ y ^ z) >>> 0,
  (x: number, y: number, z: number) => ((x & y) | (~x & z)) >>> 0,
  (x: number, y: number, z: number) => ((x | ~y) ^ z) >>> 0,
  (x: number, y: number, z: number) => ((x & z) | (y & ~z)) >>> 0,
];

const K1 = [
  ...Array<number>(16).fill(0x00000000),
  ...Array<number>(16).fill(0x5a827999),
  ...Array<number>(16).fill(0x6ed9eba1),
  ...Array<number>(16).fill(0x8f1bbcdc),
];
const K2 = [
  ...Array<number>(16).fill(0x50a28be6),
  ...Array<number>(16).fill(0x5c4dd124),
  ...Array<number>(16).fill(0x6d703ef3),
  ...Array<number>(16).fill(0x00000000),
];

const R1 = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  7, 4, 13, 1, 10, 6, 15, 3, 12, 0, 9, 5, 2, 14, 11, 8,
  3, 10, 14, 4, 9, 15, 8, 1, 2, 7, 0, 6, 13, 11, 5, 12,
  1, 9, 11, 10, 0, 8, 12, 4, 13, 3, 7, 15, 14, 5, 6, 2,
];
const R2 = [
  5, 14, 7, 0, 9, 2, 11, 4, 13, 6, 15, 8, 1, 10, 3, 12,
  6, 11, 3, 7, 0, 13, 5, 10, 14, 15, 8, 12, 4, 9, 1, 2,
  15, 5, 1, 3, 7, 14, 6, 9, 11, 8, 12, 2, 10, 0, 4, 13,
  8, 6, 4, 1, 3, 11, 15, 0, 5, 12, 2, 13, 9, 7, 10, 14,
];

const S1 = [
  11, 14, 15, 12, 5, 8, 7, 9, 11, 13, 14, 15, 6, 7, 9, 8,
  7, 6, 8, 13, 11, 9, 7, 15, 7, 12, 15, 9, 11, 7, 13, 12,
  11, 13, 6, 7, 14, 9, 13, 15, 14, 8, 13, 6, 5, 12, 7, 5,
  11, 12, 14, 15, 14, 15, 9, 8, 9, 14, 5, 6, 8, 6, 5, 12,
];
const S2 = [
  8, 9, 9, 11, 13, 15, 15, 5, 7, 7, 8, 11, 14, 14, 12, 6,
  9, 13, 15, 7, 12, 8, 9, 11, 7, 7, 12, 7, 6, 15, 13, 11,
  9, 7, 15, 11, 8, 6, 6, 14, 12, 13, 5, 14, 13, 13, 7, 5,
  15, 5, 8, 11, 14, 14, 6, 14, 6, 9, 12, 9, 12, 5, 15, 8,
];

function rol(x: number, n: number): number {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

export function ripemd256(data: Uint8Array): Uint8Array {
  // 填充：0x80 + 零至 56 (mod 64) + 64bit 小端位长
  const bitLen = data.length * 8;
  const padLen = ((56 - (data.length + 1) % 64) + 64) % 64;
  const msg = new Uint8Array(data.length + 1 + padLen + 8);
  msg.set(data);
  msg[data.length] = 0x80;
  const dv = new DataView(msg.buffer);
  dv.setUint32(msg.length - 8, bitLen >>> 0, true);
  dv.setUint32(msg.length - 4, Math.floor(bitLen / 2 ** 32), true);

  const h = [...IV];
  const x = new Uint32Array(16);
  for (let off = 0; off < msg.length; off += 64) {
    for (let i = 0; i < 16; i++) x[i] = dv.getUint32(off + i * 4, true);
    let [a, b, c, d] = [h[0]!, h[1]!, h[2]!, h[3]!];
    let [a2, b2, c2, d2] = [h[4]!, h[5]!, h[6]!, h[7]!];
    for (let j = 0; j < 64; j++) {
      const t = rol((a + F[Math.floor(j / 16)]!(b, c, d) + x[R1[j]!]! + K1[j]!) >>> 0, S1[j]!);
      a = d; d = c; c = b; b = t;
      const t2 = rol((a2 + F[3 - Math.floor(j / 16)]!(b2, c2, d2) + x[R2[j]!]! + K2[j]!) >>> 0, S2[j]!);
      a2 = d2; d2 = c2; c2 = b2; b2 = t2;
      if (j === 15) { const s = a; a = a2; a2 = s; }
      else if (j === 31) { const s = b; b = b2; b2 = s; }
      else if (j === 47) { const s = c; c = c2; c2 = s; }
      else if (j === 63) { const s = d; d = d2; d2 = s; }
    }
    h[0] = (h[0]! + a) >>> 0;
    h[1] = (h[1]! + b) >>> 0;
    h[2] = (h[2]! + c) >>> 0;
    h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + a2) >>> 0;
    h[5] = (h[5]! + b2) >>> 0;
    h[6] = (h[6]! + c2) >>> 0;
    h[7] = (h[7]! + d2) >>> 0;
  }
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) odv.setUint32(i * 4, h[i]!, true);
  return out;
}
