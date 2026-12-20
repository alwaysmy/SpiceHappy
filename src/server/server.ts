import http from 'node:http';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSolverEnabled, loadConfig } from '../config.js';
import type { SpiceHappyConfig } from '../config.js';
import { crossValidateByRun, compareRawPaths, runOne } from '../core/validate/run-compare.js';
import type { Tolerances } from '../core/validate/compare.js';
import {
  parseBooleanField,
  parsePositiveInt,
  parseSimSolverList,
  parseSolverId,
  parseSolverList,
  parseStringArray,
  parseTimeoutMs,
  parseTolerances,
  solverTokens,
  type ParseFieldOptions,
  type SimSolverChoice,
} from '../core/validate/request.js';
import { simulate } from '../core/sim/execute.js';
import type { CircuitSource, SimNativeOptions, SimRequest, SimRequestedSolverId } from '../core/sim/contract.js';
import { runSweep } from '../core/sweep/run-sweep.js';
import { cleanupWorkDir } from '../core/sim/workdir.js';
import type { McSpec, SweepSpec } from '../core/sweep/sweep.js';
import { detectAll } from '../solvers/registry.js';
import { SOLVER_IDS, type SolverId } from '../solvers/types.js';

/**
 * SpiceHappy HTTP API —— CLI 与 MCP 的公共传输层。
 * 零依赖（node:http），JSON 进出，默认只绑 127.0.0.1。
 *
 * 端点：
 *   GET  /health           求解器可用性
 *   POST /run              跑网表（单/多求解器）并返回测量摘要
 *   POST /compare          跑网表 + 交叉验证
 *   POST /compare-raw      离线比对已有 raw 文件
 *   POST /sim              统一 SimRequest/SimResult 契约（含 native 引擎）
 *
 * 本壳只做**传输**：参数语义（solver 列表/超时/容差/reference）全部走
 * `core/validate/request.ts`，与 CLI 同源（审计 2026-10-20 §2：此前壳内另写一套，
 * `/compare` 静默过滤 disabled solver、`reference` 直接 cast、`tolerances` 不校验）。
 * 校验失败返回结构化 400：
 *   { "error": "...", "code": "invalid_request", "details": [{ "field", "message" }] }
 *
 * 注意：v0.3.0 没有 `/sweep` HTTP 路由（扫描只在 CLI/MCP 有），本文件不新增端点。
 */

const MAX_BODY = Number(process.env['SPICEHAPPY_MAX_BODY']) || (8 << 20); // 8 MB default

/* ------------------------------------------------------------------ *
 * 错误模型
 * ------------------------------------------------------------------ */

export interface RequestValidationDetail {
  /** 出错字段的 JSON 路径（'solvers'、'tolerances.valueAbs'、'files[1].path'…） */
  field: string;
  message: string;
}

function formatDetails(details: readonly RequestValidationDetail[]): string {
  return details.map((d) => `${d.field}: ${d.message}`).join('; ');
}

/** 参数校验失败（HTTP 400 + details）。 */
export class RequestValidationError extends Error {
  readonly details: RequestValidationDetail[];

  constructor(details: RequestValidationDetail[]) {
    const list = details.length > 0 ? details : [{ field: 'request', message: 'invalid request' }];
    super(formatDetails(list));
    this.name = 'RequestValidationError';
    this.details = list;
  }
}

/** 非校验类 HTTP 错误（404/413/500）。 */
class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/**
 * 逐字段收集校验错误：多个字段同时非法时一次性返回全部 details（而不是只报第一个），
 * 前端/agent 一次就能改完。任一字段抛错不会阻止其他字段被检查。
 */
class FieldErrors {
  private readonly list: RequestValidationDetail[] = [];

  field<T>(field: string, fn: () => T): T | undefined {
    try {
      return fn();
    } catch (err) {
      const raw = (err as Error).message;
      // 校验函数常自己带 `flag: message` 前缀；details 已用 field 定位，去掉重复前缀
      // （`analyses must be...` → `must be...`；`circuit.path is required` 保留，前缀不同）。
      const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const message = raw.replace(new RegExp(`^${escaped}(?::\\s|\\s)`), '');
      this.list.push({ field, message });
      return undefined;
    }
  }

