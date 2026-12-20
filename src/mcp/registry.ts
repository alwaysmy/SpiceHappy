/**
 * MCP 内部能力目录（catalog）+ 渐进式发现协议。
 *
 * 对外只暴露 5 个工具（见 `EXPOSED_TOOL_NAMES`）：
 *   sim_run / sim_compare / sim_sweep / inspect / spicehappy（网关）
 *
 * 其余能力全部收在 catalog 里，通过网关按需发现：
 *   action=search    → [{name, title, description, category}]（**不给 schema**，省 token）
 *   action=describe  → 完整 JSON Schema + 示例（模型必须拿到的唯一权威参数来源）
 *   action=call      → 用该条目的 zod schema 校验后执行
 *
 * 为什么不是隐藏式 dispatcher（KiCAD `execute_tool` 的反证，见 docs/mcp-design.md §1.3）：
 * describe 会把**完整 schema** 返回给模型，call 再按同一 schema 强校验；模型不需要、
 * 也不能靠猜参数。search 只是"少传 schema"，不是"不给 schema"。
 *
 * 冷启动（task-35）：catalog 元数据是纯字面量；16 条 zod schema 由 `lazyShape` 首次
 * 访问时才构造并缓存（search / 未涉及条目不会付构造成本），describe 的 JSON Schema
 * 与 call 的 `z.object` 也各缓存一次。注册 5 个对外工具仍会构造其对应 schema。
 */

import type { ZodRawShape } from 'zod';
import { getZod } from './interop.js';
// Type-only imports: the tool implementations (sim runner, TSC/model tooling,
// jobs runner) are loaded on first use, so MCP `initialize`/`tools/list` do not
// pay for the whole core at startup. `tools/list` still exposes the same 5 tools.
import type { InspectArgs, NetlistLintArgs, SimRunArgs, SimSweepArgs } from './tools.js';
import type { MeasureArgs } from './measure.js';
import type { ModelsDecryptArgs, ModelsExtractArgs, ModelsFindArgs, ModelsInventoryArgs } from './models.js';
import type { SchematicImportArgs, TscExportArgs } from './schematic.js';

/** Lazily-loaded tool implementation modules (ESM caches them after first call). */
const toolsModule = () => import('./tools.js');
const jobsModule = () => import('./jobs.js');
const modelsModule = () => import('./models.js');
const measureModule = () => import('./measure.js');
const schematicModule = () => import('./schematic.js');

type Zod = ReturnType<typeof getZod>;
type ZodObjectSchema = ReturnType<Zod['object']>;

export type CatalogCategory = 'sim' | 'schematic' | 'models' | 'measure' | 'jobs';

/** 内部能力条目：`inputShape` 是唯一参数权威（zod → JSON Schema → 运行时校验）。 */
export interface CatalogEntry {
  name: string;
  title: string;
  /** 一行短描述：search 只返回它（不返回 schema） */
  description: string;
  /** describe 返回的补充说明（陷阱/前置条件），不重复 schema 内容 */
  details?: string;
  category: CatalogCategory;
  /** 惰性构造：首次访问（注册/describe/call）才创建，随后缓存（见 `lazyShape`）。 */
  readonly inputShape: ZodRawShape;
  examples?: string[];
  handler: (args: never) => Promise<unknown>;
}

/* ------------------------------------------------------------------ *
 * Lazy shapes: 16 条 schema 只在被访问时构造一次。
 * ------------------------------------------------------------------ */

const shapeCache = new Map<string, ZodRawShape>();

/** 延迟构造 + 缓存的 zod raw shape（key 稳定，重复访问返回同一对象）。 */
function lazyShape(key: string, build: (z: Zod) => ZodRawShape): () => ZodRawShape {
  return () => {
    const cached = shapeCache.get(key);
    if (cached) return cached;
    const shape = build(getZod());
    shapeCache.set(key, shape);
    return shape;
  };
}

