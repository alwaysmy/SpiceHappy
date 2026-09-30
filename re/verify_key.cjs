const fs = require('fs');
const DELTA = 0x9E3779B9 >>> 0;
const LIB = fs.readFileSync('C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib');
function decBlock(v0, v1, k, rounds) {
  let s = (Math.imul(DELTA, rounds)) >>> 0;
  for (let i = 0; i < rounds; i++) {
    let a = (((v0 << 4) >>> 0) + k[2]) >>> 0;
    a = (a ^ v0) >>> 0; a = (a + s) >>> 0;
    const b = ((v0 >>> 5) + k[3]) >>> 0;
    v1 = (v1 - ((a ^ b) >>> 0)) >>> 0;
    let c = (((v1 << 4) >>> 0) + k[0]) >>> 0;
    c = (c ^ v1) >>> 0; c = (c + s) >>> 0;
    const d = ((v1 >>> 5) + k[1]) >>> 0;
    v0 = (v0 - ((c ^ d) >>> 0)) >>> 0;
    s = (s - DELTA) >>> 0;
  }
  return [v0, v1];
}
const keyFile = Buffer.alloc(16); // 全零密钥
const k = [keyFile.readUInt32LE(0), keyFile.readUInt32LE(4), keyFile.readUInt32LE(8), keyFile.readUInt32LE(12)];
const C = LIB.subarray(0x15);
let out = '';
for (let off = 0; off + 8 <= Math.min(C.length, 256); off += 8) {
  const [p0, p1] = decBlock(C.readUInt32LE(off), C.readUInt32LE(off+4), k, 32);
  const b = Buffer.alloc(8); b.writeUInt32LE(p0,0); b.writeUInt32LE(p1,4);
  out += b.toString('latin1');
}
console.log(JSON.stringify(out));
