import { readFileSync } from 'node:fs';
import { parseRaw } from '../../src/core/raw/parse.ts';
const raw = parseRaw(readFileSync('TPS61376_tran.raw'));
const p = raw.plots[0];
const names = plot_vars(p);
function plot_vars(plot) { return plot.variables.map(v => v.name); }
console.log('points:', p.nPoints, 'vars:', names.length);
const t = p.series[0];
console.log('t end:', (t.data[p.nPoints-1]*1e6).toFixed(0), 'us');
for (const want of ['v(vout)', 'v(sw)']) {
  const i = names.findIndex(v => v.toLowerCase() === want);
  if (i >= 0) {
    const s = p.series[i];
    let mn = 1e9, mx = -1e9;
    for (let k = Math.floor(p.nPoints/2); k < p.nPoints; k++) {
      const v = s.data[k];
      if (v < mn) mn = v; if (v > mx) mx = v;
    }
    console.log(want, '半程后范围:', mn.toFixed(2), '..', mx.toFixed(2), 'V');
  } else console.log(want, 'not saved; have:', names.slice(0, 20).join(','));
}
