import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { splitTinaAnalyses } from '../core/tina/export.js';
import { buildTscNetlist } from '../core/tina/tsc-netlist.js';
import { readTscInventory } from '../core/tina/tsc-reader.js';
import { extractSpiceFromTsc } from '../core/tina/tsc.js';

/**
 * spicehappy tsc-export —— 纯静态 .TSC → SPICE 网表（不调用 TINA/Frida）。
 *
 * 与 tina-export 的区别：
 *   tina-export  开发期 oracle，走 TINA GUI，导入后处理
 *   tsc-export   生产路径，只读 .TSC 字节
 */

export interface TscExportOptions {
  out: string;
  analysis?: string[];
  meas?: string[];
  json?: boolean;
}

export async function tscExportCommand(tsc: string, opts: TscExportOptions): Promise<void> {
  const source = path.resolve(tsc);
  const outDir = path.resolve(opts.out);
  await mkdir(outDir, { recursive: true });

  const buf = await readFile(source);
  const inv = readTscInventory(buf);
  const models = (await extractSpiceFromTsc(source)).lines;
  const extraLines = [...(opts.analysis ?? []), ...(opts.meas ?? [])];
  const built = buildTscNetlist(inv, buf, { modelLines: models, extraLines });
  const split = splitTinaAnalyses(built.text);
  const stem = path.basename(source, path.extname(source));

  const analyses = [];
  for (const a of split.analyses) {
    const file =
      a.id === 'default'
        ? path.join(outDir, `${stem}.cir`)
        : path.join(outDir, `${stem}.${a.id.replace('#', '')}.cir`);
    await writeFile(file, a.text, 'latin1');
    analyses.push({ id: a.id, type: a.type, card: a.card, file, measCount: a.measCount });
  }

  const manifest = {
    tsc: source,
    static: true,
    components: inv.components.length,
    polylines: inv.polylines.length,
    analyses,
    warnings: [...built.warnings, ...split.warnings],
    pins: built.componentPins,
  };
  const manifestPath = path.join(outDir, `${stem}.manifest.json`);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  if (opts.json) {
    console.log(JSON.stringify(manifest, null, 2));
    return;
  }
  console.log(`tsc-export (static): ${source}`);
  console.log(`  components: ${inv.components.length}, wires: ${inv.polylines.length}`);
  for (const a of analyses) {
    console.log(`  [${a.id}] ${a.card || '(no analysis card)'} -> ${a.file}`);
  }
  console.log(`  manifest: ${manifestPath}`);
  for (const w of manifest.warnings) console.log(`  warning: ${w}`);
}
