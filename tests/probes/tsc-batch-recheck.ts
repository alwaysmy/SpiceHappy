/**
 * 对已缓存的 batch 结果重新按“非空 + 拓扑签名”判定，不重新调用 TINA。
 * 用法：npx tsx tests/probes/tsc-batch-recheck.ts <workdir>
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseDevices, signature } from './netlist-signature.js';

const workDir = path.resolve(process.argv[2]!);
const resultsPath = path.join(workDir, 'results.jsonl');
const rows = readFileSync(resultsPath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l) as Record<string, unknown>);
const counts: Record<string, number> = {};
const out: Array<Record<string, unknown>> = [];

for (const r of rows) {
  if (r.status === 'ERROR') { counts.ERROR = (counts.ERROR ?? 0) + 1; out.push(r); continue; }
  const staticPath = path.join(workDir, 'static', `${r.stem}.cir`);
  const oraclePath = path.join(workDir, 'oracle', `${r.stem}.cir`);
  try {
    const s = parseDevices(readFileSync(staticPath, 'latin1'));
    const o = parseDevices(readFileSync(oraclePath, 'latin1'));
    let status: string;
    if (s.length === 0 && o.length === 0) status = 'EMPTY';
    else if (s.length === 0 || o.length === 0) status = 'ONE_EMPTY';
    else status = signature(s) === signature(o) ? 'MATCH' : 'DIFF';
    counts[status] = (counts[status] ?? 0) + 1;
    out.push({ ...r, staticDevices: s.length, oracleDevices: o.length, status });
  } catch (err) {
    counts.ERROR = (counts.ERROR ?? 0) + 1;
    out.push({ ...r, status: 'ERROR', error: (err as Error).message });
  }
}

writeFileSync(path.join(workDir, 'results.rechecked.jsonl'), `${out.map((r) => JSON.stringify(r)).join('\n')}\n`);
console.log('total', rows.length, counts);
for (const status of ['MATCH', 'DIFF', 'EMPTY', 'ONE_EMPTY', 'ERROR']) {
  if (!counts[status]) continue;
  console.log(`\n${status}:`);
  for (const r of out.filter((x) => x.status === status).slice(0, 20)) {
    console.log(' ', String(r.file).split('\\').pop());
  }
}
