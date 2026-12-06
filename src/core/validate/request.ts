import { isSolverEnabled, type SpiceHappyConfig } from '../../config.js';
import type { Tolerances } from './compare.js';
import { parseSpiceValue, type McSpec, type SweepSpec } from '../sweep/sweep.js';
import { SOLVER_IDS, type SolverId } from '../../solvers/types.js';

/**
 * 请求参数校验共享层（2026-10-03 审计 §8，2026-10-08 落地）。
 *
 * CLI / HTTP（及后续 MCP）对外的参数语义必须一致：solver 列表、超时、容差、
 * 扫描/MC 规格。此前三处各写一套，行为已经分叉：
 *   - run 检查显式 disabled solver，compare 不查，HTTP /run 也不查（审计指出的不一致）
 *   - timeout 一律 `Number()` 强转：'abc'→NaN、'1e999'→Infinity 都静默放行
 *   - tolerances 只 JSON.parse，字段类型/未知字段不校验
 * 本模块是这些语义的**唯一来源**；外壳层只做传输（CLI flag / JSON body），
 * 后续 HTTP 接入即自动与 CLI 一致。
 *
 * 约定：所有函数纯同步、不 IO；错误消息面向 LLM 可读（说清合法形态与实际收到什么）。
 * 注意：本目录的 "validate" 有两个含义——本文件是**输入参数校验**，
 * metrics/compare/run-compare 是**结果交叉验证**。
 */

/** 超时上限：24h（防误输入把挂起探测变成长期占用；比任何合理仿真都宽）。 */
export const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/** MC 样本数上限（与 core/sweep/sweep.ts expandMonteCarlo 的上限保持一致）。 */
export const MAX_MC_RUNS = 100_000;

/** MC 种子上限：LCG 状态是 uint32。 */
export const MAX_SEED = 0xffff_ffff;

const EMPTY_STRING_RE = /^\s*$/;

/* ------------------------------------------------------------------ *
 * solver 列表 / 单个 solver id
 * ------------------------------------------------------------------ */

export interface ParseSolverListOptions {
  /** 错误消息里的命令上下文（'run' | 'compare' | 'sweep' | …），便于定位是哪个请求错了。 */
  context?: string;
}

/**
 * solver 输入归一：CLI 风格逗号分隔字符串，或 JSON body 的字符串数组。
 * 其他类型（number/object/数组元素非字符串）明确报错——此前 HTTP 壳自己写
 * 一套 `asSolverList`，类型/报错口径与 CLI 分叉（审计 §8 的根因）。
 * `undefined`/`null` → 空列表（字段未提供）。
 */
export function solverTokens(raw: unknown, opts: ParseSolverListOptions = {}): string[] {
  const ctx = opts.context ? `${opts.context}: ` : '';
  if (raw === undefined || raw === null) return [];
  if (typeof raw === 'string') {
    return raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  }
  if (Array.isArray(raw)) {
    return raw.map((v, i) => {
      if (typeof v !== 'string' || v.trim() === '') {
        throw new Error(`${ctx}solvers[${i}] must be a non-empty solver id string, got: ${JSON.stringify(v)}`);
      }
      return v.trim().toLowerCase();
    });
  }
  throw new Error(`${ctx}solvers must be a comma-separated string or an array of solver ids, got: ${JSON.stringify(raw)}`);
}

/**
 * 解析求解器列表为去重的 SolverId 数组。
 *
 * 统一语义（此前 run/compare/HTTP 各一套，本函数是唯一来源）：
 *  - 逗号分隔字符串或 JSON 字符串数组，大小写/空白宽容；`all` 展开为**所有 enabled** 的求解器
 *  - 未知 id 报错并列出全部合法值
 *  - **显式列出的 disabled solver 报错**（不允许静默跳过或硬跑）——
 *    用户点名要它就要么启用要么改请求，静默行为是审计 §8 指出的分叉点
 *  - 结果去重保序（`all,ltspice` 合法，等价于 `all`）
 */