const solverEnum = (z: Zod) => z.enum(['ltspice', 'ngspice', 'qspice', 'native', 'hspice', 'auto']);
const sweepSolverEnum = (z: Zod) => z.enum(['ltspice', 'ngspice', 'qspice', 'native']);
const mcMeasureModeEnum = (z: Zod) =>
  z.enum([
    'final',
    'max',
    'min',
    'mean',
    'rms',
    'riseTime1090',
    'bw3dB',
    'peakGainDb',
    'dcGainDb',
    'unityGainFreq',
    'phaseAtBw',
  ]);

const buildSimRunShape = (z: Zod): ZodRawShape => ({
  circuit: z.object({
    path: z.string().optional().describe('Netlist (.cir/.net/.sp) or schematic (.asc/.tsc) path'),
    text: z.string().optional().describe('Inline netlist text'),
    name: z.string().optional().describe('Display name for text input (e.g. rc.cir)'),
    baseDir: z.string().optional().describe('Base dir for relative .include/.lib in text input'),
  }),
  solvers: z.array(solverEnum(z)).optional().describe('Default: ["native"]; use "auto" to pick automatically'),
  analyses: z.array(z.string()).optional().describe('Extra analysis cards (e.g. ".ac dec 10 1 1meg")'),
  measures: z.array(z.string()).optional().describe('Extra .meas cards'),
  timeoutMs: z.number().int().positive().optional(),
  maxConcurrency: z.number().int().positive().optional(),
  keepArtifacts: z.boolean().optional(),
  diag: z
    .boolean()
    .optional()
    .describe('Attach operating-point diagnostics (rail-clamped nodes, near-zero branches, and native device regions)'),
  allowUnsupportedModelParams: z
    .boolean()
    .optional()
    .describe('Diagnostics only: warn instead of failing on unsupported native model params'),
});

const simRunShape = lazyShape('sim_run', buildSimRunShape);

const simCompareShape = lazyShape('sim_compare', (z) => ({
  ...buildSimRunShape(z),
  solvers: z.array(solverEnum(z)).min(2).describe('>=2 solvers, e.g. ["native","ngspice"]'),
}));

const sweepShape = lazyShape('sim_sweep', (z) => ({
  netlist: z.string().describe('Path to base netlist'),
  solver: sweepSolverEnum(z).optional().describe('Default: ltspice (use "native" for in-process MC)'),
  sweeps: z
    .array(
      z.object({
        param: z.string(),
        kind: z.enum(['lin', 'log', 'list']),
        start: z.number().optional(),
        stop: z.number().optional(),
        points: z.number().int().positive().optional(),
        values: z.array(z.number()).optional(),
      }),
    )
    .optional(),
  mc: z
    .array(
      z.object({
        param: z.string(),
        nominal: z.number(),
        tol: z.number().nonnegative(),
        distribution: z.enum(['uniform', 'normal']).optional(),
      }),
    )
    .optional(),
  runs: z.number().int().positive().optional(),
  seed: z.number().int().optional(),
  timeoutMs: z.number().int().positive().optional(),
  maxConcurrency: z.number().int().positive().optional().describe('Max parallel external runs (default min(4, CPUs))'),
  keep: z.boolean().optional(),
  analysis: z.string().optional().describe('Native MC only: raw analysis card (empty = .op)'),
  sampling: z.enum(['mc', 'lhs']).optional().describe('Native MC only: sampling method'),
  measure: z.object({ node: z.string(), mode: mcMeasureModeEnum(z) }).optional().describe('Native MC only: target node & metric'),
  spec: z.object({ min: z.number().optional(), max: z.number().optional() }).optional().describe('Native MC only: yield spec bounds'),
}));

const jobIdField = lazyShape('job_id', (z) => ({
  jobId: z.string().describe('Job handle returned by jobs_run (job_<hex>)'),
}));

const jobsWaitShape = lazyShape('jobs_wait', (z) => ({
  ...jobIdField(),
  timeoutMs: z.number().int().positive().optional().describe('Max wait in ms (default 30000, cap 600000)'),
}));

let gatewayShape: ZodRawShape | undefined;

