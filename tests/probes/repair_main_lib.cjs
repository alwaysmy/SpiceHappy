// repair_main_lib.cjs — strip .subckt blocks from TPS61376_TRANS.lib that are
// also defined in generic_blocks.lib (avoids ill-formed duplicate definitions)
const fs = require('fs');
const MAIN = 'D:/WorkDesigns/3_WorkTools/SpiceHappy/models/ltspice_test/TPS61376_TRANS.lib';
const GEN = 'D:/WorkDesigns/3_WorkTools/SpiceHappy/models/ltspice_test/generic_blocks.lib';

const genLib = fs.readFileSync(GEN, 'latin1');
const inGeneric = new Set();
for (const m of genLib.matchAll(/^\.subckt\s+(\S+)/gim)) inGeneric.add(m[1].toUpperCase());

const lines = fs.readFileSync(MAIN, 'latin1').split(/\r?\n/);
const final = [];
let skipping = false;
let removed = 0;
for (const L of lines) {
  const m = /^\.subckt\s+(\S+)/i.exec(L);
  if (m) {
    if (inGeneric.has(m[1])) {
      skipping = true;
      removed++;
      continue;
    }
    skipping = false;
    final.push(L);
    continue;
  }
  if (skipping) {
    if (/^\.ends/i.test(L)) skipping = false;
    continue;
  }
  final.push(L);
}
fs.writeFileSync(MAIN, final.join('\n'), 'latin1');
console.log('removed', removed, 'duplicate subckt blocks; main lib lines now', final.length);
