// scan_tps61376_reg.mjs — stream-scan ASCII raw, bucket-sample vout/fb
import { openSync, readSync, closeSync, fstatSync } from 'node:fs';
const FILE = 'D:/WorkDesigns/3_WorkTools/SpiceHappy/models/ltspice_test/TPS61376_reg.raw';
const fd = openSync(FILE, 'r');
const head = Buffer.alloc(100000);
const hn = readSync(fd, head, 0, 100000, 0);
const s8 = head.subarray(0, hn).toString('latin1');
const vIdx = s8.indexOf('Values:');
const dataStart = s8.indexOf('\n', vIdx) + 1;
const varNames = [];
for (const m of s8.matchAll(/\t(\d+)\t([^\t\r\n]+)\t/g)) varNames[+m[1]] = m[2].toLowerCase();
const iVout = varNames.indexOf('v(vout)');
const iFb = varNames.indexOf('v(fb)');
const nVars = varNames.filter(Boolean).length;
console.log('dataStart', dataStart, 'nVars', nVars, 'iVout', iVout, 'iFb', iFb);

const size = fstatSync(fd).size;
let pos = dataStart;
const buf = Buffer.alloc(32 * 1024 * 1024);
let carry = '';
let ptIdx = -1, varIdx = 0, t = 0, vout = 0, fb = 0;
const buckets = new Map();
let count = 0;
while (pos < size) {
  const len = Math.min(buf.length, size - pos);
  const nn = readSync(fd, buf, 0, len, pos);
  if (nn <= 0) break;
  const chunk = carry + buf.subarray(0, nn).toString('latin1');
  const lines = chunk.split('\n');
  carry = lines.pop();
  for (const line of lines) {
    const L = line.replace(/\r$/, '');
    if (ptIdx === -1) {
      const m = /^(\d+)\t\t(.+)$/.exec(L);
      if (m) { ptIdx = +m[1]; varIdx = 0; t = parseFloat(m[2]); }
    } else {
      const v = parseFloat(L.trim());
      if (varIdx === iVout) vout = v;
      if (varIdx === iFb) fb = v;
      varIdx++;
      if (varIdx >= nVars) {
        ptIdx = -1;
        count++;
        const b = Math.floor((t * 1e3) / 0.05);
        buckets.set(b, { t: t * 1e3, vout, fb });
      }
    }
  }
  pos += nn;
}
closeSync(fd);
console.log('points:', count, 'buckets:', buckets.size);
const keys = [...buckets.keys()].sort((a, b) => a - b);
const step = Math.max(1, Math.floor(keys.length / 30));
for (let i = 0; i < keys.length; i += step) {
  const s = buckets.get(keys[i]);
  console.log('  t=' + s.t.toFixed(3) + 'ms  vout=' + s.vout.toFixed(3) + 'V  fb=' + s.fb.toFixed(4) + 'V');
}