/** 网关工具的 schema（同样只在注册时构造一次）。 */
export function getGatewayInputShape(): ZodRawShape {
  if (!gatewayShape) {
    const z = getZod();
    gatewayShape = {
      action: z
        .enum(['search', 'describe', 'call'])
        .describe('search: list capabilities (short names/descriptions); describe: full parameter schema; call: execute'),
      query: z.string().optional().describe('search: keywords (e.g. "model", "decrypt", "raw", "sweep"); omit to list everything'),
      name: z.string().optional().describe('describe/call: capability name returned by search (e.g. "models_decrypt")'),
      arguments: z.record(z.string(), z.unknown()).optional().describe('call: arguments object matching the schema returned by describe'),
    };
  }
  return gatewayShape;
}

/* ------------------------------------------------------------------ *
 * Catalog
 * ------------------------------------------------------------------ */

interface CatalogSpec {
  name: string;
  title: string;
  description: string;
  details?: string;
  category: CatalogCategory;
  examples?: string[];
  shape: () => ZodRawShape;
  handler: (args: never) => Promise<unknown>;
}

/** 构造 catalog 条目：`inputShape` 以 getter 暴露惰性 shape（首次访问才构造）。 */
function defineEntry(spec: CatalogSpec): CatalogEntry {
  let shape: ZodRawShape | undefined;
  return {
    name: spec.name,
    title: spec.title,
    description: spec.description,
    category: spec.category,
    get inputShape() {
      shape ??= spec.shape();
      return shape;
    },
    handler: spec.handler,
    ...(spec.details !== undefined ? { details: spec.details } : {}),
    ...(spec.examples !== undefined ? { examples: spec.examples } : {}),
  };
}

