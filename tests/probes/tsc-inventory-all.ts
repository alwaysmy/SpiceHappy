/**
 * 批量静态 inventory：对文件列表里的每个 .TSC 跑纯静态解析，输出统计。
 * 用法：npx tsx tests/probes/tsc-inventory-all.ts <list.txt> <out.json>
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { buildTscNetlist } from '../../src/core/tina/tsc-netlist.js';
import { readTscInventory } from '../../src/core/tina/tsc-reader.js';

const listPath = process.argv[2]!;
const outPath = process.argv[3]!;
const files = readFileSync(listPath, 'utf8').split(/\r?\n/).filter(Boolean);

const typeHist = new Map<number, number>();
const results: Array<Record<string, unknown>> = [];
let ok = 0;
let failed = 0;

for (const file of files) {
  try {
    const buf = readFileSync(file);
    const inv = readTscInventory(buf);
    const built = buildTscNetlist(inv, buf);
    for (const c of inv.components) typeHist.set(c.typeId, (typeHist.get(c.typeId) ?? 0) + 1);
    results.push({
      file,
      components: inv.components.length,
      polylines: inv.polylines.length,
      pins: inv.components.reduce((n, c) => n + (c.pins?.length ?? 0), 0),
      typeIds: [...new Set(inv.components.map((c) => c.typeId))].sort((a, b) => a - b),
      warnings: built.warnings,
    });
    ok++;
  } catch (err) {
    failed++;
    results.push({ file, error: (err as Error).message });
  }
}

const hist = [...typeHist.entries()].sort((a, b) => b[1] - a[1]);
writeFileSync(outPath, JSON.stringify({ total: files.length, ok, failed, typeHist: hist, results }, null, 2));
console.log(`total=${files.length} ok=${ok} failed=${failed}`);
console.log('typeId histogram:', hist.slice(0, 30));
const noComponents = results.filter((r) => r.components === 0).length;
const noWires = results.filter((r) => r.polylines === 0).length;
console.log(`no components: ${noComponents}, no polylines: ${noWires}`);
