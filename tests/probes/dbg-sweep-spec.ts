import { parseSweepSpec } from '../../src/cli/sweep.js';
import { expandSweep, formatValue } from '../../src/core/sweep/sweep.js';

const spec = parseSweepSpec('Rval=log:1k:100k:3');
console.log('parsed:', JSON.stringify(spec));
const values = expandSweep(spec);
console.log('values(formatted):', values.map(formatValue).join(' '));
console.log('values(raw):', values.join(' '));