/** catalog 全量：5 sim + 2 schematic + 4 models + 1 measure + 5 jobs = 17 项内部能力。 */
export const CATALOG: readonly CatalogEntry[] = [
  defineEntry({
    name: 'sim_run',
    title: 'Run a SPICE simulation',
    description: 'Run one circuit on one or more solvers; analyses are split per card and measurements are returned inline.',
    category: 'sim',
    details: 'Accepts netlist, .asc, or .tsc path; use solvers=["auto"] for automatic engine selection.',
    shape: simRunShape,
    examples: [
      '{"circuit":{"text":"V1 in 0 AC 1\\nR1 in out 1k\\nC1 out 0 1u\\n.ac dec 10 10 1meg"},"analyses":[".ac dec 10 10 1meg"]}',
      '{"circuit":{"path":"tests/fixtures/asc/rc_sim.asc"},"solvers":["native"]}',
    ],
    handler: async (args) => (await toolsModule()).simRunTool(args as SimRunArgs),
  }),
  defineEntry({
    name: 'sim_compare',
    title: 'Cross-validate solvers',
    description: 'Run the same circuit on at least two solvers and compare per-analysis metrics.',
    category: 'sim',
    details: 'Requires an explicit solvers array with ≥2 entries (no "all" magic string). Native vs ngspice ships with the toolkit.',
    shape: simCompareShape,
    handler: async (args) => (await toolsModule()).simCompareTool(args as SimRunArgs),
  }),
  defineEntry({
    name: 'sim_sweep',
    title: 'Parameter sweep / external Monte Carlo',
    description: 'Drive an external solver over parameter combinations or Monte Carlo samples.',
    category: 'sim',
    details: 'External solvers run parametric sweeps/MC in parallel; solver="native" runs in-process MC/LHS (requires mc + measure).',
    shape: sweepShape,
    handler: async (args) => (await toolsModule()).simSweepTool(args as SimSweepArgs),
  }),
  defineEntry({
    name: 'inspect',
    title: 'Inspect capabilities',
    description: 'Capability discovery: solver availability, native-engine limits, comparable metric keys, model-source paths.',
    category: 'sim',
    shape: lazyShape('inspect', (z) => ({
      kind: z.enum(['solvers', 'limits', 'metrics', 'models']),
    })),
    handler: async (args) => (await toolsModule()).inspectTool(args as InspectArgs),
  }),
  defineEntry({
    name: 'netlist_lint',
    title: 'Static SPICE netlist lint',
    description: 'Zero-simulation static check: subcircuit pin signatures, duplicate elements, undefined models/subckts, dangling nodes, and forbidden directives.',
    category: 'sim',
    details: 'Pass either `path` or inline `text`. Use `subckt` + `pins` to enforce exact DUT pin signatures before running long simulations.',
    shape: lazyShape('netlist_lint', (z) => ({
      path: z.string().optional().describe('Path to a SPICE netlist file on disk'),
      text: z.string().optional().describe('Inline SPICE netlist source text'),
      baseDir: z.string().optional().describe('Base directory for resolving .include/.lib when passing inline text'),
      subckt: z.string().optional().describe('Expected .subckt name to verify'),
      pins: z.array(z.string()).optional().describe('Expected ordered pin names for `subckt`'),
      target: z.enum(['native', 'ngspice', 'ltspice']).optional().describe('Optional target solver for dialect checks'),
      forbid: z.array(z.string()).optional().describe('Forbidden directive names (e.g. [".control", "wrdata"])'),
    })),
    examples: [
      '{"path":"dut.cir","subckt":"inamp","pins":["vip","vim","vout","vcc","vee","gnd"]}',
      '{"text":".subckt amp in out vcc gnd\\nR1 in out 1k\\n.ends\\n","subckt":"amp","pins":["in","out","vcc","gnd"]}',
    ],
    handler: async (args) => (await toolsModule()).netlistLintTool(args as NetlistLintArgs),
  }),
  defineEntry({
    name: 'schematic_import',
    title: 'Import an LTspice schematic (.asc)',
    description: 'Convert an LTspice .asc schematic to a SPICE netlist and return the structured ImportReport (components, nets, directives, symbol sources, warnings, netlist sha256).',
    category: 'schematic',
    details: 'Supports flat, Prefix-X, buses, multi-page, and hierarchical .asc. Fail-closed on unknown symbols/unconnected pins (pass allowUnconnected:true to warn).',
    shape: lazyShape('schematic_import', (z) => ({
      file: z.string().describe('Path to an LTspice .asc schematic'),
      out: z.string().optional().describe('Write the imported netlist to this path (recommended, then pass the same path to sim_run)'),
      symbolDirs: z.array(z.string()).optional().describe('Extra .asy symbol directories (highest priority)'),
      ltspiceDir: z.string().optional().describe('LTspice install root (lib/sym + lib/cmp); default: auto-detect'),
      builtinSymbolsOnly: z.boolean().optional().describe('Use only built-in pin maps, skip installed .asy files (headless/deterministic; same as CLI --no-installed-syms)'),
      allowUnconnected: z.boolean().optional().describe('Downgrade unconnected-pin errors to warnings (default false = fail-closed)'),
    })),
    examples: ['{"file":"tests/fixtures/asc/rc_sim.asc","builtinSymbolsOnly":true,"out":"out/rc_sim.net"}'],
    handler: async (args) => (await schematicModule()).schematicImport(args as SchematicImportArgs),
  }),
  defineEntry({
    name: 'tsc_export',
    title: 'Export a TINA schematic (.tsc) to netlists',
    description: 'Pure-static .TSC → SPICE export (no TINA/Frida): one netlist per analysis plus a manifest with components, model libraries, warnings and per-analysis files.',
    category: 'schematic',
    details: 'Pure static export (no TINA GUI). Fail-closed on unsupported records or missing external libs unless allowMissingModels:true.',
    shape: lazyShape('tsc_export', (z) => ({
      file: z.string().describe('Path to a TINA .TSC schematic'),
      out: z.string().describe('Output directory (one .cir per analysis + <stem>.manifest.json)'),
      analyses: z.array(z.string()).optional().describe('Extra raw analysis cards appended to every exported netlist'),
      measures: z.array(z.string()).optional().describe('Extra raw .meas cards appended to every exported netlist'),
      allowMissingModels: z.boolean().optional().describe('Export even when external model libraries are missing (manifest records a warning); default false = fail-closed'),
    })),
    examples: ['{"file":"tests/fixtures/tps40140.tsc","out":"out/tps40140"}'],
    handler: async (args) => (await schematicModule()).tscExport(args as TscExportArgs),
  }),
  defineEntry({
    name: 'models_inventory',
    title: 'Inventory a model directory',
    description: 'Scan a model library directory: file counts by detected format plus TINA .tld index entries (name/pins/category/encrypted).',
    category: 'models',
    details: 'Default directory is the installed TINA SPICELIB, else the decrypted-model output dir. Non-recursive by default; bounded scan.',
    shape: lazyShape('models_inventory', (z) => ({
      dir: z.string().optional().describe('Directory to scan (default: TINA SPICELIB / decrypted dir)'),
      recursive: z.boolean().optional().describe('Recurse into subdirectories (default false)'),
      limit: z.number().int().positive().optional().describe('Max entries returned (default 100; totals stay exact)'),
    })),
    handler: async (args) => (await modelsModule()).modelsInventory(args as ModelsInventoryArgs),
  }),
  defineEntry({
    name: 'models_decrypt',
    title: 'Decrypt / convert a model file',
    description: 'Route a model file by header: TINA encrypted library → static Blowfish decrypt; .TSM container → netlist; PSpice/LTspice → spice-crypt; plaintext → copy.',
    category: 'models',
    details: 'Same routing as the CLI `decrypt` command. `check: true` runs the structural verifier (length, .SUBCKT/.ENDS balance, printable ratio) for TINA libraries.',
    shape: lazyShape('models_decrypt', (z) => ({
      file: z.string().describe('Encrypted library, .TSM macro container, or plaintext model file'),
      out: z.string().optional().describe('Output path (default: decryptedDir/<basename>.lib|.cir)'),
      format: z.enum(['auto', 'tina', 'tsm', 'pspice', 'ltspice', 'plain']).optional().describe('Force a format instead of header detection'),
      check: z.boolean().optional().describe('Verify TINA decrypted output structure'),
    })),
    examples: ['{"file":"D:\\\\...\\\\SPICELIB\\\\DAC882X.LIB","check":true}'],
    handler: async (args) => (await modelsModule()).modelsDecrypt(args as ModelsDecryptArgs),
  }),
  defineEntry({
    name: 'models_extract',
    title: 'Extract embedded PSpice text',
    description: 'Extract embedded SPICE text from a TINA .TSC schematic, or the .SUBCKT netlist from a .TSM macro container.',
    category: 'models',
    details: 'Returns at most `limit` lines inline (default 200); pass `out` to write the full text to a file.',
    shape: lazyShape('models_extract', (z) => ({
      file: z.string().describe('Path to .TSC or .TSM'),
      kind: z.enum(['auto', 'tsc', 'tsm']).optional().describe('Default: auto (extension + header heuristics)'),
      out: z.string().optional().describe('Write full text to this path'),
      limit: z.number().int().positive().optional().describe('Inline line limit (default 200)'),
    })),
    handler: async (args) => (await modelsModule()).modelsExtract(args as ModelsExtractArgs),
  }),
  defineEntry({
    name: 'models_find',
    title: 'Find a model definition',
    description: 'Search model libraries for a .SUBCKT/.MODEL name (TINA encrypted libraries are decrypted statically first).',
    category: 'models',
    details: 'Default search dirs: TINA SPICELIB, decrypted dir, config.modelDirs. PSpice/LTspice encrypted files are skipped (need spice-crypt).',
    shape: lazyShape('models_find', (z) => ({
      name: z.string().describe('Subcircuit or model name (case-insensitive)'),
      dirs: z.array(z.string()).optional().describe('Search directories (default: TINA SPICELIB / decrypted / config.modelDirs)'),
      recursive: z.boolean().optional().describe('Recurse into subdirectories (default false)'),
      maxFiles: z.number().int().positive().optional().describe('Bound the file scan (default 600)'),
      includeTld: z.boolean().optional().describe('Also match TINA .tld index entries (default true)'),
    })),
    handler: async (args) => (await modelsModule()).modelsFind(args as ModelsFindArgs),
  }),
  defineEntry({
    name: 'measure',
    title: 'Measure an existing raw file',
    description: 'Post-process a .raw waveform file (no re-simulation) into the same metrics sim_run returns: AC gain/bandwidth, transient min/max/final/mean/rms/rise time, noise density.',
    category: 'measure',
    details: 'Use this to re-analyze artifacts from a previous sim_run with keepArtifacts:true, at zero simulation cost.',
    shape: lazyShape('measure', (z) => ({
      raw: z.string().describe('Path to a SPICE .raw file (LTspice/ngspice/QSPICE auto-detected)'),
      dialect: z.enum(['ltspice', 'ngspice', 'qspice']).optional().describe('Override dialect detection (old ngspice raw files have no Command: header)'),
      variables: z.array(z.string()).optional().describe('Only return these variable names (case-insensitive, e.g. ["v(out)"])'),
    })),
    examples: ['{"raw":"examples/smoke/ngspice/rc_ac.raw","variables":["v(out)"]}'],
    handler: async (args) => (await measureModule()).measureRawFile(args as MeasureArgs),
  }),
  defineEntry({
    name: 'jobs_run',
    title: 'Start an asynchronous simulation',
    description: 'Start a simulation in the background and return a job handle immediately (jobs_status / jobs_wait / jobs_cancel).',
    category: 'jobs',
    details: 'Same request surface as sim_run. Job state completed + result.status fail is a normal domain result; only runner exceptions produce state failed.',
    shape: simRunShape,
    handler: async (args) => {
      const [{ jobs }, { buildSimRequest }] = await Promise.all([jobsModule(), toolsModule()]);
      return jobs.start(buildSimRequest(args as SimRunArgs));
    },
  }),
  defineEntry({
    name: 'jobs_status',
    title: 'Get job status',
    description: 'Return one job envelope (state, timestamps, request summary, and result once completed).',
    category: 'jobs',
    shape: jobIdField,
    handler: async (args) => (await jobsModule()).jobs.status((args as { jobId: string }).jobId),
  }),
  defineEntry({
    name: 'jobs_wait',
    title: 'Wait for a job',
    description: 'Wait (bounded) for a job to reach a terminal state; returns the envelope plus timedOut when the deadline hits.',
    category: 'jobs',
    details: 'Default wait 30 s, max 10 min. Timeout does not cancel the job.',
    shape: jobsWaitShape,
    handler: async (args) =>
      (await jobsModule()).jobs.wait(
        (args as { jobId: string; timeoutMs?: number }).jobId,
        (args as { timeoutMs?: number }).timeoutMs,
      ),
  }),
  defineEntry({
    name: 'jobs_cancel',
    title: 'Cancel a job',
    description: 'Cancel a running job (idempotent; a terminal job simply returns its state).',
    category: 'jobs',
    shape: jobIdField,
    handler: async (args) => (await jobsModule()).jobs.cancel((args as { jobId: string }).jobId),
  }),
  defineEntry({
    name: 'jobs_list',
    title: 'List recent jobs',
    description: 'List recent job envelopes, newest first (no inline results).',
    category: 'jobs',
    shape: lazyShape('jobs_list', (z) => ({
      limit: z.number().int().positive().optional().describe('Max jobs returned (default 20)'),
    })),
    handler: async (args) => ({ jobs: (await jobsModule()).jobs.list((args as { limit?: number }).limit) }),
  }),
];

