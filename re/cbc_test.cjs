const fs = require('fs');
const DELTA = 0x9E3779B9 >>> 0;
const LIB = fs.readFileSync('C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib');
const key = Buffer.from('45f88b3783c0046bc00c8b4e64ff3418', 'hex');
const k = [key.readUInt32LE(0), key.readUInt32LE(4), key.readUInt32LE(8), key.readUInt32LE(12)];
function dec(v0, v1, k, rounds) {
  let s = (Math.imul(DELTA, rounds)) >>> 0;
  for (let i = 0; i < rounds; i++) {
    let a = (((v0 << 4) >>> 0) + k[2]) >>> 0; a = (a ^ v0) >>> 0; a = (a + s) >>> 0;
    const b = ((v0 >>> 5) + k[3]) >>> 0;
    v1 = (v1 - ((a ^ b) >>> 0)) >>> 0;
    let c = (((v1 << 4) >>> 0) + k[0]) >>> 0; c = (c ^ v1) >>> 0; c = (c + s) >>> 0;
    const d = ((v1 >>> 5) + k[1]) >>> 0;
    v0 = (v0 - ((c ^ d) >>> 0)) >>> 0;
    s = (s - DELTA) >>> 0;
  }
  return [v0, v1];
}
const C = LIB.subarray(0x15);
// CBC: P[i] = D(C[i]) ^ C[i-1]  (i>=1)
let out = Buffer.alloc(0);
for (let i = 1; i < 100 && (i*8+8) <= C.length; i++) {
  const [p0, p1] = dec(C.readUInt32LE(i*8), C.readUInt32LE(i*8+4), k, 16);
  const b = Buffer.alloc(8);
  b.writeUInt32LE((p0 ^ C.readUInt32LE((i-1)*8)) >>> 0, 0);
  b.writeUInt32LE((p1 ^ C.readUInt32LE((i-1)*8+4)) >>> 0, 4);
  out = Buffer.concat([out, b]);
}
console.log('CBC:', JSON.stringify(out.toString('latin1').slice(0, 200)));
const pr = [...out].filter(x => (x >= 0x20 && x < 0x7f) || x === 9 || x === 10 || x === 13).length;
console.log(`CBC 可打印率: ${(pr / out.length * 100).toFixed(1)}%`);

// 已知明文对照: pt_base 核心前 200B
const pt = fs.readFileSync('D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/pt_base.bin');
console.log('已知明文头:', JSON.stringify(pt.toString('latin1').slice(0, 60)));
