const fs = require('fs');
const DELTA = 0x9E3779B9 >>> 0;
function encBlock(v0, v1, k, rounds) {
  let s = 0 >>> 0;
  for (let i = 0; i < rounds; i++) {
    s = (s + DELTA) >>> 0;
    let a = (((v1 << 4) >>> 0) + k[0]) >>> 0;
    a = (a ^ v1) >>> 0; a = (a + s) >>> 0;
    const b = ((v1 >>> 5) + k[1]) >>> 0;
    v0 = (v0 + ((a ^ b) >>> 0)) >>> 0;
    let c = (((v0 << 4) >>> 0) + k[2]) >>> 0;
    c = (c ^ v0) >>> 0; c = (c + s) >>> 0;
    const d = ((v0 >>> 5) + k[3]) >>> 0;
    v1 = (v1 + ((c ^ d) >>> 0)) >>> 0;
  }
  return [v0, v1];
}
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
// 往返测试
const k = [0x12345678, 0x9abcdef0, 0x0fedcba9, 0x87654321];
let v = [0x11223344, 0x55667788];
const e = encBlock(v[0], v[1], k, 32);
const d = decBlock(e[0], e[1], k, 32);
console.log('往返:', d[0] === v[0] && d[1] === v[1] ? 'OK ✓' : `FAIL ${d.map(x=>x.toString(16))}`);
// 顺带: 下载好的 LIB 里可能存在的第一个块也做个直解打印(密钥=全零) 看输出形状
const LIB = fs.readFileSync('C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib');
const C = LIB.subarray(0x15);
const z = decBlock(C.readUInt32LE(0), C.readUInt32LE(4), [0,0,0,0], 32);
const zb = Buffer.alloc(8); zb.writeUInt32LE(z[0],0); zb.writeUInt32LE(z[1],4);
console.log('零密钥试解首块:', zb.toString('latin1'));
