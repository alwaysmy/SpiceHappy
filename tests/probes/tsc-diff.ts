/**
 * 开发期差分工具：比较静态导出的网表与 TINA oracle 网表的拓扑/器件值。
 * 用法：npx tsx tests/probes/tsc-diff.ts <static.cir> <oracle.cir>
 */
import { readFileSync } from 'node:fs';
import { parseDevices, signature } from './netlist-signature.js';

const [staticPath, oraclePath] = process.argv.slice(2);
if (!staticPath || !oraclePath) {
  console.error('usage: tsx tests/probes/tsc-diff.ts <static.cir> <oracle.cir>');
  process.exit(2);
}
const a = parseDevices(readFileSync(staticPath, 'latin1'));
const b = parseDevices(readFileSync(oraclePath, 'latin1'));
if (process.env.TSC_DIFF_VERBOSE) {
  console.log('static devices', a);
  console.log('oracle devices', b);
}
const sa = signature(a);
const sb = signature(b);
console.log(`static: ${a.length} devices  ${sa}`);
console.log(`oracle: ${b.length} devices  ${sb}`);
console.log(sa === sb ? 'MATCH (topology + values modulo node/device names)' : 'DIFF');
process.exitCode = sa === sb ? 0 : 1;
