import { readFileSync } from 'node:fs';
import { parseRaw } from '../../src/core/raw/parse.ts';
import { measureTran } from '../../src/core/measure/measure.ts';
const raw = parseRaw(readFileSync('BUF634A_ng.raw'));
const p = raw.plots[0];
const names = p.variables.map(v => v.name);
const iIn = names.findIndex(v => v.toLowerCase() === 'v(in)');
const iOut = names.findIndex(v => v.toLowerCase() === 'v(out)');
const t = p.series[0].data;
// 末段平均值: 输入 ±1 方波 50us 半周期, 输出应跟随 ±1
const tailStart = Math.floor(p.nPoints * 0.7);
let outHi = 0, outLo = 0, inHi = 0, inLo = 0, nH = 0, nL = 0;
for (let i = tailStart; i < p.nPoints; i++) {
  if (t[i] % 100e-6 < 50e-6) { outHi += p.series[iOut].data[i]; inHi += p.series[iIn].data[i]; nH++; }
  else { outLo += p.series[iOut].data[i]; inLo += p.series[iIn].data[i]; nL++; }
}
console.log('末段跟随: in avg', (inHi/nH).toFixed(2), '/', (inLo/nL).toFixed(2), '→ out avg', (outHi/nH).toFixed(3), '/', (outLo/nL).toFixed(3), 'V');
