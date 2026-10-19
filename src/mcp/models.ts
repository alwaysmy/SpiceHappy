/**
 * MCP `models_*` 工具实现：TINA/PSpice 模型库存、解密、提取、查找。
 *
 * 全部复用现有 core/CLI 逻辑，不新写解析器：
 *  - inventory：`core/tina/tsc.ts::inventoryTldDir` + `src/cli/decrypt.ts::detectModelFormat`
 *  - decrypt：  `src/cli/decrypt.ts::decryptModel`（与 CLI `decrypt` 同一路由）
 *  - extract：  `core/tina/tsc.ts::extractSpiceFromTsc` / `core/tina/tsm.ts::parseTsm`
 *  - find：     在候选模型文件里搜索 `.SUBCKT/.MODEL <name>`（加密库先静态解密）
 */

import { existsSync } from 'node:fs';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig, resolveDecryptedDir, resolveTinaInstallDir, type SpiceHappyConfig } from '../config.js';
import { decryptModel, detectModelFormat, type DecryptModelResult, type ModelFormat } from '../cli/decrypt.js';
import { decryptTinaLib, isTinaEncrypted } from '../core/tina/static-decrypt.js';
import { extractSpiceFromTsc, inventoryTldDir, isTscBuffer, type TldEntry } from '../core/tina/tsc.js';
import { isTsmContainer, parseTsm, tsmNetlistText } from '../core/tina/tsm.js';

/** 被视为"模型文件"的扩展名（inventory/find 用）。 */
const MODEL_EXTS = new Set(['.lib', '.cir', '.sub', '.mdl', '.inc', '.net', '.tsm']);

const DEFAULT_INVENTORY_LIMIT = 100;
const DEFAULT_FIND_MAX_FILES = 600;
const DEFAULT_FIND_MAX_MATCHES = 50;

/** 默认模型目录：TINA 安装的 SPICELIB（若存在），否则解密产物目录。 */
function defaultModelDir(config: SpiceHappyConfig): string {
  const tina = resolveTinaInstallDir(config).path;
  if (tina) {
    const spiceLib = path.join(tina, 'SPICELIB');
    if (existsSync(spiceLib)) return spiceLib;
  }
  return resolveDecryptedDir(config).path ?? process.cwd();
}

async function listModelFiles(
  dir: string,
  recursive: boolean,
  maxFiles: number,
): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = [];
  const walk = async (current: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (err) {
      throw new Error(`cannot read model directory '${current}': ${(err as Error).message}`);
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) return;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (recursive) await walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (MODEL_EXTS.has(path.extname(entry.name).toLowerCase())) files.push(full);
    }
  };
  await walk(dir);
  return { files, truncated: files.length >= maxFiles };
}

export interface ModelsInventoryArgs {
  /** 目录（默认 TINA SPICELIB / 解密产物目录） */
  dir?: string;
  recursive?: boolean;
  /** 返回条目上限（默认 100）；总数/分类统计始终完整 */
  limit?: number;
}

export interface ModelFileEntry {
  file: string;
  format: ModelFormat;
  bytes: number;
}

export interface ModelsInventoryResult {
  dir: string;
  recursive: boolean;
  totals: { files: number; byFormat: Record<string, number> };
  entries: ModelFileEntry[];
  truncated: boolean;
  /** 顶层 .tld 库索引（TINA 安装目录才有）；含 pins/category/encrypted */
  tldEntries?: TldEntry[];
}

/** 模型库库存：按格式统计 + 条目清单（默认目录 = TINA SPICELIB）。 */
export async function modelsInventory(args: ModelsInventoryArgs = {}): Promise<ModelsInventoryResult> {
  const config = await loadConfig();
  const dir = args.dir ? path.resolve(args.dir) : defaultModelDir(config);
  const recursive = args.recursive === true;
  const limit = Math.min(Math.max(args.limit ?? DEFAULT_INVENTORY_LIMIT, 1), 2000);
  if (!existsSync(dir)) throw new Error(`model directory not found: ${dir}`);

  // 上限略高于需要展示的条目，便于统计不被 limit 截断（README 说明为有界扫描）
  const { files, truncated } = await listModelFiles(dir, recursive, 2000);
  const byFormat: Record<string, number> = {};
  const entries: ModelFileEntry[] = [];
  for (const file of files) {
    const detection = await detectModelFormat(file);
    byFormat[detection.format] = (byFormat[detection.format] ?? 0) + 1;
    if (entries.length < limit) {
      const size = await stat(file).then((s) => s.size, () => 0);
      entries.push({ file, format: detection.format, bytes: size });
    }
  }

  const result: ModelsInventoryResult = {
    dir,
    recursive,
    totals: { files: files.length, byFormat },
    entries,
    truncated: truncated || files.length > limit,
  };

  // TINA 的 .tld 索引是明文（型号/引脚/分类/加密标记），非递归时顺手解析
  if (!recursive) {
    const tldFiles = (await readdir(dir).catch(() => [] as string[])).filter((f) => /\.tld$/i.test(f));
    if (tldFiles.length > 0) {
      try {
        result.tldEntries = (await inventoryTldDir(dir)).slice(0, limit);
      } catch {
        // 索引解析失败不阻断库存（.tld 是可选附加信息）
      }
    }
  }
  return result;
}