const BY_NAME = new Map(CATALOG.map((entry) => [entry.name, entry]));

/** 直接暴露在 tools/list 里的 4 个入口（catalog 中的 sim 类）。 */
export const CORE_TOOL_NAMES = ['sim_run', 'sim_compare', 'sim_sweep', 'inspect'] as const;

/** 网关工具名：内部 catalog 的唯一发现/调用入口。 */
export const GATEWAY_TOOL_NAME = 'spicehappy';

/** tools/list 的完整暴露面（必须 ≤5——客户端启动时只会看到这 5 个 schema）。 */
export const EXPOSED_TOOL_NAMES: readonly string[] = [...CORE_TOOL_NAMES, GATEWAY_TOOL_NAME];

export const GATEWAY_TOOL_DESCRIPTION =
  'Gateway for extra capabilities: action=search (list), action=describe (schema), action=call (execute). Always describe before call.';

export interface CatalogSummary {
  name: string;
  title: string;
  description: string;
  category: CatalogCategory;
}

export interface CatalogDescription extends CatalogSummary {
  details?: string;
  inputSchema: Record<string, unknown>;
  examples?: string[];
}

export function getCatalogEntry(name: string): CatalogEntry | undefined {
  return BY_NAME.get(name);
}

export interface CatalogSearchResult {
  entries: CatalogSummary[];
  total: number;
}

