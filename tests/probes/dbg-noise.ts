import { readFileSync } from 'node:fs';
import { parseRaw } from '../../src/core/raw/parse.js';
const p = parseRaw(readFileSync('examples/tia-ada4530-composite/noise_check.raw')).plots[0];
const names = p.variables.map((v) => v.name);
console.log('noise 变量:', names.filter((n) => /noise|gain/i.test(n)).join(' | '));
console.log('全部前 8:', names.slice(0, 8).join(' | '));
// 抽 i(inoise) 和 v(onoise) 的频点值
const fi = names.findIndex((n) => n.toLowerCase() === 'frequency');
const iv = names.findIndex((n) => n.toLowerCase() === 'v(onoise)');
const ii = names.findIndex((n) => n.toLowerCase() === 'i(inoise)');
const ig = names.findIndex((n) => n.toLowerCase() === 'gain');
console.log('idx:', { fi, iv, ii, ig });
const f = p.series[fi].data;
const spot = (idx: number, target: number) => {
  for (let i2 = 1; i2 < p.nPoints; i2++) {
    if (f[i2 - 1]! <= target && f[i2]! >= target) return p.series[idx].data[i2]!;
  }
  return NaN;
};
for (const ft of [0.1, 1, 10, 100, 1000, 10000]) {
  console.log(`  f=${ft}Hz  v(onoise)=${(spot(iv, ft) * 1e9).toFixed(1)} nV/rthz  i(inoise)=${(spot(ii, ft) * 1e15).toFixed(2)} fA/rthz  gain=${spot(ig, ft).toExponential(3)}`);
}
