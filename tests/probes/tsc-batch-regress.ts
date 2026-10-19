/**
 * 批量回归：每个 .TSC 跑静态导出 + TINA oracle，比较拓扑/值签名。
 *
 * 用法：
 *   npx tsx tests/probes/tsc-batch-regress.ts <list.txt> <workDir> [--limit N]
 *
 * 产物：
 *   <workDir>/static/<stem>.cir
 *   <workDir>/oracle/<stem>.cir
 *   <workDir>/results.jsonl   # 可断点续跑
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runTinaRunner } from '../../src/cli/tina-run.js';
import { buildTscNetlist } from '../../src/core/tina/tsc-netlist.js';
import { readTscInventory } from '../../src/core/tina/tsc-reader.js';
import { parseDevices, signature } from './netlist-signature.js';

const listPath = process.argv[2]!;
const workDir = path.resolve(process.argv[3]!);
const limitArg = process.argv.indexOf('--limit');
const limit = limitArg >= 0 ? Number(process.argv[limitArg + 1]) : Infinity;

const staticDir = path.join(workDir, 'static');
const oracleDir = path.join(workDir, 'oracle');
mkdirSync(staticDir, { recursive: true });
mkdirSync(oracleDir, { recursive: true });
const resultsPath = path.join(workDir, 'results.jsonl');
const done = new Set<string>();
if (existsSync(resultsPath)) {
  for (const line of readFileSync(resultsPath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as { file?: string };
      if (r.file) done.add(r.file);
    } catch { /* ignore */ }
  }
}

const files = readFileSync(listPath, 'utf8').split(/\r?\n/).filter(Boolean);
const queue = files.filter((f) => !done.has(f)).slice(0, limit);
console.log(`total=${files.length} done=${done.size} queue=${queue.length}`);

let match = 0;
let diff = 0;
let empty = 0;
let oneEmpty = 0;
let error = 0;
const start = Date.now();
let index = 0;
for (const file of queue) {
  index++;
  const stem = createHash('sha1').update(file).digest('hex').slice(0, 12);
  const staticPath = path.join(staticDir, `${stem}.cir`);
  const oraclePath = path.join(oracleDir, `${stem}.cir`);
  const result: Record<string, unknown> = { file, stem };

  try {
    const buf = await readFile(file);
    const inv = readTscInventory(buf);
    // 批量回归只比拓扑/值；给周期波形一个固定 TRAN 让它能展开。
    const built = buildTscNetlist(inv, buf, { extraLines: ['.TRAN 1U 1M'] });
    writeFileSync(staticPath, built.text, 'latin1');
    result.staticComponents = inv.components.length;
    result.staticPolylines = inv.polylines.length;
    result.staticErrors = built.errors;
    result.missingTypes = [...new Set(inv.components.map((c) => c.typeId))].sort((a, b) => a - b);

    if (!existsSync(oraclePath) || readFileSync(oraclePath).length === 0) {
      const run = await runTinaRunner(file, {
        export: oraclePath,
        analysis: 'none',
        exportCmd: '0x19',
        timeout: '60',
      });
      if (run.code !== 0 || !existsSync(oraclePath)) {
        result.status = 'ERROR';
        result.error = `TINA export exit=${run.code}: ${run.log.split('\n').slice(-3).join(' | ')}`;
        error++;
      }
    }

    if (result.status !== 'ERROR') {
      const sDev = parseDevices(built.text);
      const oDev = parseDevices(readFileSync(oraclePath, 'latin1'));
      result.staticDevices = sDev.length;
      result.oracleDevices = oDev.length;
      if (sDev.length === 0 && oDev.length === 0) {
        result.status = 'EMPTY';
        empty++;
      } else if (sDev.length === 0 || oDev.length === 0) {
        result.status = 'ONE_EMPTY';
        oneEmpty++;
      } else {
        const same = signature(sDev) === signature(oDev);
        result.status = same ? 'MATCH' : 'DIFF';
        if (same) match++; else diff++;
      }
    }
  } catch (err) {
    result.status = 'ERROR';
    result.error = (err as Error).message;
    error++;
  }

  writeFileSync(resultsPath, `${JSON.stringify(result)}\n`, { flag: 'a' });
  if (index % 5 === 0 || index === queue.length) {
    const sec = ((Date.now() - start) / 1000).toFixed(0);
    console.log(`[${index}/${queue.length}] match=${match} diff=${diff} empty=${empty} one_empty=${oneEmpty} error=${error} (${sec}s) ${path.basename(file)}`);
  }
}
console.log(`DONE match=${match} diff=${diff} empty=${empty} one_empty=${oneEmpty} error=${error} elapsed=${((Date.now() - start) / 1000).toFixed(0)}s`);