export function parseSolverList(
  spec: unknown,
  config: SpiceHappyConfig,
  opts: ParseSolverListOptions = {},
): SolverId[] {
  const ctx = opts.context ? `${opts.context}: ` : '';
  const requested = solverTokens(spec, opts);
  if (requested.length === 0) {
    throw new Error(`${ctx}no solvers requested — pass solver ids (${SOLVER_IDS.join(', ')}) or 'all'`);
  }
  const ids: SolverId[] = [];
  const seen = new Set<string>();
  for (const r of requested) {
    const resolved: SolverId[] | null =
      r === 'all'
        ? SOLVER_IDS.filter((id) => isSolverEnabled(id, config))
        : (SOLVER_IDS as readonly string[]).includes(r)
          ? [r as SolverId]
          : null;
    if (resolved === null) {
      throw new Error(`${ctx}unknown solver '${r}'. Valid: ${SOLVER_IDS.join(', ')}, all`);
    }
    if (resolved.length === 1 && !isSolverEnabled(resolved[0]!, config)) {
      throw new Error(
        `${ctx}solver '${r}' is disabled in spicehappy.json (solvers.${r}.enabled) — enable it there or remove it from the request`,
      );
    }
    for (const id of resolved) {
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
  }
  if (ids.length === 0) {
    throw new Error(`${ctx}'all' resolved to 0 enabled solvers — enable at least one in spicehappy.json or pass explicit ids`);
  }
  return ids;
}

export interface ParseFieldOptions {
  /** 错误消息里指认输入来源（如 '--timeout'、'body.timeoutMs'）。 */
  flag?: string;
}

/** 统一的 `.sim` 求解器 id：外部 SolverId 加内置 `native` / 路由 `hspice` / 智能选择 `auto`。 */
export type SimSolverChoice = SolverId | 'native' | 'hspice' | 'auto';

/**
 * `/sim`（SimRequest）的求解器列表：外部 id 沿用 `parseSolverList` 的全部语义
 * （unknown/disabled/`all`/去重保序），另外接受 `native`、`hspice`（路由到 ngspice）与 `auto`（自动选引擎）。
 */
export function parseSimSolverList(
  spec: unknown,
  config: SpiceHappyConfig,
  opts: ParseSolverListOptions = {},
): SimSolverChoice[] {
  const ctx = opts.context ? `${opts.context}: ` : '';
  const tokens = solverTokens(spec, opts);
  if (tokens.length === 0) {
    throw new Error(`${ctx}no solvers requested — pass solver ids (${SOLVER_IDS.join(', ')}, native, hspice, auto) or 'all'`);
  }
  const out: SimSolverChoice[] = [];
  for (const token of tokens) {
    if (token === 'native' || token === 'hspice' || token === 'auto') {
      if (!out.includes(token)) out.push(token);
      continue;
    }
    for (const id of parseSolverList([token], config, opts)) {
      if (!out.includes(id)) out.push(id);
    }
  }
  return out;
}

/** 单个 solver id（--ref 等）：未知报错。undefined / null / 空串 → undefined（未指定）。 */
export function parseSolverId(raw: unknown, opts: ParseFieldOptions = {}): SolverId | undefined {
  const flag = opts.flag ?? 'solver';
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new Error(`${flag} must be a solver id string, got: ${JSON.stringify(raw)}`);
  }
  if (EMPTY_STRING_RE.test(raw)) return undefined;
  const id = raw.trim().toLowerCase();
  if (!(SOLVER_IDS as readonly string[]).includes(id)) {
    throw new Error(`${flag}: unknown solver '${raw}'. Valid: ${SOLVER_IDS.join(', ')}`);
  }
  return id as SolverId;
}

/* ------------------------------------------------------------------ *
 * 数值字段（timeout / runs / seed）
 * ------------------------------------------------------------------ */

/**
 * 超时毫秒数：有限正数，≤ 24h。undefined / null / 空串 → undefined（未指定）。
 * 接受 string（CLI flag）或 number（JSON body）；其他类型明确报错。
 */