export interface ModelsDecryptArgs {
  file: string;
  out?: string;
  format?: string;
  check?: boolean;
}

/** 统一模型解密（与 CLI `decrypt` 同一路由；结果结构见 DecryptModelResult）。 */
export async function modelsDecrypt(args: ModelsDecryptArgs): Promise<DecryptModelResult> {
  if (!args.file?.trim()) throw new Error('models_decrypt needs `file` (encrypted model / .TSM / plaintext model)');
  return decryptModel(args.file, {
    ...(args.out !== undefined ? { out: args.out } : {}),
    ...(args.format !== undefined ? { format: args.format } : {}),
    ...(args.check !== undefined ? { check: args.check } : {}),
  });
}

export interface ModelsExtractArgs {
  file: string;
  /** auto（按扩展名/内容判断）| tsc（.TSC 原理图内嵌模型）| tsm（OBSS 宏容器） */
  kind?: 'auto' | 'tsc' | 'tsm';
  /** 写出的文本文件（可选） */
  out?: string;
  /** 内联返回的行数上限（默认 200） */
  limit?: number;
}

export interface ModelsExtractResult {
  file: string;
  kind: 'tsc' | 'tsm';
  /** TSM 容器元数据 */
  meta?: { type: string | null; version: string | null; creator: string | null };
  lineCount: number;
  lines: string[];
  truncated: boolean;
  out?: string;
}

function detectExtractKind(file: string, buf: Buffer, forced: 'auto' | 'tsc' | 'tsm' | undefined): 'tsc' | 'tsm' {
  if (forced === 'tsc' || forced === 'tsm') return forced;
  const ext = path.extname(file).toLowerCase();
  if (ext === '.tsm') return 'tsm';
  if (ext === '.tsc') return 'tsc';
  if (!isTsmContainer(new Uint8Array(buf))) return 'tsc';
  // TSC 与 TSM 都是 OBSS 头：TSM 头部含 "TINA Device Editor"/"Spice Macro" 标记
  const head = buf.subarray(0, 512).toString('latin1');
  return /TINA Device Editor|Spice Macro|Schematics Macro/i.test(head) ? 'tsm' : 'tsc';
}

/** 提取 .TSC 内嵌 PSpice 文本 / .TSM 宏容器网表（不写文件也行）。 */
export async function modelsExtract(args: ModelsExtractArgs): Promise<ModelsExtractResult> {
  if (!args.file?.trim()) throw new Error('models_extract needs `file` (.tsc or .tsm)');
  const file = path.resolve(args.file);
  const limit = Math.min(Math.max(args.limit ?? 200, 1), 2000);
  const buf = await readFile(file);
  const kind = detectExtractKind(file, buf, args.kind);

  let lines: string[];
  let meta: ModelsExtractResult['meta'];
  if (kind === 'tsc') {
    if (!isTscBuffer(buf)) throw new Error(`not a TINA .TSC (bad OBSS magic): ${file}`);
    lines = (await extractSpiceFromTsc(file)).lines;
  } else {
    const parsed = parseTsm(new Uint8Array(buf));
    const text = tsmNetlistText(parsed);
    lines = text.length > 0 ? text.replace(/\r?\n$/, '').split(/\r?\n/) : parsed.records.map((r) => r.text);
    meta = { type: parsed.meta.type, version: parsed.meta.version, creator: parsed.meta.creator };
  }

  const result: ModelsExtractResult = {
    file,
    kind,
    ...(meta ? { meta } : {}),
    lineCount: lines.length,
    lines: lines.slice(0, limit),
    truncated: lines.length > limit,
  };
  if (args.out) {
    const header = `* Extracted by SpiceHappy from ${file}\n* Interoperability use only — model copyright stays with the vendor.\n`;
    await writeFile(path.resolve(args.out), header + lines.join('\n') + '\n', 'utf8');
    result.out = path.resolve(args.out);
  }
  return result;
}

export interface ModelsFindArgs {
  /** 模型/子电路名（不区分大小写；匹配 .SUBCKT <name> / .MODEL <name>） */
  name: string;
  /** 搜索目录；默认 [TINA SPICELIB（若安装）, 解密产物目录, config.modelDirs] */
  dirs?: string[];
  recursive?: boolean;
  maxFiles?: number;
  /** 同时解析 .tld 库索引（TINA 安装默认 true） */
  includeTld?: boolean;
}

