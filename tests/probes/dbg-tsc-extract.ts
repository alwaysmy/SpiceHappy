import { extractSpiceFromTsc } from '../../src/core/tina/tsc.js';
import { writeFileSync } from 'node:fs';

const SRC = 'D:/WorkDesigns/3_WorkTools/SpiceHappy/tests/fixtures/dac8820.tsc';
const r = await extractSpiceFromTsc(SRC);
console.log('lines:', r.lines.length);
for (const l of r.lines.slice(0, 30)) console.log(JSON.stringify(l.slice(0, 90)));
writeFileSync('re/dac8820_embedded.txt', r.lines.join('\n'), 'utf8');
console.log('written re/dac8820_embedded.txt');
