// debug metric comparison — run via: npx tsx tests/probes/dbg-compare.ts
import { readFileSync } from 'node:fs';
import { parseRaw } from '../../src/core/raw/parse.js';
import { extractMetrics } from '../../src/core/validate/metrics.js';
import { compareSolverMetrics } from '../../src/core/validate/compare.js';

const lt = extractMetrics(parseRaw(readFileSync('examples/smoke/ltspice/rc_ac.raw')));
const ng = extractMetrics(parseRaw(readFileSync('examples/smoke/ngspice/rc_ac.raw')));
console.log('lt:', JSON.stringify(lt.plots.map((p) => p.kind + ':' + Object.keys(p.variables).join(','))));
console.log('ng:', JSON.stringify(ng.plots.map((p) => p.kind + ':' + Object.keys(p.variables).join(','))));
const cmp = compareSolverMetrics('ltspice', 'ngspice', lt, ng);
console.log('verdict:', cmp.verdict, 'n=', cmp.metrics.length);
console.log(cmp.metrics.map((m) => m.variable + ':' + m.metric + '=' + m.verdict).join(' '));