export function parseTimeoutMs(raw: unknown, opts: ParseFieldOptions = {}): number | undefined {
  const flag = opts.flag ?? 'timeout';
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw new Error(`${flag} must be a finite positive number of milliseconds, got: ${JSON.stringify(raw)}`);
  }
  if (typeof raw === 'string' && EMPTY_STRING_RE.test(raw)) return undefined;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${flag} must be a finite positive number of milliseconds, got: ${JSON.stringify(raw)}`);
  }
  if (n > MAX_TIMEOUT_MS) {
    throw new Error(`${flag} ${n} ms exceeds the ${MAX_TIMEOUT_MS} ms (24h) cap`);
  }
  return n;
}

export interface ParsePositiveIntOptions extends ParseFieldOptions {
  max?: number;
}

/**
 * 正整数（MC runs / maxConcurrency 等）。此前 CLI 用 `Number()` 强转：'2.5'
 * 截断、'abc'→NaN 都在深处才炸（审计 §6 在 expandMonteCarlo 修过一层，
 * 这里在入口就拒）。其他类型（boolean/object）同样拒绝。
 */
export function parsePositiveInt(raw: unknown, opts: ParsePositiveIntOptions = {}): number | undefined {
  const flag = opts.flag ?? 'value';
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw new Error(`${flag} must be a positive integer, got: ${JSON.stringify(raw)}`);
  }
  if (typeof raw === 'string' && EMPTY_STRING_RE.test(raw)) return undefined;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${flag} must be a positive integer, got: ${JSON.stringify(raw)}`);
  }
  if (opts.max !== undefined && n > opts.max) {
    throw new Error(`${flag} ${n} exceeds the cap ${opts.max}`);
  }
  return n;
}

/** MC 种子：[0, 2^32] 整数（LCG 状态 uint32；越界会被 `>>> 0` 静默折绕，入口先拒）。 */
export function parseSeed(raw: unknown, opts: ParseFieldOptions = {}): number | undefined {
  const flag = opts.flag ?? 'seed';
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw new Error(`${flag} must be an integer in [0, ${MAX_SEED}], got: ${JSON.stringify(raw)}`);
  }
  if (typeof raw === 'string' && EMPTY_STRING_RE.test(raw)) return undefined;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > MAX_SEED) {
    throw new Error(`${flag} must be an integer in [0, ${MAX_SEED}], got: ${JSON.stringify(raw)}`);
  }
  return n;
}

/* ------------------------------------------------------------------ *
 * 字符串数组 / 布尔字段（HTTP JSON body；MCP schema 同样语义）
 * ------------------------------------------------------------------ */

/** 字符串数组字段（analyses / measures 等）：undefined / null → 未指定；非数组/元素非字符串报错。 */
export function parseStringArray(raw: unknown, opts: ParseFieldOptions = {}): string[] | undefined {
  const flag = opts.flag ?? 'value';
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error(`${flag} must be an array of strings, got: ${JSON.stringify(raw)}`);
  }
  return raw.map((v, i) => {
    if (typeof v !== 'string') throw new Error(`${flag}[${i}] must be a string, got: ${JSON.stringify(v)}`);
    return v;
  });
}

/** 布尔字段（keepArtifacts 等）：undefined / null → 未指定；非 boolean 报错。 */
export function parseBooleanField(raw: unknown, opts: ParseFieldOptions = {}): boolean | undefined {
  const flag = opts.flag ?? 'value';
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'boolean') {
    throw new Error(`${flag} must be a boolean, got: ${JSON.stringify(raw)}`);
  }
  return raw;
}

/* ------------------------------------------------------------------ *
 * 容差（compare / compare-raw）
 * ------------------------------------------------------------------ */

const TOLERANCE_KEYS = ['gainDbAbs', 'phaseAbsDeg', 'freqRelPct', 'valueRelPct', 'valueAbs', 'noiseRelPct'] as const;

/**
 * 容差覆盖：Partial<Tolerances>，逐字段有限正数，未知字段报错。
 * 接受 JSON 字符串（CLI --tolerances）、对象（HTTP body.tolerances）或 null/undefined（未指定）。
 * 此前只 JSON.parse 不查类型：字符串值/负数会流进比对引擎参与 NaN 判定。
 */
