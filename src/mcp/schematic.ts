/**
 * MCP `schematic_import` / `tsc_export` 实现：原理图（.asc / .tsc）→ 网表 + 结构化报告。
 *
 * 复用现有 core/CLI 逻辑，不新写解析器：
 *  - `schematic_import`：`core/import/ltspice-asc.ts::importLtspiceAscFile`（与 CLI `schematic` 同一入口）
 *  - `tsc_export`：纯静态 TSC 导出（等价于 CLI `tsc-export`；不调用 TINA/Frida）。
 *    manifest 字段与 CLI `--json` 输出保持一致，便于 agent 与 CLI 对照。
 *
 * 备注：CLI 的 `tsc-export` 编排（库引用解析/内联/分析拆分）目前是 CLI 私有函数；
 * 本模块按同一顺序复用其调用的 core 函数，保持结果字段一致（若后续把该编排下沉到
 * `core/`，这里应改为直接引用，避免两份实现漂移）。
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig, resolveTinaInstallDir } from '../config.js';
import {
  importLtspiceAscFile,
  type AscImportOptions,
  type AscImportReport,
} from '../core/import/ltspice-asc.js';
import { splitTinaAnalyses } from '../core/tina/export.js';
import { ensureAcSources, inlineModelDependencies } from '../core/tina/model-resolver.js';
import { decryptTinaLib, isTinaEncrypted } from '../core/tina/static-decrypt.js';
import { buildTscNetlist } from '../core/tina/tsc-netlist.js';
import { readTscInventory } from '../core/tina/tsc-reader.js';
import { extractSpiceFromTsc, readTscTinaVersion } from '../core/tina/tsc.js';

// ---------------------------------------------------------------------------
// schematic_import（.asc → 网表 + ImportReport）
// ---------------------------------------------------------------------------

export interface SchematicImportArgs {
  /** `.asc` 原理图路径 */
  file: string;
  /** 可选：把导入的网表写到该路径（推荐，便于随后 sim_run 同一文件） */
  out?: string;
  /** 额外 .asy 符号目录（优先于自动探测） */
  symbolDirs?: string[];
  /** LTspice 安装根目录（含 lib/sym + lib/cmp）；不传则自动探测 */
  ltspiceDir?: string;
  /** 只用内置 pin map，跳过已安装 .asy（headless/可复现） */
  builtinSymbolsOnly?: boolean;
  /** 未连接引脚降级为 warning；默认 false（fail-closed） */
  allowUnconnected?: boolean;
}

export interface SchematicImportResult {
  source: string;
  /** 导入的网表文本（与报告同一份结果） */
  netlist: string;
  /** `out` 给出时写入的绝对路径，否则 null */
  netlistPath: string | null;
  report: AscImportReport;
}

/** `.asc` → 网表 + 结构化 ImportReport（fail-closed：错误由 AscImportError 抛出）。 */
export async function schematicImport(args: SchematicImportArgs): Promise<SchematicImportResult> {
  const opts: AscImportOptions = {
    ...(args.symbolDirs !== undefined ? { symbolDirs: args.symbolDirs } : {}),
    ...(args.ltspiceDir !== undefined ? { ltspiceDir: args.ltspiceDir } : {}),
    ...(args.builtinSymbolsOnly === true ? { disableInstalledSymbols: true } : {}),
    ...(args.allowUnconnected === true ? { allowUnconnectedPins: true } : {}),
  };
  const result = await importLtspiceAscFile(args.file, opts);

  let netlistPath: string | null = null;
  if (args.out !== undefined && args.out.trim() !== '') {
    netlistPath = path.resolve(args.out);
    await mkdir(path.dirname(netlistPath), { recursive: true });
    await writeFile(netlistPath, result.netlist, 'utf8');
  }
  return {
    source: path.resolve(args.file),
    netlist: result.netlist,
    netlistPath,
    report: result.report,
  };
}

// ---------------------------------------------------------------------------
// tsc_export（.tsc → 每个分析一个网表 + manifest）
// ---------------------------------------------------------------------------

export interface TscExportArgs {
  /** `.tsc` 原理图路径 */
  file: string;
  /** 输出目录（每个分析一个 .cir，另写 `<stem>.manifest.json`） */
  out: string;
  /** 追加的原始分析卡（repeatable） */
  analyses?: string[];
  /** 追加的原始 .meas 卡 */
  measures?: string[];
  /** 外部模型缺失时仍导出（manifest 记 warning）；默认 false（fail-closed） */
  allowMissingModels?: boolean;
}

export interface TscExportAnalysis {
  id: string;
  type: string;
  card: string;
  file: string;
  measCount: number;
}

export interface TscExportManifest {
  tsc: string;
  static: boolean;
  components: number;
  polylines: number;
  analyses: TscExportAnalysis[];
  modelsAdded: string[];
  modelsMissing: string[];
  libraries: string[];
  warnings: string[];
  pins: unknown[];
}

export interface TscExportResult {
  manifest: TscExportManifest;
  manifestPath: string;
  /** 写出的网表文件（与 manifest.analyses[].file 相同，便于直接使用） */
  netlistFiles: string[];
}

