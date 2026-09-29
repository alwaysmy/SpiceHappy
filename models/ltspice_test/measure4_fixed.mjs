import { readFileSync } from 'node:fs';
import { parseRaw } from '../../src/core/raw/parse.ts';
import { measureAc } from '../../src/core/measure/measure.ts';
// 全部四个模型 + plotwinsize=0 固定 stride 验证
for (const n of ['BUF634A', 'OPAx189', 'OPA891', 'OPA892']) {
  let net = readFileSync(n + '_ac.net', 'utf8');
  if (!net.includes('plotwinsize')) {
    net = net.replace('.include ' + n + '.lib', '.options plotwinsize=0\n.include ' + n + '.lib');
    fs.writeFileSync(n + '_ac.net', net);
  }
}
function fs() {}
console.log('placeholder');
