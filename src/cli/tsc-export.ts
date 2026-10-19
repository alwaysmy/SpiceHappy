import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig, resolveTinaInstallDir } from '../config.js';
import { splitTinaAnalyses } from '../core/tina/export.js';
import { ensureAcSources, inlineModelDependencies } from '../core/tina/model-resolver.js';
import { decryptTinaLib, isTinaEncrypted } from '../core/tina/static-decrypt.js';
import { buildTscNetlist } from '../core/tina/tsc-netlist.js';
import { readTscInventory } from '../core/tina/tsc-reader.js';
import { extractSpiceFromTsc, readTscTinaVersion } from '../core/tina/tsc.js';

/**
 * spicehappy tsc-export —— 纯静态 .TSC → SPICE 网表（不调用 TINA/Frida）。
 *
 * 与 tina-export 的区别：
 *   tina-export  开发期 oracle，走 TINA GUI，导入后处理
 *   tsc-export   生产路径，只读 .TSC 字节
 *
 * fail-closed：未支持记录、0 组件（旧 TINA 6/7 布局）、外部模型缺失时都不写网表，
 * 由 CLI 打印单行 `error: ...` 并以非零退出。缺模型只有显式
 * `--allow-missing-models` 才放行，并在 manifest 的 warnings 里留痕。
 */

/** fail-closed 错误：CLI 只打印单行 `error: ...` 并非零退出，不输出 Node 堆栈。 */
export class TscExportError extends Error {
  override name = 'TscExportError';
}

export interface TscExportOptions {
  out: string;
  analysis?: string[];
  meas?: string[];
  config?: string;
  json?: boolean;
  /** 外部模型缺失时仍导出（默认拒绝：缺模型的网表不可仿真）。 */
  allowMissingModels?: boolean;
  /** 是否把 TSC 尾部记录解码出的分析卡写入网表（默认 true）。 */
  decodeAnalysis?: boolean;
}

function extractLibRefs(text: string): string[] {
  const refs = new Set<string>();
  for (const m of text.matchAll(/(?:[A-Za-z]:\\[^\x00\r\n"]*?|\\SPICELIB\\[^\x00\r\n"]*?|<TINADIR>[^\x00\r\n"]*?)\.LIB/gi)) {
    refs.add(m[0]!.trim());
  }
  return [...refs];
}

async function loadModelLibraries(
  tsc: string,
  configPath?: string,
): Promise<{ texts: string[]; used: string[]; missing: string[] }> {
  const raw = await readFile(tsc, 'latin1');
  const refs = extractLibRefs(raw);
  if (refs.length === 0) return { texts: [], used: [], missing: [] };

  const cfg = await loadConfig(configPath);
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
      if (existsSync(candidate)) { resolved = candidate; break; }
    }
    if (!resolved) { missing.push(ref); continue; }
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

/** 0 组件时的可诊断原因：区分旧 TINA 6/7 布局与其它空/损坏文件。 */
function describeNoComponents(buf: Buffer): string {
  const version = readTscTinaVersion(buf);
  if (version && /^(?:6|7)\./.test(version)) {
    return `legacy TINA 6/7 layout not supported; header reports TINA ${version}`;
  }
  if (version) return `TINA ${version} header, but no component records recognized`;
  return 'no TINA version header and no component records recognized';
}

export async function tscExportCommand(tsc: string, opts: TscExportOptions): Promise<void> {
  const source = path.resolve(tsc);
  const buf = await readFile(source);
  const inv = readTscInventory(buf);
  // 0 组件 = 没有电路可导出；TINA 6/7 旧记录布局当前不支持，必须 fail-closed。
  if (inv.components.length === 0) {
    throw new TscExportError(`no components decoded (${describeNoComponents(buf)})`);
  }

  const models = (await extractSpiceFromTsc(source)).lines;
  const extraLines = [...(opts.analysis ?? []), ...(opts.meas ?? [])];
  const built = buildTscNetlist(inv, buf, {
    modelLines: models,
    extraLines,
    ...(opts.decodeAnalysis === false ? { decodeAnalysis: false } : {}),
  });
  if (built.errors.length > 0) {
    throw new TscExportError(
      `静态导出遇到未支持/不可靠的记录，拒绝生成网表：\n${built.errors.map((e) => `  - ${e}`).join('\n')}`,
    );
  }

  const libs = await loadModelLibraries(source, opts.config);
  const inlined = inlineModelDependencies(built.text, libs.texts);
  const modelsMissing = [...new Set([...inlined.missing, ...libs.missing])];
  const split = splitTinaAnalyses(inlined.text);
  const warnings = [...built.warnings, ...split.warnings];

  if (modelsMissing.length > 0) {
    if (opts.allowMissingModels !== true) {
      throw new TscExportError(
        'external models missing — 生成的网表不可仿真，拒绝输出：\n' +
          modelsMissing.map((m) => `  - ${m}`).join('\n') +
          '\n显式传 --allow-missing-models 可放行（manifest 会记 warning）。',
      );
    }
    warnings.push(
      `external models missing (allowed by --allow-missing-models): ${modelsMissing.join(', ')}`,
    );
  }

  const outDir = path.resolve(opts.out);
  await mkdir(outDir, { recursive: true });
  const stem = path.basename(source, path.extname(source));

  const analyses = [];
  for (const a of split.analyses) {
    const file =
      a.id === 'default'
        ? path.join(outDir, `${stem}.cir`)
        : path.join(outDir, `${stem}.${a.id.replace('#', '')}.cir`);
    const text = a.type === 'ac' || a.type === 'noise' ? ensureAcSources(a.text) : a.text;
    await writeFile(file, text, 'latin1');
    analyses.push({ id: a.id, type: a.type, card: a.card, file, measCount: a.measCount });
  }

  const manifest = {
    tsc: source,
    static: true,
    components: inv.components.length,
    polylines: inv.polylines.length,
    analyses,
    decodedAnalysis: built.decodedAnalysis,
    modelsAdded: inlined.added,
    modelsMissing,
    libraries: libs.used,
    warnings,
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
  const locked = built.decodedAnalysis;
  if (locked.ac || locked.tran || locked.dc) {
    const parts: string[] = [];
    if (locked.ac) parts.push(`AC ${locked.ac.start}→${locked.ac.stop} (${locked.ac.points} pts/dec)`);
    if (locked.tran) parts.push(`TRAN stop=${locked.tran.stop}`);
    if (locked.dc) parts.push(`DC ${locked.dc.start}→${locked.dc.stop} (source 未解码)`);
    console.log(`  TSC 分析属性: ${parts.join('; ')}`);
  }
  for (const a of analyses) {
    console.log(`  [${a.id}] ${a.card || '(no analysis card)'} -> ${a.file}`);
  }
  console.log(`  manifest: ${manifestPath}`);
  for (const w of warnings) console.log(`  warning: ${w}`);
}