  get details(): readonly RequestValidationDetail[] {
    return this.list;
  }

  throwIfAny(): void {
    if (this.list.length > 0) throw new RequestValidationError(this.list);
  }
}

/* ------------------------------------------------------------------ *
 * 传输层
 * ------------------------------------------------------------------ */

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > MAX_BODY) throw new HttpError(413, 'payload_too_large', `request body exceeds ${MAX_BODY} bytes`);
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new RequestValidationError([{ field: 'body', message: `invalid JSON: ${(err as Error).message}` }]);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new RequestValidationError([{ field: 'body', message: 'request body must be a JSON object' }]);
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, code: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

function sendError(
  res: http.ServerResponse,
  status: number,
  code: string,
  message: string,
  details?: readonly RequestValidationDetail[],
): void {
  sendJson(res, status, {
    error: message,
    code,
    ...(details && details.length > 0 ? { details: [...details] } : {}),
  });
}

/* ------------------------------------------------------------------ *
 * 字段校验（全部委托 request.ts，壳内只做 JSON 形状判定）
 * ------------------------------------------------------------------ */

function requireNonEmptyString(value: unknown, field: string): string {
  if (value === undefined) throw new Error(`${field} is required`);
  if (typeof value !== 'string') throw new Error(`${field} must be a non-empty string, got: ${JSON.stringify(value)}`);
  if (value.trim() === '') throw new Error(`${field} must be a non-empty string`);
  return value;
}

/** HTTP 层的输入是**本机路径**：文件不存在属于请求错误（400），不是 500 内部错误。 */
async function assertNetlistExists(netlist: string): Promise<void> {
  try {
    await access(netlist);
  } catch {
    throw new RequestValidationError([{ field: 'netlist', message: `file not found: ${netlist}` }]);
  }
}

async function assertRawFilesExist(entries: readonly RawFileEntry[]): Promise<void> {
  const missing: RequestValidationDetail[] = [];
  for (const [i, entry] of entries.entries()) {
    try {
      await access(entry.path);
    } catch {
      missing.push({ field: 'files', message: `files[${i}].path: file not found: ${entry.path}` });
    }
  }
  if (missing.length > 0) throw new RequestValidationError(missing);
}

function rejectUnknownFields(body: Record<string, unknown>, allowed: readonly string[], route: string): void {
  const unknown = Object.keys(body).filter((k) => !allowed.includes(k));
  if (unknown.length > 0) {
    throw new Error(`unknown field(s) for ${route}: ${unknown.join(', ')} — allowed: ${allowed.join(', ')}`);
  }
}

const CIRCUIT_FIELDS = ['kind', 'path', 'text', 'name', 'baseDir', 'ascOptions'] as const;
const ASC_OPTIONS_FIELDS = ['symbolDirs', 'ltspiceDir', 'allowUnconnected'] as const;

function parseAscOptions(raw: unknown): NonNullable<Extract<CircuitSource, { kind: 'netlist-path' }>['ascOptions']> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('circuit.ascOptions must be an object');
  }
  const rec = raw as Record<string, unknown>;
  const unknown = Object.keys(rec).filter((k) => !(ASC_OPTIONS_FIELDS as readonly string[]).includes(k));
  if (unknown.length > 0) {
    throw new Error(`unknown circuit.ascOptions field(s): ${unknown.join(', ')}`);
  }
  const out: NonNullable<Extract<CircuitSource, { kind: 'netlist-path' }>['ascOptions']> = {};
  if (rec['symbolDirs'] !== undefined) {
    if (!Array.isArray(rec['symbolDirs']) || !rec['symbolDirs'].every((s) => typeof s === 'string')) {
      throw new Error('circuit.ascOptions.symbolDirs must be an array of strings');
    }
    out.symbolDirs = rec['symbolDirs'];
  }
  if (rec['ltspiceDir'] !== undefined) {
    if (typeof rec['ltspiceDir'] !== 'string') throw new Error('circuit.ascOptions.ltspiceDir must be a string');
    out.ltspiceDir = rec['ltspiceDir'];
  }
  if (rec['allowUnconnected'] !== undefined) {
    if (typeof rec['allowUnconnected'] !== 'boolean') {
      throw new Error('circuit.ascOptions.allowUnconnected must be a boolean');
    }
    out.allowUnconnected = rec['allowUnconnected'];
  }
  return out;
}

