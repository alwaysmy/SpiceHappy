import { readFileSync } from 'node:fs';
import { parseRaw } from '../../src/core/raw/parse.ts';
import { measureAc } from '../../src/core/measure/measure.ts';

for (const n of ['BUF634A', 'OPAx189', 'OPA891', 'OPA892']) {
  const raw = parseRaw(readFileSync(n + '_ac.raw'));
  const plot = raw.plots[0];
  const names = plot.variables.map(v => v.name);
  const voutIdx = names.findIndex(v => v.toLowerCase().startsWith('v(out)'));
  if (voutIdx < 0) {
    console.log(n + ': no v(out); vars = ' + names.join(', '));
    continue;
  }
  const m = measureAc(plot, voutIdx);
  if (!m) {
    console.log(n + ': measure null');
    continue;
  }
  const bw = m.bandwidth3dB ? (m.bandwidth3dB / 1e6).toFixed(2) + ' MHz' : '> 100 MHz';
  const gbw = m.unityGainFreq ? (m.unityGainFreq / 1e6).toFixed(0) + ' MHz' : '> 100 MHz';
  console.log(n + ': pts=' + plot.nPoints + '  low-freq gain=' + m.gainDbAtDcEdge.toFixed(1) + ' dB  BW(-3dB)=' + bw + '  GBW~' + gbw);
}
