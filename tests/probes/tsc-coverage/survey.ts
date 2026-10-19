/**
 * task-16 全量静态 survey：1482 个 TSC 的版本/大小/类型分布 + 静态构建状态。
 * 输出：audit/scratch/tsc-coverage/survey.json
 */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  readTscInventory,
} from '../../../src/core/tina/tsc-reader.js';
import { buildTscNetlist } from '../../../src/core/tina/tsc-netlist.js';
import { readTscTinaVersion } from '../../../src/core/tina/tsc.js';

const BASE = process.env['TSC_COVERAGE_DIR'] ?? path.resolve(import.meta.dirname, '../../../../../audit/scratch/tsc-coverage');
const EX = process.env['TSC_TINA_EXAMPLES'] ?? 'D:/Program Files (x86)/DesignSoft/Tina 9 - TI/EXAMPLES';
const OUT = process.argv[2] ?? path.join(BASE, 'survey.json');

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else if (e.name.toLowerCase().endsWith('.tsc')) out.push(p);
  }
  return out;
}

interface Row {
  file: string;
  rel: string;
  topDir: string;
  bytes: number;
  version: string | null;
  comps: number;
  polylines: number;
  typeIds: number[];
  buildErrors: string[];
  buildWarnings: number;
  deviceLines: number;
}

async function main() {
  const files = (await walk(EX)).sort();
  const rows: Row[] = [];
  for (const file of files) {
    const rel = path.relative(EX, file);
    const topDir = rel.split(path.sep)[0]!;
    const buf = await readFile(file);
    const row: Row = {
      file, rel, topDir, bytes: buf.length, version: readTscTinaVersion(buf),
      comps: 0, polylines: 0, typeIds: [], buildErrors: [], buildWarnings: 0, deviceLines: 0,
    };
    try {
      const inv = readTscInventory(buf);
      row.comps = inv.components.length;
      row.polylines = inv.polylines.length;
      row.typeIds = [...new Set(inv.components.map((c) => c.typeId))].sort((a, b) => a - b);
      const built = buildTscNetlist(inv, buf, { extraLines: ['.TRAN 1U 1M'] });
      row.buildErrors = built.errors;
      row.buildWarnings = built.warnings.length;
      row.deviceLines = built.text.split(/\r?\n/).filter((l) => l && !l.startsWith('.') && !l.startsWith('*')).length;
    } catch (err) {
      row.buildErrors = [`THROW ${(err as Error).message}`];
    }
    rows.push(row);
  }
  await writeFile(OUT, JSON.stringify({ ex: EX, total: rows.length, rows }, null, 1));

  const byVersion = new Map<string, number>();
  for (const r of rows) {
    const v = r.version ? r.version.split('.')[0] + '.x' : '(none)';
    byVersion.set(v, (byVersion.get(v) ?? 0) + 1);
  }
  const typeHist = new Map<number, number>();
  for (const r of rows) for (const t of r.typeIds) typeHist.set(t, (typeHist.get(t) ?? 0) + 1);
  console.log('total=', rows.length);
  console.log('versions=', [...byVersion].sort((a, b) => a[0].localeCompare(b[0])));
  console.log('comps0=', rows.filter((r) => r.comps === 0).length,
    'build_errors=', rows.filter((r) => r.buildErrors.length > 0).length,
    'build_ok=', rows.filter((r) => r.buildErrors.length === 0 && r.comps > 0).length);
  console.log('typeIds(by files)=', [...typeHist].sort((a, b) => b[1] - a[1]));
  console.log('topDirs=', [...new Set(rows.map((r) => r.topDir))].length);
}

main().catch((e) => { console.error(e); process.exit(1); });



