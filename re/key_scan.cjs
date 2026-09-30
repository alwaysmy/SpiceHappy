// 离线密钥扫描: 对 dump 的每个 4 对齐 16B 窗口, 用精确 TEA 变体解 C[0:8],
// 结果命中任一候选明文首块即中。
// 候选首块: TI 库文件可能的开头 8 字节。
const fs = require('fs');
const DUMP = fs.readFileSync('D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/tina_mem_dump.bin');
const LIB = fs.readFileSync('C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib');
const C = LIB.subarray(0x15);
const DELTA = 0x9E3779B9 >>> 0;
const A = 0x9E3779B9;

// 候选明文首块
const candTexts = [
  '* PSpice', '* DAC8820', 'Texas In', '.SUBCKT ', 'SUBCKT D',
  '* ------', '(C) Copy', 'Copyright', '* PSpice M'.slice(0, 8), '--------',
];
const cands = candTexts.map(t => {
  const b = Buffer.alloc(8);
  b.write(t, 0, 8, 'latin1');
  return b;
});

const c0 = C.readUInt32LE(0), c1 = C.readUInt32LE(4);

function decryptBlock(k0, k1, k2, k3, rounds) {
  let v0 = c0, v1 = c1;
  let s = (DELTA * rounds) >>> 0;
  for (let i = 0; i < rounds; i++) {
    // v1 -= ((((v0<<4)+k2) ^ v0) + s) ^ ((v0>>5)+k3)
    let a = (((v0 << 4) >>> 0) + k2) >>> 0;
    a = (a ^ v0) >>> 0;
    a = (a + s) >>> 0;
    const b = ((v0 >>> 5) + k3) >>> 0;
    v1 = (v1 - ((a ^ b) >>> 0)) >>> 0;
    // v0 -= ((((v1<<4)+k0) ^ v1) + s) ^ ((v1>>5)+k1)
    let c = (((v1 << 4) >>> 0) + k0) >>> 0;
    c = (c ^ v1) >>> 0;
    c = (c + s) >>> 0;
    const d = ((v1 >>> 5) + k1) >>> 0;
    v0 = (v0 - ((c ^ d) >>> 0)) >>> 0;
    s = (s - DELTA) >>> 0;
  }
  return [v0, v1];
}

// 预解析候选为 dword 对
const candPairs = cands.map(b => [b.readUInt32LE(0), b.readUInt32LE(4)]);

const t0 = Date.now();
let tried = 0;
for (let off = 0; off + 16 <= DUMP.length; off += 4) {
  const k0 = DUMP.readUInt32LE(off), k1 = DUMP.readUInt32LE(off + 4),
        k2 = DUMP.readUInt32LE(off + 8), k3 = DUMP.readUInt32LE(off + 12);
  const [p0, p1] = decryptBlock(k0, k1, k2, k3, 32);
  tried++;
  for (const [q0, q1] of candPairs) {
    if (p0 === q0 && p1 === q1) {
      console.log(`命中! dump 偏移 ${off.toString(16)} 密钥: ${k0.toString(16)} ${k1.toString(16)} ${k2.toString(16)} ${k3.toString(16)}`);
      process.exit(0);
    }
  }
  if (tried % 2000000 === 0) console.log(`... ${tried} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
}
console.log(`扫描完成 ${tried} 个候选, 未命中 (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
