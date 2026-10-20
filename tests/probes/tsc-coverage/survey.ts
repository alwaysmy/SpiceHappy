/**
 * 全量静态 survey（task-24）：1482 个 TSC 的版本/大小/typeId 分布 + 静态构建状态。
 *
 * 同时给出两套构建结果：
 *   - baseline：`decodeAnalysis:false` + 强制 `.TRAN 1U 1M`（task-16/19 的研究口径）
 *   - decoded ：使用 TSC 尾部记录解码出的分析卡（task-24 新口径）
 * 便于对比 error 数变化，而不依赖旧代码。
 *
 * 用法：npx tsx tests/probes/tsc-coverage/survey.ts [out.json]
 */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readTscInventory } from '../../../src/core/tina/tsc-reader.js';
import { buildTscNetlist } from '../../../src/core/tina/tsc-netlist.js';
import { readTscTinaVersion } from '../../../src/core/tina/tsc.js';

const EX = process.env['TSC_TINA_EXAMPLES'] ?? 'D:/Program Files (x86)/DesignSoft/Tina 9 - TI/EXAMPLES';
const BASE = process.env['TSC_COVERAGE_DIR'] ?? path.resolve(import.meta.dirname, '../../../../../audit/scratch/tsc-coverage');
const OUT = process.argv[2] ?? path.join(BASE, 'survey-task24.json');

/** 已显式处理的 typeId（含分析解码/仪器跳过）+ 已识别但 fail-closed 的类型。 */
const HANDLED = new Set([2, 3, 4, 5, 6, 9, 10, 11, 13, 14, 15, 16, 23, 33, 34, 37, 57, 58, 67]);
const SKIPPED = new Set([12, 32, 35, 43, 44, 46, 47, 52, 59, 60, 61, 64, 81, 83, 86, 87, 88, 89, 96, 161]);
const IDENTIFIED = new Set([20]);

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
  /** 新口径（TSC 分析解码）的构建错误。 */
  buildErrors: string[];
  /** 旧口径（强制 .TRAN 1U 1M、不解码分析）的构建错误。 */
  baselineErrors: string[];
  buildWarnings: number;
  deviceLines: number;
  analyses: string[];
  /** 解码出的分析卡是否为周期波形展开提供了 stop。 */
  analysisDecoded: boolean;
  /** 不在 HANDLED/SKIPPED/IDENTIFIED 里的 typeId（v1 未覆盖）。 */
  unsupportedTypeIds: number[];
}

async function main(): Promise<void> {
  const files = (await walk(EX)).sort();
  const rows: Row[] = [];
  for (const file of files) {
    const rel = path.relative(EX, file);
    const topDir = rel.split(path.sep)[0]!;
    const buf = await readFile(file);
    const row: Row = {
      file, rel, topDir, bytes: buf.length, version: readTscTinaVersion(buf),
      comps: 0, polylines: 0, typeIds: [], buildErrors: [], baselineErrors: [],
      buildWarnings: 0, deviceLines: 0, analyses: [], analysisDecoded: false, unsupportedTypeIds: [],
    };
    try {
      const inv = readTscInventory(buf);
      row.comps = inv.components.length;
      row.polylines = inv.polylines.length;
      row.typeIds = [...new Set(inv.components.map((c) => c.typeId))].sort((a, b) => a - b);
      const baseline = buildTscNetlist(inv, buf, { extraLines: ['.TRAN 1U 1M'], decodeAnalysis: false });
      const built = buildTscNetlist(inv, buf, {});
      row.baselineErrors = baseline.errors;
      row.buildErrors = built.errors;
      row.buildWarnings = built.warnings.length;
      row.deviceLines = built.text.split(/\r?\n/).filter((l) => l && !l.startsWith('.') && !l.startsWith('*')).length;
      row.analyses = built.analyses;
      row.analysisDecoded = Boolean(built.decodedAnalysis.tran || built.decodedAnalysis.ac);
      row.unsupportedTypeIds = row.typeIds.filter((t) => !HANDLED.has(t) && !SKIPPED.has(t) && !IDENTIFIED.has(t));
    } catch (err) {
      row.buildErrors = [`THROW ${(err as Error).message}`];
      row.baselineErrors = row.buildErrors;
    }
    rows.push(row);
  }
  await writeFile(OUT, JSON.stringify({ ex: EX, total: rows.length, rows }, null, 1));

  const pat = (re: RegExp, key: 'buildErrors' | 'baselineErrors' = 'buildErrors'): number =>
    rows.filter((r) => r[key].some((e) => re.test(e))).length;
  const byVersion = new Map<string, number>();
  for (const r of rows) {
    const v = r.version ? r.version.split('.')[0] + '.x' : '(none)';
    byVersion.set(v, (byVersion.get(v) ?? 0) + 1);
  }
  const typeHist = new Map<number, number>();
  for (const r of rows) for (const t of r.typeIds) typeHist.set(t, (typeHist.get(t) ?? 0) + 1);
  console.log(`out=${OUT}`);
  console.log('total=', rows.length);
  console.log('versions=', [...byVersion].sort((a, b) => a[0].localeCompare(b[0])));
  console.log('comps0=', rows.filter((r) => r.comps === 0).length);
  console.log('baseline: errors=', rows.filter((r) => r.baselineErrors.length > 0).length,
    'ok=', rows.filter((r) => r.baselineErrors.length === 0 && r.comps > 0).length,
    'periodic=', pat(/超出可展开范围/, 'baselineErrors'));
  console.log('decoded : errors=', rows.filter((r) => r.buildErrors.length > 0).length,
    'ok=', rows.filter((r) => r.buildErrors.length === 0 && r.comps > 0).length,
    'periodic=', pat(/超出可展开范围/),
    'analysisDecoded=', rows.filter((r) => r.analysisDecoded).length);
  console.log('typeIds(by files)=', [...typeHist].sort((a, b) => b[1] - a[1]));
  console.log('topDirs=', [...new Set(rows.map((r) => r.topDir))].length);
  console.log('typeId handling: handled=', HANDLED.size, 'skipped(instrument)=', SKIPPED.size, 'identifiedButFailClosed=', [...IDENTIFIED].join(','));
  console.log('files unsupported typeIds=', rows.filter((r) => r.unsupportedTypeIds.length > 0).length,
    '| files only skipped/identified typeIds=', rows.filter((r) => r.unsupportedTypeIds.length === 0 && r.typeIds.some((t) => SKIPPED.has(t) || IDENTIFIED.has(t))).length,
    '| skip-instrument components handled=', rows.filter((r) => r.typeIds.some((t) => SKIPPED.has(t))).length);
  const unsupHist = new Map<number, number>();
  for (const r of rows) for (const t of r.unsupportedTypeIds) unsupHist.set(t, (unsupHist.get(t) ?? 0) + 1);
  console.log('unsupported typeIds remaining=', [...unsupHist].sort((a, b) => b[1] - a[1]));
}
main().catch((e) => { console.error(e); process.exit(1); });