export function parseTolerances(
  raw: unknown,
  opts: ParseFieldOptions = {},
): Partial<Tolerances> | undefined {
  const flag = opts.flag ?? 'tolerances';
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string' && EMPTY_STRING_RE.test(raw)) return undefined;
  let obj: unknown;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch (err) {
      throw new Error(`${flag} must be JSON, e.g. '{"gainDbAbs":0.5,"freqRelPct":5}': ${(err as Error).message}`);
    }
  } else {
    obj = raw;
  }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    throw new Error(`${flag} must be a JSON object of tolerance fields (${TOLERANCE_KEYS.join(', ')}), got: ${JSON.stringify(raw)}`);
  }
  const rec = obj as Record<string, unknown>;
  const unknownKeys = Object.keys(rec).filter((k) => !(TOLERANCE_KEYS as readonly string[]).includes(k));
  if (unknownKeys.length > 0) {
    throw new Error(`${flag} has unknown field(s): ${unknownKeys.join(', ')} — valid fields: ${TOLERANCE_KEYS.join(', ')}`);
  }
  const out: Partial<Tolerances> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
      throw new Error(`${flag}.${k} must be a finite positive number, got: ${JSON.stringify(v)}`);
    }
    out[k as (typeof TOLERANCE_KEYS)[number]] = v;
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * sweep / MC 规格（自 cli/sweep.ts 迁入：纯函数属 core，MCP 复用）
 * ------------------------------------------------------------------ */

/** 解析 "Name=lin:start:stop:points" / "Name=log:start:stop:decades" / "Name=list:v1,v2,v3" */
export function parseSweepSpec(text: string): SweepSpec {
  const eq = text.indexOf('=');
  if (eq < 0) throw new Error(`sweep spec must be Name=kind:..., got: ${text}`);
  const param = text.slice(0, eq).trim();
  const rest = text.slice(eq + 1).trim();
  const parts = rest.split(':');
  const kind = parts[0]!.toLowerCase();
  if (kind === 'lin' || kind === 'log') {
    if (parts.length < 4) throw new Error(`sweep ${kind} needs start:stop:points, got: ${rest}`);
    return {
      param,
      kind: kind as 'lin' | 'log',
      start: parseSpiceValue(parts[1]!),
      stop: parseSpiceValue(parts[2]!),
      points: Number(parts[3]),
    };
  }
  if (kind === 'list') {
    const values = rest.slice(rest.indexOf(':') + 1).split(',').map((s) => parseSpiceValue(s.trim()));
    if (values.some((v) => !Number.isFinite(v))) throw new Error(`invalid list values: ${rest}`);
    return { param, kind: 'list', values };
  }
  throw new Error(`unknown sweep kind '${kind}' (expected lin|log|list)`);
}

/** 解析 "Name:nominal:tol[,Name2:nominal:tol...]"（tol 为相对容差，必须 ≥ 0）。 */
export function parseMcSpec(text: string, runs: number, seed: number, distribution: 'uniform' | 'normal'): McSpec {
  const params = text.split(',').map((item) => {
    const parts = item.split(':');
    if (parts.length < 3) throw new Error(`mc param must be Name:nominal:tol, got: ${item}`);
    const nominal = parseSpiceValue(parts[1]!);
    const tol = Number(parts[2]);
    if (!Number.isFinite(nominal) || !Number.isFinite(tol) || tol < 0) {
      throw new Error(`invalid mc numbers (nominal must be finite, tol must be finite and >= 0), got: ${item}`);
    }
    return { param: parts[0]!.trim(), nominal, tol, distribution };
  });
  return { params, runs, seed };
}

/** MC 分布：'uniform' | 'normal'。此前未知值静默按 uniform 处理。 */
export function parseDistribution(raw: string | undefined, opts: ParseFieldOptions = {}): 'uniform' | 'normal' {
  const flag = opts.flag ?? 'distribution';
  if (raw === undefined || EMPTY_STRING_RE.test(raw)) return 'uniform';
  const v = raw.trim().toLowerCase();
  if (v !== 'uniform' && v !== 'normal') {
    throw new Error(`${flag} must be 'uniform' or 'normal', got: ${JSON.stringify(raw)}`);
  }
  return v;
}