function parseCircuitSource(value: unknown): CircuitSource {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error("must be an object: { kind: 'netlist-path', path } or { kind: 'netlist-text', text, name?, baseDir? }");
  }
  const rec = value as Record<string, unknown>;
  const unknown = Object.keys(rec).filter((k) => !(CIRCUIT_FIELDS as readonly string[]).includes(k));
  if (unknown.length > 0) {
    throw new Error(`unknown circuit field(s): ${unknown.join(', ')} — allowed: ${CIRCUIT_FIELDS.join(', ')}`);
  }
  const kind = rec['kind'];
  if (kind === 'netlist-path') {
    if (rec['text'] !== undefined) throw new Error("circuit.text is only valid with kind='netlist-text'");
    const ascOptions = parseAscOptions(rec['ascOptions']);
    return {
      kind: 'netlist-path',
      path: requireNonEmptyString(rec['path'], 'circuit.path'),
      ...(ascOptions ? { ascOptions } : {}),
    };
  }
  if (kind === 'netlist-text') {
    if (rec['path'] !== undefined) throw new Error("circuit.path is only valid with kind='netlist-path'");
    if (rec['ascOptions'] !== undefined) throw new Error("circuit.ascOptions is only valid with kind='netlist-path'");
    const name = rec['name'];
    if (name !== undefined && typeof name !== 'string') throw new Error(`circuit.name must be a string, got: ${JSON.stringify(name)}`);
    const baseDir = rec['baseDir'];
    if (baseDir !== undefined && typeof baseDir !== 'string') {
      throw new Error(`circuit.baseDir must be a string, got: ${JSON.stringify(baseDir)}`);
    }
    return {
      kind: 'netlist-text',
      text: requireNonEmptyString(rec['text'], 'circuit.text'),
      ...(name ? { name } : {}),
      ...(baseDir ? { baseDir } : {}),
    };
  }
  throw new Error(`circuit.kind must be 'netlist-path' or 'netlist-text', got: ${JSON.stringify(kind)}`);
}

/**
 * 外部求解器列表（`/run`、`/compare`）：`native` 只允许走 `/sim`，这里显式拒绝
 * （否则会变成 "unknown solver 'native'"，指路不明确）。
 */
function parseExternalSolverField(
  raw: unknown,
  config: SpiceHappyConfig,
  opts: ParseFieldOptions & { context: string; defaultToFirstEnabled?: boolean },
): SolverId[] {
  const ctx = `${opts.context}: `;
  if (raw === undefined || raw === null) {
    if (opts.defaultToFirstEnabled) {
      const enabled = parseSolverList('all', config, { context: opts.context });
      return [enabled[0]!];
    }
    throw new Error(`no solvers requested — pass solver ids (${SOLVER_IDS.join(', ')}) or 'all'`);
  }
  const tokens = solverTokens(raw, { context: opts.context });
  if (tokens.includes('native')) {
    throw new Error("the native backend is only available through POST /sim (solvers: ['native'])");
  }
  if (tokens.length === 0) {
    throw new Error(`${ctx}no solvers requested — pass solver ids (${SOLVER_IDS.join(', ')}) or 'all'`);
  }
  return parseSolverList(tokens, config, { context: opts.context });
}

function assertReferenceKnown(
  reference: SolverId | undefined,
  available: readonly SimSolverChoice[],
): void {
  if (reference === undefined) return;
  if (!available.includes(reference)) {
    throw new RequestValidationError([
      { field: 'reference', message: `reference '${reference}' is not one of the compared solvers (${available.join(', ')})` },
    ]);
  }
}

interface RawFileEntry {
  solver: SolverId;
  path: string;
}

