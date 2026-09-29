// add_series_r.cjs — insert 1mΩ series R after each VF_F1 0V sense source
// (LTspice reports VF_F1 ∥ V_V17 over-defined; series R breaks the singularity,
//  electrically negligible: sense path impedance 1mΩ vs circuit kΩ levels)
const fs = require('fs');
const p = 'D:/WorkDesigns/3_WorkTools/SpiceHappy/models/ltspice_test/TPS61376_TRANS.lib';
let s = fs.readFileSync(p, 'latin1');
const lines = s.split(/\r?\n/);
const out = [];
let n = 0;
const re = /^VF_F1\s+1\s+2\s+0V\s*$/i;
for (const L of lines) {
  if (re.test(L.trim())) {
    n++;
    out.push('VF_F1 1 2a' + n + ' 0V');
    out.push('R_VF_F1_SER' + n + ' 2a' + n + ' 2 1m');
  } else {
    out.push(L);
  }
}
fs.writeFileSync(p, out.join('\r\n'), 'latin1');
console.log('series R added to', n, 'VF_F1 instances');
