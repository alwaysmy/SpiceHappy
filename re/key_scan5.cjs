const fs = require('fs');
const DELTA = 0x9E3779B9 >>> 0;
const DUMP = fs.readFileSync('D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/good_dump.bin');
const LIB = fs.readFileSync('C:/Program Files (x86)/DesignSoft/Tina 9 - TI/SPICELIB/DAC882X.lib');
const c0 = LIB.readUInt32LE(0x15), c1 = LIB.readUInt32LE(0x19);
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
function printable8(p0, p1) {
  let n = 0;
  for (let i = 0; i < 4; i++) {
    for (const byte of [(p0 >> (8*i)) & 0xff, (p1 >> (8*i)) & 0xff]) {
      if ((byte >= 0x20 && byte < 0x7f) || byte === 9 || byte === 10 || byte === 13) n++;
    }
  }
  return n;
}
const t0 = Date.now();
for (const rounds of [32, 64, 16]) {
  for (let off = 0; off + 16 <= DUMP.length; off += 1) {
    const k = [DUMP.readUInt32LE(off), DUMP.readUInt32LE(off+4), DUMP.readUInt32LE(off+8), DUMP.readUInt32LE(off+12)];
    const [p0, p1] = decBlock(c0, c1, k, rounds);
    if (printable8(p0, p1) < 8) continue;
    // 验证: 第 2、3 块也必须全可打印
    const [q0, q1] = decBlock(LIB.readUInt32LE(0x15+8), LIB.readUInt32LE(0x15+12), k, rounds);
    const [r0, r1] = decBlock(LIB.readUInt32LE(0x15+16), LIB.readUInt32LE(0x15+20), k, rounds);
    if (printable8(q0, q1) >= 7 && printable8(r0, r1) >= 7) {
      const tot = printable8(p0,p1)+printable8(q0,q1)+printable8(r0,r1);
      if (tot < 23) continue;
      console.log(`强命中! rounds=${rounds} off=${off.toString(16)} key=${k.map(x=>x.toString(16).padStart(8,'0')).join(' ')} printable=${tot}/24`);
      const kb = Buffer.alloc(16);
      k.forEach((x, i) => kb.writeUInt32LE(x, i*4));
      fs.appendFileSync('D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/key_hits.txt',
        `rounds=${rounds} off=${off.toString(16)} key=${kb.toString('hex')}
`);
      // 不退出, 继续收集
    }
  }
  console.log(`rounds=${rounds} 完成 (${((Date.now()-t0)/1000).toFixed(0)}s)`);
}
console.log(`全扫未命中 (${((Date.now()-t0)/1000).toFixed(0)}s)`);
