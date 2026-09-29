// 暴力搜 LCG 种子: seed*0x08088405+1, 输出=seed>>>24
// 验证 K = C ^ P 是否为 Delphi LCG 流
const fs = require('fs');
const C = fs.readFileSync('C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib');
const P = fs.readFileSync('D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/pt_base.bin');
const A = 0x08088405;

const ct = C.subarray(0x15);            // 跳过 '<Encrypted Library>\n\r'
const n = Math.min(ct.length, P.length, 2048);
console.log(`密文 ${ct.length} B, 明文 ${P.length} B, 校验 ${n} B`);

// 目标密钥流前 12 字节
const K0 = [];
for (let i = 0; i < 12; i++) K0.push((ct[i] ^ P[i]) >>> 0);
console.log('K 前12:', K0.map(b => b.toString(16).padStart(2, '0')).join(' '));

const t0 = Date.now();
let found = null;
// s1 = 第一次 LCG 输出后的状态; K0[0] = s1 >>> 24 → s1 ∈ [K0[0]<<24, +1<<24)
const lo = K0[0] * 0x1000000;
for (let s1 = lo; s1 < lo + 0x1000000; s1++) {
  // 验证后续字节
  let s = s1;
  let ok = true;
  for (let i = 1; i < 12; i++) {
    s = (Math.imul(s, A) + 1) | 0;
    if ((s >>> 24) !== K0[i]) { ok = false; break; }
  }
  if (ok) {
    found = s1;
    console.log(`命中: s1 = ${s1} (${(s1 >>> 0).toString(16)})  耗时 ${Date.now() - t0}ms`);
    // 还原 s0: s1 = s0*A+1 → s0 = (s1-1) * A^-1 mod 2^32
    // A 的模逆
    let inv = 1;
    for (let i = 0; i < 32; i++) inv = Math.imul(inv, A);  // A^(2^32-1) 不行,用扩展欧几里得
    function modinv(a, m) {
      let [x, y, g] = [1n, 0n, BigInt(a)];
      let [x2, y2] = [0n, 1n];
      let b = BigInt(m);
      while (g) {
        const q = g / b; [g, b] = [b % g, g];
        [x, x2] = [x2, x - q * x2]; [y, y2] = [y2, y - q * y2];
      }
      return Number(((x % BigInt(m)) + BigInt(m)) % BigInt(m));
    }
    const Ainv = modinv(A, 0x100000000);
    const s0 = (Math.imul(s1 - 1, Ainv)) | 0;
    console.log(`初始种子 s0 = ${s0} (${(s0 >>> 0).toString(16)})`);
    break;
  }
}
if (!found) console.log(`未找到（对齐假设错误或算法不同），耗时 ${Date.now() - t0}ms`);
