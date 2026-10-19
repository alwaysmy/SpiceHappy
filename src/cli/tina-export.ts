import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { normalizeTinaNetlist, splitTinaAnalyses } from '../core/tina/export.js';
import { runTinaRunner } from './tina-run.js';

/**
 * spicehappy tina-export —— 把 TINA .TSC 导出为可交给 SPICE 求解器的网表。
 *
 * 流程：
 *   1. TINA GUI 自动化打开 .TSC，用 PSpice 网表导出（命令 0x19，不跑分析）
 *   2. 规范化：注释标题、去 `.PROBE`、去 TINA `.LIB` 引用
 *   3. 按分析卡拆分：每个 .AC/.TRAN/.DC/... 生成一份单分析网表
 *   4. 写 manifest.json（原始导出/规范化/每个分析的文件与来源）
 *
 * 不翻译方言、不改器件/模型；`.LIB` 默认移除（TINA 已把用到的模型内嵌）。
 */

export interface TinaExportOptions {
  out: string;
  config?: string;
  timeout?: string;
  keepLibs?: boolean;
  json?: boolean;
}

interface ExportedAnalysis {
  id: string;
  type: string;
  card: string;
  file: string;
  measCount: number;
}

export async function tinaExportCommand(tsc: string, opts: TinaExportOptions): Promise<void> {
  const outDir = path.resolve(opts.out);
  await mkdir(outDir, { recursive: true });

  const source = path.resolve(tsc);
  const stem = path.basename(source, path.extname(source));
  const rawPath = path.join(outDir, `${stem}.tina.cir`);

  const run = await runTinaRunner(source, {
    export: rawPath,
    analysis: 'none',
    exportCmd: '0x19',
    timeout: opts.timeout ?? '90',
    ...(opts.config ? { config: opts.config } : {}),
  });
  if (run.code !== 0 || !existsSync(rawPath)) {
    const tail = run.log.split('\n').slice(-6).join(' | ');
    throw new Error(`TINA export failed (exit=${run.code}): ${tail}`);
  }

  const raw = await readFile(rawPath, 'latin1');
  const normalized = normalizeTinaNetlist(raw, { keepLibs: opts.keepLibs === true });
  const normalizedPath = path.join(outDir, `${stem}.normalized.cir`);
  await writeFile(normalizedPath, normalized.text, 'latin1');

  const split = splitTinaAnalyses(normalized.text);
  const analyses: ExportedAnalysis[] = [];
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
    raw: rawPath,
    normalized: normalizedPath,
    keepLibs: opts.keepLibs === true,
    commentedHeader: normalized.commentedHeader,
    analyses,
    removed: normalized.removed,
    warnings: split.warnings,
    log: run.log.split('\n').slice(-8),
  };
  const manifestPath = path.join(outDir, `${stem}.manifest.json`);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  if (opts.json) {
    console.log(JSON.stringify(manifest, null, 2));
    return;
  }

  console.log(`tina-export: ${source}`);
  console.log(`  raw:        ${rawPath}`);
  console.log(`  normalized: ${normalizedPath}`);
  console.log(`  manifest:   ${manifestPath}`);
  console.log(`  analyses:   ${analyses.length}`);
  for (const a of analyses) {
    console.log(`    [${a.id}] ${a.card || '(no analysis card)'} -> ${a.file}${a.measCount ? ` (${a.measCount} .meas)` : ''}`);
  }
  if (normalized.removed.length > 0) {
    console.log(`  removed ${normalized.removed.length} line(s): ${normalized.removed.slice(0, 4).map((r) => r.reason).join(', ')}`);
  }
  for (const w of split.warnings) console.log(`  warning: ${w}`);
}