function parseRawFileEntries(value: unknown): RawFileEntry[] {
  if (!Array.isArray(value)) throw new Error('must be an array of { solver, path } entries');
  if (value.length < 2) throw new Error(`needs at least 2 entries, got ${value.length}`);
  return value.map((entry, i) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`files[${i}] must be an object: { solver, path }`);
    }
    const rec = entry as Record<string, unknown>;
    const unknown = Object.keys(rec).filter((k) => k !== 'solver' && k !== 'path');
    if (unknown.length > 0) throw new Error(`files[${i}] has unknown field(s): ${unknown.join(', ')} — allowed: solver, path`);
    if (rec['solver'] === 'native') {
      throw new Error(`files[${i}].solver: the native backend does not produce raw files — use ltspice/ngspice/qspice`);
    }
    const solver = parseSolverId(rec['solver'], { flag: `files[${i}].solver` });
    if (solver === undefined) throw new Error(`files[${i}].solver is required`);
    return { solver, path: requireNonEmptyString(rec['path'], `files[${i}].path`) };
  });
}

async function loadServerConfig(explicitPath: string | undefined): Promise<SpiceHappyConfig> {
  try {
    return await loadConfig(explicitPath);
  } catch (err) {
    // 配置文件是服务端输入（启动时给定），坏了属于服务端错误而不是请求错误。
    throw new HttpError(500, 'invalid_config', `cannot load spicehappy config: ${(err as Error).message}`);
  }
}

/* ------------------------------------------------------------------ *
 * 路由
 * ------------------------------------------------------------------ */

const SIM_FIELDS = ['circuit', 'solvers', 'analyses', 'measures', 'timeoutMs', 'maxConcurrency', 'keepArtifacts', 'diag', 'nativeOptions'] as const;
const RUN_FIELDS = ['netlist', 'solvers', 'timeoutMs'] as const;
const COMPARE_FIELDS = ['netlist', 'solvers', 'reference', 'tolerances', 'timeoutMs'] as const;
const COMPARE_RAW_FIELDS = ['files', 'reference', 'tolerances'] as const;
const SWEEP_FIELDS = ['netlist', 'solver', 'sweeps', 'mc', 'runs', 'seed', 'timeoutMs', 'maxConcurrency', 'keep'] as const;

async function handleHealth(res: http.ServerResponse, opts: ServerOptions): Promise<void> {
  const config = await loadServerConfig(opts.config);
  const detected = await detectAll(config);
  const solvers = [...detected.values()].map((s) => ({
    id: s.id,
    available: s.available && isSolverEnabled(s.id, config),
    version: s.version,
    exePath: s.exePath,
  }));
  sendJson(res, 200, { ok: true, service: 'spicehappy', solvers });
}

/** Strict parse of the optional nativeOptions body field (offline diagnostic override only). */
function parseSimNativeOptions(raw: unknown): SimNativeOptions | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`nativeOptions must be an object, got: ${JSON.stringify(raw)}`);
  }
  const record = raw as Record<string, unknown>;
  const unknown = Object.keys(record).filter((key) => key !== 'allowUnsupportedModelParams');
  if (unknown.length > 0) {
    throw new Error(`nativeOptions: unknown field(s): ${unknown.join(', ')} (only allowUnsupportedModelParams is supported)`);
  }
  const allow = parseBooleanField(record['allowUnsupportedModelParams'], { flag: 'nativeOptions.allowUnsupportedModelParams' });
  return allow === undefined ? {} : { allowUnsupportedModelParams: allow };
}