/** search：只返回名字+短描述（不返回 schema，也不构造 schema，避免启动/搜索把上下文塞满）。 */
export function searchCatalog(query?: string): CatalogSearchResult {
  const tokens = (query ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const entries = CATALOG.filter((entry) => {
    if (tokens.length === 0) return true;
    const haystack = `${entry.name} ${entry.title} ${entry.description} ${entry.category}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  }).map(({ name, title, description, category }) => ({ name, title, description, category }));
  return { entries, total: entries.length };
}

/** describe 结果缓存：zod → JSON Schema 每条目只生成一次。 */
const descriptionCache = new Map<string, CatalogDescription>();

/** describe：完整参数 schema（zod → JSON Schema，input 口径）+ 示例（生成一次后缓存）。 */
export function describeCatalog(name: string): CatalogDescription {
  const cached = descriptionCache.get(name);
  if (cached) return cached;
  const entry = BY_NAME.get(name);
  if (!entry) {
    throw new Error(`unknown catalog entry '${name}'; use action="search" to list capabilities`);
  }
  const z = getZod();
  const { $schema: _schema, ...inputSchema } = z.toJSONSchema(z.object(entry.inputShape), {
    io: 'input',
  }) as Record<string, unknown>;
  const description: CatalogDescription = {
    name: entry.name,
    title: entry.title,
    description: entry.description,
    category: entry.category,
    ...(entry.details ? { details: entry.details } : {}),
    inputSchema,
    ...(entry.examples ? { examples: entry.examples } : {}),
  };
  descriptionCache.set(name, description);
  return description;
}

export interface CatalogIssue {
  path: string;
  message: string;
}

/** call 的参数校验错误（带 zod issue 明细，客户端可据此纠正）。 */
export class CatalogCallError extends Error {
  override name = 'CatalogCallError';
  readonly issues: CatalogIssue[];

  constructor(message: string, issues: CatalogIssue[] = []) {
    super(message);
    this.issues = issues;
  }
}

/** call 校验用的 z.object 缓存（每条目只构造一次）。 */
const objectSchemaCache = new Map<string, ZodObjectSchema>();

function objectSchemaFor(entry: CatalogEntry): ZodObjectSchema {
  let schema = objectSchemaCache.get(entry.name);
  if (!schema) {
    schema = getZod().object(entry.inputShape);
    objectSchemaCache.set(entry.name, schema);
  }
  return schema;
}

/** call：按条目的 zod schema 校验后执行；未知条目/非法参数都给出可纠正的错误。 */
export async function callCatalog(name: string, rawArgs: unknown): Promise<unknown> {
  const entry = BY_NAME.get(name);
  if (!entry) {
    throw new CatalogCallError(`unknown catalog entry '${name}'; use action="search" to list capabilities`);
  }
  const parsed = objectSchemaFor(entry).safeParse(rawArgs ?? {});
  if (!parsed.success) {
    const issues: CatalogIssue[] = parsed.error.issues.map((issue) => ({
      path: issue.path.map((p) => String(p)).join('.') || '(root)',
      message: issue.message,
    }));
    throw new CatalogCallError(
      `invalid arguments for '${name}': ${issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`,
      issues,
    );
  }
  return (entry.handler as (args: unknown) => Promise<unknown>)(parsed.data);
}

export interface GatewayArgs {
  action: 'search' | 'describe' | 'call';
  query?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

/** 网关分发（server.ts 只做 JSON-RPC 包装；测试可直接调用）。 */
export async function runGateway(args: GatewayArgs): Promise<unknown> {
  if (args.action === 'search') {
    const found = searchCatalog(args.query);
    return {
      ...found,
      hint: 'Use action="describe" with a name to get the full parameter schema, then action="call".',
    };
  }
  const name = args.name?.trim();
  if (!name) {
    throw new Error(`action "${args.action}" requires "name" (use action="search" to list capabilities)`);
  }
  if (args.action === 'describe') return describeCatalog(name);
  return { name, result: await callCatalog(name, args.arguments ?? {}) };
}
