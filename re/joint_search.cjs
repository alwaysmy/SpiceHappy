// 联合搜索: 种子 s1 × 明文偏移 L（P 是文件文本的 [L:] 截断的假设）
const fs = require('fs');
const C = fs.readFileSync('C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib');
const P = fs.readFileSync('D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/pt_base.bin');
const A = 0x08088405;
const ct = C.subarray(0x15);
const NCHK = 12;

function tryL(L) {
  const K0 = [];
  for (let i = 0; i < NCHK; i++) K0.push(((ct[L + i] ^ P[i]) >>> 0));
  const lo = K0[0] * 0x1000000;
  for (let s1 = lo; s1 < lo + 0x1000000; s1++) {
    let s = s1, ok = true;
    for (let i = 1; i < NCHK; i++) {
      s = (Math.imul(s, A) + 1) | 0;
      if ((s >>> 24) !== K0[i]) { ok = false; break; }
    }
    if (ok) return { L, s1: s1 >>> 0 };
  }
  return null;
}

const t0 = Date.now();
const MAXL = Math.min(1600, ct.length - NCHK);
for (let L = 0; L <= MAXL; L++) {
  const hit = tryL(L);
  if (hit) {
    console.log(`命中! L=${hit.L} s1=${hit.s1} (${hit.s1.toString(16)})  耗时 ${Date.now() - t0}ms`);
    // 还原种子并全量验证
    function modinv(a, m) {
      let x = 1n, x2 = 0n, g = BigInt(a), b = BigInt(m);
      while (g) { const q = g / b; [g, b] = [b % g, g]; [x, x2] = [x2, x - q * x2]; }
      return Number(((x % b) + b) % b);
    }
    const Ainv = modinv(A, 0x100000000);
    const s0 = (Math.imul(hit.s1 - 1, Ainv)) | 0;
    console.log(`初始种子 s0 = ${s0} (${(s0 >>> 0).toString(16)})`);
    // 全流验证
    let s = hit.s1;
    let match = 0;
    const n = Math.min(ct.length - hit.L, P.length, 10127);
    for (let i = 0; i < n; i++) {
      if (i > 0) s = (Math.imul(s, A) + 1) | 0;
      if (((s >>> 24) ^ ct[hit.L + i]) === P[i]) match++;
    }
    console.log(`全量验证: ${match}/${n} 字节匹配 (${(match / n * 100).toFixed(1)}%)`);
    process.exit(0);
  }
  if (L % 200 === 0) console.log(`L=${L}... (${Date.now() - t0}ms)`);
}
console.log(`全部 ${MAXL} 个偏移未命中，耗时 ${Date.now() - t0}ms`);
