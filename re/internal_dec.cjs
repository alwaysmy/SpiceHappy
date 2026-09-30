const fs = require('fs');
const blob = fs.readFileSync('D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/libpipe_DAC8820.bin');
const DELTA = 0x9E3779B9 >>> 0;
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
const C = blob.subarray(0x5b771b9, 0x5b771b9 + 56);  // 7 块
for (const [kname, hex] of [
  ['good_dump 命中', '45f88b3783c0046bc00c8b4e64ff3418'],
  ['静态 blob[0:16]', 'b7b8aabb264b06f97086b0e4560429cc'],
  ['静态 blob[16:32]', 'bf55ea4eef59261819b0037c298ce277'],
]) {
  const kb = Buffer.from(hex, 'hex');
  const k = [kb.readUInt32LE(0), kb.readUInt32LE(4), kb.readUInt32LE(8), kb.readUInt32LE(12)];
  for (const rounds of [16, 32]) {
    let out = '';
    for (let off = 0; off + 8 <= C.length; off += 8) {
      const [p0, p1] = dec(C.readUInt32LE(off), C.readUInt32LE(off + 4), k, rounds);
      const b = Buffer.alloc(8); b.writeUInt32LE(p0 >>> 0, 0); b.writeUInt32LE(p1 >>> 0, 4);
      out += b.toString('latin1');
    }
    const pr = [...out].filter(x => (x >= ' ' && x < '\x7f') || x === '\n' || x === '\r' || x === '\t').length;
    console.log(`${kname} r=${rounds}: ${pr}/56 ${JSON.stringify(out.slice(0, 56))}`);
  }
}