async function handleSim(
  res: http.ServerResponse,
  body: Record<string, unknown>,
  opts: ServerOptions,
  signal: AbortSignal,
): Promise<void> {
  const config = await loadServerConfig(opts.config);
  const fields = new FieldErrors();
  fields.field('body', () => rejectUnknownFields(body, SIM_FIELDS, 'POST /sim'));
  const circuit = fields.field('circuit', () => parseCircuitSource(body['circuit']));
  const solvers = fields.field('solvers', () =>
    parseSimSolverList(body['solvers'] === undefined || body['solvers'] === null ? 'all' : body['solvers'], config, { context: 'sim' }),
  );
  const analyses = fields.field('analyses', () => parseStringArray(body['analyses'], { flag: 'analyses' }));
  const measures = fields.field('measures', () => parseStringArray(body['measures'], { flag: 'measures' }));
  const timeoutMs = fields.field('timeoutMs', () => parseTimeoutMs(body['timeoutMs'], { flag: 'timeoutMs' }));
  const maxConcurrency = fields.field('maxConcurrency', () => parsePositiveInt(body['maxConcurrency'], { flag: 'maxConcurrency' }));
  const keepArtifacts = fields.field('keepArtifacts', () => parseBooleanField(body['keepArtifacts'], { flag: 'keepArtifacts' }));
  const diag = fields.field('diag', () => parseBooleanField(body['diag'], { flag: 'diag' }));
  const nativeOptions = fields.field('nativeOptions', () => parseSimNativeOptions(body['nativeOptions']));
  fields.throwIfAny();

  const request: SimRequest = {
    circuit: circuit!,
    solvers: solvers! as SimRequestedSolverId[],
    ...(analyses !== undefined ? { analyses } : {}),
    ...(measures !== undefined ? { measures } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
    ...(keepArtifacts !== undefined ? { keepArtifacts } : {}),
    ...(diag !== undefined ? { diag } : {}),
    ...(nativeOptions !== undefined ? { nativeOptions } : {}),
  };
  const result = await simulate(request, { config, signal });
  if (!res.writableEnded) sendJson(res, 200, result);
}

async function handleSweep(
  res: http.ServerResponse,
  body: Record<string, unknown>,
  opts: ServerOptions,
  signal: AbortSignal,
): Promise<void> {
  const config = await loadServerConfig(opts.config);
  const fields = new FieldErrors();
  fields.field('body', () => rejectUnknownFields(body, SWEEP_FIELDS, 'POST /sweep'));
  const netlist = fields.field('netlist', () => requireNonEmptyString(body['netlist'], 'netlist'));
  const solverRaw = body['solver'] === undefined || body['solver'] === null ? 'ltspice' : body['solver'];
  const solver = fields.field('solver', () => {
    const id = parseSolverId(solverRaw, { flag: 'solver' });
    if (!id) throw new Error('solver is required');
    if (!isSolverEnabled(id, config)) throw new Error(`solver '${id}' is disabled in config`);
    return id;
  });
  const timeoutMs = fields.field('timeoutMs', () => parseTimeoutMs(body['timeoutMs'], { flag: 'timeoutMs' }));
  const maxConcurrency = fields.field('maxConcurrency', () => parsePositiveInt(body['maxConcurrency'], { flag: 'maxConcurrency' }));
  const keep = fields.field('keep', () => parseBooleanField(body['keep'], { flag: 'keep' }));
  const runs = fields.field('runs', () => parsePositiveInt(body['runs'], { flag: 'runs' }));
  const seed = body['seed'] === undefined || body['seed'] === null ? undefined : Number(body['seed']);
  const sweeps = body['sweeps'] as SweepSpec[] | undefined;
  const mcList = body['mc'] as Array<{ param: string; nominal: number; tol: number; distribution?: 'uniform' | 'normal' }> | undefined;
  if ((!sweeps || sweeps.length === 0) && (!mcList || mcList.length === 0)) {
    fields.field('sweeps', () => {
      throw new Error('POST /sweep requires `sweeps` or `mc`');
    });
  }
  fields.throwIfAny();
  await assertNetlistExists(netlist!);

  const mc: McSpec | undefined = mcList
    ? {
        params: mcList,
        runs: runs ?? 100,
        ...(seed !== undefined && Number.isInteger(seed) ? { seed } : {}),
      }
    : undefined;

  const result = await runSweep(netlist!, {
    solver: solver!,
    ...(sweeps ? { sweeps } : {}),
    ...(mc ? { mc } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
    ...(keep ? { keep: true } : {}),
    signal,
    config,
  });
  try {
    if (!res.writableEnded) {
      sendJson(res, 200, {
        mode: result.mode,
        solver: result.solver,
        accounting: result.accounting,
        report: result.report,
        warnings: result.warnings,
        ...(keep ? { workRoot: result.workRoot } : {}),
      });
    }
  } finally {
    if (!keep) await cleanupWorkDir({ workDir: result.workRoot });
  }
}

async function handleRun(res: http.ServerResponse, body: Record<string, unknown>, opts: ServerOptions): Promise<void> {
  const config = await loadServerConfig(opts.config);
  const fields = new FieldErrors();
  fields.field('body', () => rejectUnknownFields(body, RUN_FIELDS, 'POST /run'));
  const netlist = fields.field('netlist', () => requireNonEmptyString(body['netlist'], 'netlist'));
  const solvers = fields.field('solvers', () =>
    parseExternalSolverField(body['solvers'], config, { context: 'run', flag: 'solvers', defaultToFirstEnabled: true }),
  );
  const timeoutMs = fields.field('timeoutMs', () => parseTimeoutMs(body['timeoutMs'], { flag: 'timeoutMs' }));
  fields.throwIfAny();
  await assertNetlistExists(netlist!);

  const results: unknown[] = [];
  for (const id of solvers!) {
    const r = await runOne(netlist!, id, config, {
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    results.push({
      solver: r.solver,
      ok: r.ok,
      durationMs: r.durationMs,
      rawPath: r.rawPath,
      logPath: r.logPath,
      warnings: r.warnings,
      ...(r.error ? { error: r.error } : {}),
      ...(r.metrics ? { metrics: r.metrics } : {}),
    });
  }
  sendJson(res, 200, { netlist, runs: results });
}

async function handleCompare(res: http.ServerResponse, body: Record<string, unknown>, opts: ServerOptions): Promise<void> {
  const config = await loadServerConfig(opts.config);
  const fields = new FieldErrors();
  fields.field('body', () => rejectUnknownFields(body, COMPARE_FIELDS, 'POST /compare'));
  const netlist = fields.field('netlist', () => requireNonEmptyString(body['netlist'], 'netlist'));
  const solvers = fields.field('solvers', () =>
    parseExternalSolverField(body['solvers'], config, { context: 'compare', flag: 'solvers' }),
  );
  const reference = fields.field('reference', () => parseSolverId(body['reference'], { flag: 'reference' }));
  const tolerances = fields.field('tolerances', () => parseTolerances(body['tolerances'], { flag: 'tolerances' }));
  const timeoutMs = fields.field('timeoutMs', () => parseTimeoutMs(body['timeoutMs'], { flag: 'timeoutMs' }));
  fields.throwIfAny();

  if (solvers!.length < 2) {
    throw new RequestValidationError([
      { field: 'solvers', message: `cross-validation needs at least 2 solvers, got ${solvers!.length}: ${solvers!.join(', ')}` },
    ]);
  }
  assertReferenceKnown(reference, solvers!);
  await assertNetlistExists(netlist!);

  const report = await crossValidateByRun(netlist!, solvers!, config, {
    ...(reference !== undefined ? { reference } : {}),
    ...(tolerances !== undefined ? { tolerances } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  sendJson(res, 200, report);
}

async function handleCompareRaw(res: http.ServerResponse, body: Record<string, unknown>): Promise<void> {
  const fields = new FieldErrors();
  fields.field('body', () => rejectUnknownFields(body, COMPARE_RAW_FIELDS, 'POST /compare-raw'));
  const files = fields.field('files', () => parseRawFileEntries(body['files']));
  const reference = fields.field('reference', () => parseSolverId(body['reference'], { flag: 'reference' }));
  const tolerances = fields.field('tolerances', () => parseTolerances(body['tolerances'], { flag: 'tolerances' }));
  fields.throwIfAny();

  assertReferenceKnown(reference, files!.map((f) => f.solver));
  await assertRawFilesExist(files!);
  const report = await compareRawPaths(files!, {
    ...(reference !== undefined ? { reference } : {}),
    ...(tolerances !== undefined ? { tolerances: tolerances as Partial<Tolerances> } : {}),
  });
  sendJson(res, 200, report);
}

const WORKBENCH_HTML_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../ui/workbench.html');

async function handleUi(res: http.ServerResponse): Promise<void> {
  try {
    const html = await readFile(WORKBENCH_HTML_PATH, 'utf8');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  } catch {
    throw new HttpError(404, 'not_found', 'workbench UI asset not found');
  }
}

function handleIndex(res: http.ServerResponse): void {
  sendJson(res, 200, {
    service: 'spicehappy',
    endpoints: {
      'GET /health': 'solver availability',
      'GET /ui': 'SpiceHappy Studio interactive browser workbench (HTML)',
      'POST /sim': '{ circuit, solvers?, analyses?, measures?, timeoutMs?, maxConcurrency?, keepArtifacts? } → SimResult',
      'POST /sweep': '{ netlist, solver?, sweeps?, mc?, runs?, seed?, timeoutMs?, maxConcurrency?, keep? }',
      'POST /run': '{ netlist, solvers?, timeoutMs? }',
      'POST /compare': '{ netlist, solvers?, reference?, tolerances?, timeoutMs? }',
      'POST /compare-raw': '{ files: [{solver, path}], reference?, tolerances? }',
    },
    errors: {
      invalid_request: 'validation failed — 400 with details: [{ field, message }]',
      not_found: 'no route for the request — 404',
      internal_error: 'unexpected server error — 500',
    },
  });
}

async function route(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: ServerOptions,
  signal: AbortSignal,
): Promise<void> {
  const url = req.url ?? '/';
  if (req.method === 'GET' && url === '/health') return handleHealth(res, opts);
  if (req.method === 'GET' && url === '/') return handleIndex(res);
  if (req.method === 'GET' && (url === '/ui' || url === '/ui/')) return handleUi(res);
  if (
    req.method === 'POST' &&
    (url === '/sim' || url === '/sweep' || url === '/run' || url === '/compare' || url === '/compare-raw')
  ) {
    const body = await readJsonBody(req);
    if (url === '/sim') return handleSim(res, body, opts, signal);
    if (url === '/sweep') return handleSweep(res, body, opts, signal);
    if (url === '/run') return handleRun(res, body, opts);
    if (url === '/compare') return handleCompare(res, body, opts);
    return handleCompareRaw(res, body);
  }
  throw new HttpError(404, 'not_found', `no route for ${req.method ?? '?'} ${url}`);
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse, opts: ServerOptions): Promise<void> {
  const controller = new AbortController();
  const onClose = (): void => {
    if (!res.writableEnded) controller.abort();
  };
  req.on('close', onClose);
  try {
    await route(req, res, opts, controller.signal);
  } catch (err) {
    if (res.writableEnded) return;
    if (err instanceof RequestValidationError) {
      sendError(res, 400, 'invalid_request', `invalid request: ${err.message}`, err.details);
      return;
    }
    if (err instanceof HttpError) {
      sendError(res, err.status, err.code, err.message);
      return;
    }
    sendError(res, 500, 'internal_error', (err as Error).message);
  } finally {
    req.off('close', onClose);
  }
}

/* ------------------------------------------------------------------ *
 * 服务器生命周期（导出的 startServer 供测试用 in-process 临时端口）
 * ------------------------------------------------------------------ */

export interface ServerOptions {
  port: string;
  host?: string;
  config?: string;
}

export interface RunningServer {
  server: http.Server;
  host: string;
  port: number;
  close(): Promise<void>;
}

/** 创建并启动 HTTP server（port '0' = 内核分配临时端口，测试用）。 */
export async function startServer(opts: ServerOptions): Promise<RunningServer> {
  const host = opts.host ?? '127.0.0.1';
  const port = Number(opts.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid port: ${opts.port}`);
  const server = http.createServer((req, res) => {
    void handleRequest(req, res, opts);
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address !== null ? address.port : port;
  return {
    server,
    host,
    port: actualPort,
    close: () =>
      new Promise<void>((resolve, reject) => {
        // 测试/客户端可能留着 keep-alive 空闲连接：先强关，避免 close 等到超时。
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

export async function serveCommand(opts: ServerOptions): Promise<void> {
  const running = await startServer(opts);
  console.log(`spicehappy API listening on http://${running.host}:${running.port}`);
  console.log('  GET  /ui          GET  /health   POST /sim   POST /run   POST /compare   POST /compare-raw');
  // keep process alive until Ctrl+C
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      console.log('\nshutting down…');
      void running.close().then(resolve);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
}