const LIB_REF_RE = /(?:[A-Za-z]:\\[^\x00\r\n"]*?|\\SPICELIB\\[^\x00\r\n"]*?|<TINADIR>[^\x00\r\n"]*?)\.LIB/gi;

/** 与 CLI `tsc-export` 的 extractLibRefs 一致：抓 .TSC 里的外部库引用。 */
function extractLibRefs(text: string): string[] {
  const refs = new Set<string>();
  for (const m of text.matchAll(LIB_REF_RE)) refs.add(m[0]!.trim());
  return [...refs];
}

/** 与 CLI `tsc-export` 的 loadModelLibraries 一致：解析/静态解密外部模型库。 */
async function loadModelLibraries(
  tsc: string,
): Promise<{ texts: string[]; used: string[]; missing: string[] }> {
  const raw = await readFile(tsc, 'latin1');
  const refs = extractLibRefs(raw);
  if (refs.length === 0) return { texts: [], used: [], missing: [] };

  const cfg = await loadConfig();
  const tinaDir = resolveTinaInstallDir(cfg).path;
  const roots = [tinaDir, path.dirname(path.resolve(tsc))].filter((x): x is string => !!x);
  const texts: string[] = [];
  const used: string[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();

  for (const ref of refs) {
    let resolved: string | null = null;
    for (const root of roots) {
      const candidate = ref.startsWith('<TINADIR>')
        ? path.join(root, ref.slice('<TINADIR>'.length).replace(/^[\\/]+/, ''))
        : ref.startsWith('\\') || ref.startsWith('/')
          ? path.join(root, ref.replace(/^[\\/]+/, ''))
          : ref;
      if (existsSync(candidate)) {
        resolved = candidate;
        break;
      }
    }
    if (!resolved) {
      missing.push(ref);
      continue;
    }
    const key = resolved.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      let buf = await readFile(resolved);
      if (isTinaEncrypted(buf)) buf = Buffer.from(decryptTinaLib(new Uint8Array(buf)));
      texts.push(buf.toString('latin1'));
      used.push(resolved);
    } catch {
      missing.push(ref);
    }
  }
  return { texts, used, missing };
}

/** 与 CLI `tsc-export` 一致的 0 组件诊断。 */
function describeNoComponents(buf: Buffer): string {
  const version = readTscTinaVersion(buf);
  if (version && /^(?:6|7)\./.test(version)) {
    return `legacy TINA 6/7 layout not supported; header reports TINA ${version}`;
  }
  if (version) return `TINA ${version} header, but no component records recognized`;
  return 'no TINA version header and no component records recognized';
}

/**
 * `.tsc` → 网表（纯静态，无 TINA/Frida）。
 *
 * fail-closed 与 CLI 一致：未支持记录 / 0 组件 / 外部模型缺失（未显式 allowMissingModels）
 * 都抛错、不写网表。
 */
export async function tscExport(args: TscExportArgs): Promise<TscExportResult> {
  const source = path.resolve(args.file);
  const buf = await readFile(source);
  const inv = readTscInventory(buf);
  if (inv.components.length === 0) {
    throw new Error(`tsc_export: no components decoded (${describeNoComponents(buf)})`);
  }

  const models = (await extractSpiceFromTsc(source)).lines;
  const extraLines = [...(args.analyses ?? []), ...(args.measures ?? [])];
  const built = buildTscNetlist(inv, buf, { modelLines: models, extraLines });
  if (built.errors.length > 0) {
    throw new Error(
      `tsc_export: static export hit unsupported/unreliable records, refusing to emit a netlist:\n` +
        built.errors.map((e) => `  - ${e}`).join('\n'),
    );
  }

  const libs = await loadModelLibraries(source);
  const inlined = inlineModelDependencies(built.text, libs.texts);
  const modelsMissing = [...new Set([...inlined.missing, ...libs.missing])];
  const split = splitTinaAnalyses(inlined.text);
  const warnings = [...built.warnings, ...split.warnings];

  if (modelsMissing.length > 0 && args.allowMissingModels !== true) {
    throw new Error(
      'tsc_export: external models missing — the netlist would not be simulatable, refusing to write:\n' +
        modelsMissing.map((m) => `  - ${m}`).join('\n') +
        '\npass allowMissingModels:true to export anyway (the manifest records a warning).',
    );
  }
  if (modelsMissing.length > 0) {
    warnings.push(`external models missing (allowed by allowMissingModels): ${modelsMissing.join(', ')}`);
  }

  const outDir = path.resolve(args.out);
  await mkdir(outDir, { recursive: true });
  const stem = path.basename(source, path.extname(source));

  const analyses: TscExportAnalysis[] = [];
  for (const a of split.analyses) {
    const file =
      a.id === 'default'
        ? path.join(outDir, `${stem}.cir`)
        : path.join(outDir, `${stem}.${a.id.replace('#', '')}.cir`);
    const text = a.type === 'ac' || a.type === 'noise' ? ensureAcSources(a.text) : a.text;
    await writeFile(file, text, 'latin1');
    analyses.push({ id: a.id, type: a.type, card: a.card, file, measCount: a.measCount });
  }

  const manifest: TscExportManifest = {
    tsc: source,
    static: true,
    components: inv.components.length,
    polylines: inv.polylines.length,
    analyses,
    modelsAdded: inlined.added,
    modelsMissing,
    libraries: libs.used,
    warnings,
    pins: built.componentPins,
  };
  const manifestPath = path.join(outDir, `${stem}.manifest.json`);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  return { manifest, manifestPath, netlistFiles: analyses.map((a) => a.file) };
}
