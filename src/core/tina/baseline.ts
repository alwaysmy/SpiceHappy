/**
 * 可信解密基线（--baseline）——把"解密结果是否仍与已知良好产物一致"变成可执行校验。
 *
 * 背景：`verifyTinaLib` 的强信号（0 SUBCKT / 可打印率 < 95%）能拦住错误密钥与
 * 整段乱码，但**局部**密文损坏（少数块被翻）可能仍然结构完整、可打印率达标。
 * 对这类场景，最可靠的判据是用户手里已经确认过的那份解密产物：
 *   bytes（长度）+ sha256（内容）任一不符 → fail。
 *
 * 基线文件是普通的 JSON 对象映射（canonical 形态，便于手写/合并）：
 *
 *   {
 *     "DAC882X": { "bytes": 11626, "sha256": "5118f2…b11" },
 *     "TPS40055_TRANS": { "bytes": 9123, "sha256": "…" }
 *   }
 *
 * 兼容 `{ "models": { … } }` 包装形态（生成脚本输出，带 schema 等元信息）。
 * 生成：`node scripts/gen-tina-baseline.mjs --dir <可信解密产物目录> --out tina-baseline.json`
 *
 * 语义：**命中模型才校验**；未命中 → matched=false、不产生任何失败（保持现有强信号）。
 * 因此明文库/未纳入基线的模型不会被误杀。
 */
import { createHash } from 'node:crypto';

export interface TinaBaselineEntry {
  /** 可信产物的字节数。 */
  bytes: number;
  /** 可信产物的 sha256（小写十六进制）。 */
  sha256: string;
}

/** 规范化后的基线：key 为模型名（大写、不含扩展名）。 */
export type TinaBaseline = Record<string, TinaBaselineEntry>;

/** JSON 里可作为元信息的保留 key（不参与模型校验）。 */
const RESERVED_KEYS = new Set(['$schema', '_meta', 'schema', 'generatedBy', 'generatedAt', 'source']);

/** 模型名规范化：去目录/扩展名、trim、大写（大小写不敏感匹配）。 */
export function normalizeBaselineModel(model: string): string {
  const base = model.split(/[\\/]/).pop() ?? model;
  return base.replace(/\.[^.]+$/, '').trim().toUpperCase();
}

/** 从文件路径取模型 key：`…/X.LIB` → `X`。 */
export function modelKeyFromPath(filePath: string): string {
  return normalizeBaselineModel(filePath);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseEntry(key: string, value: unknown, source: string): TinaBaselineEntry {
  if (!isPlainRecord(value)) {
    throw new Error(`${source}: baseline entry "${key}" must be an object {bytes, sha256}`);
  }
  const bytes = value['bytes'];
  const sha256Raw = value['sha256'];
  if (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes < 0) {
    throw new Error(`${source}: baseline entry "${key}".bytes must be a non-negative integer (got ${JSON.stringify(bytes)})`);
  }
  if (typeof sha256Raw !== 'string' || !/^[0-9a-f]{64}$/i.test(sha256Raw.trim())) {
    throw new Error(`${source}: baseline entry "${key}".sha256 must be 64 hex characters (got ${JSON.stringify(sha256Raw)})`);
  }
  return { bytes, sha256: sha256Raw.trim().toLowerCase() };
}

/**
 * 解析基线 JSON 文本。接受扁平映射与 `{models:{…}}` 包装两种形态。
 * 抛出的错误包含来源标签与具体 key，便于用户定位坏条目。
 */
export function parseTinaBaseline(jsonText: string, source = 'baseline'): TinaBaseline {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(`${source}: invalid JSON — ${(err as Error).message}`);
  }
  if (!isPlainRecord(raw)) throw new Error(`${source}: baseline must be a JSON object mapping model → {bytes, sha256}`);

  // 包装形态：{ schema?, models: {...} }
  const container = isPlainRecord(raw['models']) ? (raw['models'] as Record<string, unknown>) : raw;
  const baseline: TinaBaseline = {};
  for (const [key, value] of Object.entries(container)) {
    if (RESERVED_KEYS.has(key)) continue;
    const model = normalizeBaselineModel(key);
    if (!model) throw new Error(`${source}: empty model key (keys must be model names)`);
    if (baseline[model]) throw new Error(`${source}: duplicate model "${model}" (keys are case-insensitive)`);
    baseline[model] = parseEntry(key, value, source);
  }
  return baseline;
}

/** 读取基线文件（错误带文件路径）。 */
export async function loadTinaBaseline(file: string): Promise<TinaBaseline> {
  const { readFile } = await import('node:fs/promises');
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    throw new Error(`baseline: cannot read ${file} — ${(err as Error).message}`);
  }
  return parseTinaBaseline(text, `baseline ${file}`);
}

export interface BaselineComparison {
  /** 规范化后的模型 key。 */
  model: string;
  /** 基线里是否有该模型；false 时 ok 恒为 true（不误杀未纳入基线的产物）。 */
  matched: boolean;
  ok: boolean;
  expected?: TinaBaselineEntry;
  actual: { bytes: number; sha256: string };
  /** 不通过原因（bytes/sha256 不符）。 */
  reasons: string[];
}

/** 计算 sha256（小写 hex）。 */
export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * 把一份解密产物与基线比对。
 * - 未命中：matched=false, ok=true（保持现有强信号行为）；
 * - 命中且 bytes + sha256 全同：ok=true；
 * - 命中但任一不同：ok=false，reasons 说明差异（长度/内容）。
 */
export function compareToBaseline(model: string, data: Uint8Array, baseline: TinaBaseline): BaselineComparison {
  const key = normalizeBaselineModel(model);
  const expected = baseline[key];
  const actual = { bytes: data.length, sha256: sha256Hex(data) };
  if (!expected) return { model: key, matched: false, ok: true, actual, reasons: [] };

  const reasons: string[] = [];
  if (actual.bytes !== expected.bytes) {
    reasons.push(
      `baseline bytes ${expected.bytes} != actual ${actual.bytes} — trusted artifact changed (localized corruption or different model/library version)`,
    );
  }
  if (actual.sha256 !== expected.sha256) {
    reasons.push(
      `baseline sha256 ${expected.sha256.slice(0, 16)}… != actual ${actual.sha256.slice(0, 16)}… — same bytes? content differs (localized corruption or wrong decryption result)`,
    );
  }
  return { model: key, matched: true, ok: reasons.length === 0, expected, actual, reasons };
}

/** 人类可读的一行摘要（用于 CLI log / 报告）。 */
export function baselineNote(cmp: BaselineComparison): string {
  if (!cmp.matched) return '';
  return cmp.ok
    ? `baseline ok (${cmp.model}: ${cmp.actual.bytes}B, sha256 ${cmp.actual.sha256.slice(0, 12)}…)`
    : `baseline check failed (${cmp.model}): ${cmp.reasons.join('; ')}`;
}