export interface ModelFindMatch {
  file: string;
  /** subckt/model：在文件正文找到定义；tld：库索引条目 */
  kind: 'subckt' | 'model' | 'tld';
  line?: number;
  text?: string;
  encrypted?: boolean;
  /** tld 条目的引脚/分类 */
  pins?: string[];
  category?: string | null;
}

export interface ModelsFindResult {
  name: string;
  dirs: string[];
  scanned: number;
  /** 加密且无静态解密路径（PSpice/LTspice）而跳过的文件数 */
  skippedEncrypted: number;
  matches: ModelFindMatch[];
  truncated: boolean;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function searchModelText(text: string, name: string): ModelFindMatch | null {
  const def = new RegExp(`^\\s*\\.?(subckt|model)\\s+${escapeRegExp(name)}(?=\\s|$)`, 'i');
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (def.test(lines[i]!)) {
      return { file: '', kind: def.exec(lines[i]!)![1]!.toLowerCase() === 'model' ? 'model' : 'subckt', line: i + 1, text: lines[i]!.trim() };
    }
  }
  return null;
}

/** 在模型库中查找某个子电路/模型名（加密 TINA 库会先静态解密）。 */
export async function modelsFind(args: ModelsFindArgs): Promise<ModelsFindResult> {
  const name = args.name?.trim();
  if (!name) throw new Error('models_find needs `name` (subcircuit or model name)');
  const config = await loadConfig();
  const dirs = (args.dirs && args.dirs.length > 0 ? args.dirs : defaultFindDirs(config))
    .map((d) => path.resolve(d))
    .filter((d) => existsSync(d));
  if (dirs.length === 0) {
    throw new Error('no searchable model directory found; pass `dirs` or install TINA-TI / decrypt models');
  }

  const maxFiles = Math.min(Math.max(args.maxFiles ?? DEFAULT_FIND_MAX_FILES, 1), 5000);
  const recursive = args.recursive === true;
  const includeTld = args.includeTld !== false;
  const matches: ModelFindMatch[] = [];
  let scanned = 0;
  let skippedEncrypted = 0;
  let truncated = false;

  for (const dir of dirs) {
    if (matches.length >= DEFAULT_FIND_MAX_MATCHES) { truncated = true; break; }
    const { files } = await listModelFiles(dir, recursive, maxFiles - scanned);
    if (files.length >= maxFiles - scanned) truncated = true;

    // 1) .tld 明文索引（TINA 型号/引脚/分类）——命中时直接给出对应 .lib
    if (includeTld) {
      const tldFiles = (await readdir(dir).catch(() => [] as string[])).filter((f) => /\.tld$/i.test(f));
      if (tldFiles.length > 0) {
        try {
          for (const entry of await inventoryTldDir(dir)) {
            if (entry.name.toLowerCase() !== name.toLowerCase()) continue;
            matches.push({
              file: entry.file,
              kind: 'tld',
              pins: entry.pins,
              category: entry.category,
              encrypted: entry.encrypted,
            });
            if (matches.length >= DEFAULT_FIND_MAX_MATCHES) break;
          }
        } catch {
          // .tld 是可选索引，解析失败继续按文件内容搜索
        }
      }
    }

    // 2) 文件正文：明文直接搜；TINA 加密静态解密后搜；PSpice/LTspice 加密跳过
    for (const file of files) {
      if (matches.length >= DEFAULT_FIND_MAX_MATCHES) { truncated = true; break; }
      scanned++;
      const detection = await detectModelFormat(file);
      let text: string | null = null;
      let encrypted = false;
      if (detection.format === 'tina') {
        try {
          const raw = await readFile(file);
          text = Buffer.from(decryptTinaLib(new Uint8Array(raw))).toString('latin1');
          encrypted = true;
        } catch {
          skippedEncrypted++;
          continue;
        }
      } else if (detection.format === 'plain') {
        text = await readFile(file, 'latin1');
      } else if (detection.format === 'tsm') {
        try {
          const parsed = parseTsm(new Uint8Array(await readFile(file)));
          text = `${tsmNetlistText(parsed)}\n${parsed.records.map((r) => r.text).join('\n')}`;
        } catch {
          continue;
        }
      } else if (detection.format === 'pspice' || detection.format === 'ltspice') {
        skippedEncrypted++; // 需要 spice-crypt（uv），不在只读查找里调用
        continue;
      } else {
        continue;
      }
      const hit = searchModelText(text, name);
      if (hit) matches.push({ ...hit, file, ...(encrypted ? { encrypted: true } : {}) });
    }
  }

  return { name, dirs, scanned, skippedEncrypted, matches, truncated };
}

function defaultFindDirs(config: SpiceHappyConfig): string[] {
  const dirs: string[] = [];
  const tina = resolveTinaInstallDir(config).path;
  if (tina) dirs.push(path.join(tina, 'SPICELIB'));
  const decrypted = resolveDecryptedDir(config).path;
  if (decrypted) dirs.push(decrypted);
  for (const dir of config.modelDirs ?? []) dirs.push(dir);
  return dirs;
}
