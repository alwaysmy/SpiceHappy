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
 */

import { z } from 'zod';
// Type-only imports: the tool implementations (sim runner, TSC/model tooling,
// jobs runner) are loaded on first use, so MCP `initialize`/`tools/list` do not
// pay for the whole core at startup. `tools/list` still exposes the same 5 tools.
import type { InspectArgs, SimRunArgs, SimSweepArgs } from './tools.js';
import type { MeasureArgs } from './measure.js';
import type { ModelsDecryptArgs, ModelsExtractArgs, ModelsFindArgs, ModelsInventoryArgs } from './models.js';
import type { SchematicImportArgs, TscExportArgs } from './schematic.js';

/** Lazily-loaded tool implementation modules (ESM caches them after first call). */
const toolsModule = () => import('./tools.js');
const jobsModule = () => import('./jobs.js');
const modelsModule = () => import('./models.js');
const measureModule = () => import('./measure.js');
const schematicModule = () => import('./schematic.js');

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
  inputShape: z.ZodRawShape;
  examples?: string[];
  handler: (args: never) => Promise<unknown>;
}

const solverEnum = z.enum(['ltspice', 'ngspice', 'qspice', 'native']);
const externalSolverEnum = z.enum(['ltspice', 'ngspice', 'qspice']);

const circuitShape = z.object({
  path: z.string().optional().describe('Path to a SPICE netlist (.cir/.net/.sp)'),
  text: z.string().optional().describe('Raw netlist text (alternative to path)'),
  name: z.string().optional().describe('Display name when passing text (e.g. rc.cir)'),
});

const simRunShape = {
  circuit: circuitShape,
  solvers: z.array(solverEnum).optional().describe('Default: ["native"]'),
  analyses: z.array(z.string()).optional().describe('Raw analysis cards appended to the netlist (e.g. ".ac dec 10 1 1meg")'),
  measures: z.array(z.string()).optional().describe('Raw .meas cards appended and attributed by analysis type'),
  timeoutMs: z.number().int().positive().optional(),
  maxConcurrency: z.number().int().positive().optional(),
  keepArtifacts: z.boolean().optional(),
} satisfies z.ZodRawShape;

const sweepShape = {
  netlist: z.string().describe('Path to the base netlist'),
  solver: externalSolverEnum.optional().describe('Default: ltspice'),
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
  keep: z.boolean().optional(),
} satisfies z.ZodRawShape;

const jobIdField = {
  jobId: z.string().describe('Job handle returned by jobs_run (job_<hex>)'),
} satisfies z.ZodRawShape;

/** catalog 全量：4 sim + 2 schematic + 4 models + 1 measure + 5 jobs = 16 项内部能力。 */
export const CATALOG: readonly CatalogEntry[] = [
  {
    name: 'sim_run',
    title: 'Run a SPICE simulation',
    description: 'Run one circuit on one or more solvers; analyses are split per card and measurements are returned inline.',
    category: 'sim',
    details:
      '`circuit.path` may be a SPICE netlist OR an LTspice `.asc` schematic (imported headlessly; result.circuit.importedFrom="asc"). ' +
      'Recommended: call `schematic_import` first to validate symbols/connectivity and read the ImportReport, then run the same `.asc` path here.',
    inputShape: simRunShape,
    examples: [
      '{"circuit":{"text":"V1 in 0 AC 1\\nR1 in out 1k\\nC1 out 0 1u\\n.ac dec 10 10 1meg"},"analyses":[".ac dec 10 10 1meg"]}',
      '{"circuit":{"path":"tests/fixtures/asc/rc_sim.asc"},"solvers":["native"]}',
    ],
    handler: async (args) => (await toolsModule()).simRunTool(args as SimRunArgs),
  },
  {
    name: 'sim_compare',
    title: 'Cross-validate solvers',
    description: 'Run the same circuit on at least two solvers and compare per-analysis metrics.',
    category: 'sim',
    details: 'Requires an explicit solvers array with ≥2 entries (no "all" magic string). Native vs ngspice ships with the toolkit.',
    inputShape: {
      ...simRunShape,
      solvers: z.array(solverEnum).min(2).describe('At least two solvers, e.g. ["native","ngspice"]'),
    },
    handler: async (args) => (await toolsModule()).simCompareTool(args as SimRunArgs),
  },
  {
    name: 'sim_sweep',
    title: 'Parameter sweep / external Monte Carlo',
    description: 'Drive an external solver over parameter combinations or Monte Carlo samples.',
    category: 'sim',
    details: 'External solvers only; the native engine has its own Monte Carlo in the CLI `mc` command.',
    inputShape: sweepShape,
    handler: async (args) => (await toolsModule()).simSweepTool(args as SimSweepArgs),
  },
  {
    name: 'inspect',
    title: 'Inspect capabilities',
    description: 'Capability discovery: solver availability, native-engine limits, comparable metric keys, model-source paths.',
    category: 'sim',
    inputShape: {
      kind: z.enum(['solvers', 'limits', 'metrics', 'models']),
    },
    handler: async (args) => (await toolsModule()).inspectTool(args as InspectArgs),
  },
  {
    name: 'schematic_import',
    title: 'Import an LTspice schematic (.asc)',
    description: 'Convert an LTspice .asc schematic to a SPICE netlist and return the structured ImportReport (components, nets, directives, symbol sources, warnings, netlist sha256).',
    category: 'schematic',
    details:
      'Fail-closed: unknown symbols, hierarchy, buses, multi-page and unconnected pins raise an AscImportError; upstream errors are reported instead of a partial netlist. ' +
      'Pass allowUnconnected:true to downgrade unconnected pins to warnings. Use this before sim_run to inspect connectivity; sim_run also accepts a `.asc` path directly.',
    inputShape: {
      file: z.string().describe('Path to an LTspice .asc schematic'),
      out: z.string().optional().describe('Write the imported netlist to this path (recommended, then pass the same path to sim_run)'),
      symbolDirs: z.array(z.string()).optional().describe('Extra .asy symbol directories (highest priority)'),
      ltspiceDir: z.string().optional().describe('LTspice install root (lib/sym + lib/cmp); default: auto-detect'),
      builtinSymbolsOnly: z.boolean().optional().describe('Use only built-in pin maps, skip installed .asy files (headless/deterministic; same as CLI --no-installed-syms)'),
      allowUnconnected: z.boolean().optional().describe('Downgrade unconnected-pin errors to warnings (default false = fail-closed)'),
    } satisfies z.ZodRawShape,
    examples: ['{"file":"tests/fixtures/asc/rc_sim.asc","builtinSymbolsOnly":true,"out":"out/rc_sim.net"}'],
    handler: async (args) => (await schematicModule()).schematicImport(args as SchematicImportArgs),
  },
  {
    name: 'tsc_export',
    title: 'Export a TINA schematic (.tsc) to netlists',
    description: 'Pure-static .TSC → SPICE export (no TINA/Frida): one netlist per analysis plus a manifest with components, model libraries, warnings and per-analysis files.',
    category: 'schematic',
    details:
      'Fail-closed: unsupported component records or missing external model libraries reject the export unless allowMissingModels:true (the manifest then records a warning). ' +
      'No TINA process or GUI window is started; the same code path as CLI `tsc-export`.',
    inputShape: {
      file: z.string().describe('Path to a TINA .TSC schematic'),
      out: z.string().describe('Output directory (one .cir per analysis + <stem>.manifest.json)'),
      analyses: z.array(z.string()).optional().describe('Extra raw analysis cards appended to every exported netlist'),
      measures: z.array(z.string()).optional().describe('Extra raw .meas cards appended to every exported netlist'),
      allowMissingModels: z.boolean().optional().describe('Export even when external model libraries are missing (manifest records a warning); default false = fail-closed'),
    } satisfies z.ZodRawShape,
    examples: ['{"file":"tests/fixtures/tps40140.tsc","out":"out/tps40140"}'],
    handler: async (args) => (await schematicModule()).tscExport(args as TscExportArgs),
  },
  {
    name: 'models_inventory',
    title: 'Inventory a model directory',
    description: 'Scan a model library directory: file counts by detected format plus TINA .tld index entries (name/pins/category/encrypted).',
    category: 'models',
    details: 'Default directory is the installed TINA SPICELIB, else the decrypted-model output dir. Non-recursive by default; bounded scan.',
    inputShape: {
      dir: z.string().optional().describe('Directory to scan (default: TINA SPICELIB / decrypted dir)'),
      recursive: z.boolean().optional().describe('Recurse into subdirectories (default false)'),
      limit: z.number().int().positive().optional().describe('Max entries returned (default 100; totals stay exact)'),
    } satisfies z.ZodRawShape,
    handler: async (args) => (await modelsModule()).modelsInventory(args as ModelsInventoryArgs),
  },
  {
    name: 'models_decrypt',
    title: 'Decrypt / convert a model file',
    description: 'Route a model file by header: TINA encrypted library → static Blowfish decrypt; .TSM container → netlist; PSpice/LTspice → spice-crypt; plaintext → copy.',
    category: 'models',
    details: 'Same routing as the CLI `decrypt` command. `check: true` runs the structural verifier (length, .SUBCKT/.ENDS balance, printable ratio) for TINA libraries.',
    inputShape: {
      file: z.string().describe('Encrypted library, .TSM macro container, or plaintext model file'),
      out: z.string().optional().describe('Output path (default: decryptedDir/<basename>.lib|.cir)'),
      format: z.enum(['auto', 'tina', 'tsm', 'pspice', 'ltspice', 'plain']).optional().describe('Force a format instead of header detection'),
      check: z.boolean().optional().describe('Verify TINA decrypted output structure'),
    } satisfies z.ZodRawShape,
    examples: ['{"file":"D:\\\\...\\\\SPICELIB\\\\DAC882X.LIB","check":true}'],
    handler: async (args) => (await modelsModule()).modelsDecrypt(args as ModelsDecryptArgs),
  },
  {
    name: 'models_extract',
    title: 'Extract embedded PSpice text',
    description: 'Extract embedded SPICE text from a TINA .TSC schematic, or the .SUBCKT netlist from a .TSM macro container.',
    category: 'models',
    details: 'Returns at most `limit` lines inline (default 200); pass `out` to write the full text to a file.',
    inputShape: {
      file: z.string().describe('Path to .TSC or .TSM'),
      kind: z.enum(['auto', 'tsc', 'tsm']).optional().describe('Default: auto (extension + header heuristics)'),
      out: z.string().optional().describe('Write full text to this path'),
      limit: z.number().int().positive().optional().describe('Inline line limit (default 200)'),
    } satisfies z.ZodRawShape,
    handler: async (args) => (await modelsModule()).modelsExtract(args as ModelsExtractArgs),
  },
  {
    name: 'models_find',
    title: 'Find a model definition',
    description: 'Search model libraries for a .SUBCKT/.MODEL name (TINA encrypted libraries are decrypted statically first).',
    category: 'models',
    details: 'Default search dirs: TINA SPICELIB, decrypted dir, config.modelDirs. PSpice/LTspice encrypted files are skipped (need spice-crypt).',
    inputShape: {
      name: z.string().describe('Subcircuit or model name (case-insensitive)'),
      dirs: z.array(z.string()).optional().describe('Search directories (default: TINA SPICELIB / decrypted / config.modelDirs)'),
      recursive: z.boolean().optional().describe('Recurse into subdirectories (default false)'),
      maxFiles: z.number().int().positive().optional().describe('Bound the file scan (default 600)'),
      includeTld: z.boolean().optional().describe('Also match TINA .tld index entries (default true)'),
    } satisfies z.ZodRawShape,
    handler: async (args) => (await modelsModule()).modelsFind(args as ModelsFindArgs),
  },
  {
    name: 'measure',
    title: 'Measure an existing raw file',
    description: 'Post-process a .raw waveform file (no re-simulation) into the same metrics sim_run returns: AC gain/bandwidth, transient min/max/final/mean/rms/rise time, noise density.',
    category: 'measure',
    details: 'Use this to re-analyze artifacts from a previous sim_run with keepArtifacts:true, at zero simulation cost.',
    inputShape: {
      raw: z.string().describe('Path to a SPICE .raw file (LTspice/ngspice/QSPICE auto-detected)'),
      dialect: z.enum(['ltspice', 'ngspice', 'qspice']).optional().describe('Override dialect detection (old ngspice raw files have no Command: header)'),
      variables: z.array(z.string()).optional().describe('Only return these variable names (case-insensitive, e.g. ["v(out)"])'),
    } satisfies z.ZodRawShape,
    examples: ['{"raw":"examples/smoke/ngspice/rc_ac.raw","variables":["v(out)"]}'],
    handler: async (args) => (await measureModule()).measureRawFile(args as MeasureArgs),
  },
  {
    name: 'jobs_run',
    title: 'Start an asynchronous simulation',
    description: 'Start a simulation in the background and return a job handle immediately (jobs_status / jobs_wait / jobs_cancel).',
    category: 'jobs',
    details: 'Same request surface as sim_run. Job state completed + result.status fail is a normal domain result; only runner exceptions produce state failed.',
    inputShape: simRunShape,
    handler: async (args) => {
      const [{ jobs }, { buildSimRequest }] = await Promise.all([jobsModule(), toolsModule()]);
      return jobs.start(buildSimRequest(args as SimRunArgs));
    },
  },
  {
    name: 'jobs_status',
    title: 'Get job status',
    description: 'Return one job envelope (state, timestamps, request summary, and result once completed).',
    category: 'jobs',
    inputShape: jobIdField,
    handler: async (args) => (await jobsModule()).jobs.status((args as { jobId: string }).jobId),
  },
  {
    name: 'jobs_wait',
    title: 'Wait for a job',
    description: 'Wait (bounded) for a job to reach a terminal state; returns the envelope plus timedOut when the deadline hits.',
    category: 'jobs',
    details: 'Default wait 30 s, max 10 min. Timeout does not cancel the job.',
    inputShape: {
      ...jobIdField,
      timeoutMs: z.number().int().positive().optional().describe('Max wait in ms (default 30000, cap 600000)'),
    },
    handler: async (args) => (await jobsModule()).jobs.wait((args as { jobId: string; timeoutMs?: number }).jobId, (args as { timeoutMs?: number }).timeoutMs),
  },
  {
    name: 'jobs_cancel',
    title: 'Cancel a job',
    description: 'Cancel a running job (idempotent; a terminal job simply returns its state).',
    category: 'jobs',
    inputShape: jobIdField,
    handler: async (args) => (await jobsModule()).jobs.cancel((args as { jobId: string }).jobId),
  },
  {
    name: 'jobs_list',
    title: 'List recent jobs',
    description: 'List recent job envelopes, newest first (no inline results).',
    category: 'jobs',
    inputShape: {
      limit: z.number().int().positive().optional().describe('Max jobs returned (default 20)'),
    },
    handler: async (args) => ({ jobs: (await jobsModule()).jobs.list((args as { limit?: number }).limit) }),
  },
];

const BY_NAME = new Map(CATALOG.map((entry) => [entry.name, entry]));

/** 直接暴露在 tools/list 里的 4 个入口（catalog 中的 sim 类）。 */
export const CORE_TOOL_NAMES = ['sim_run', 'sim_compare', 'sim_sweep', 'inspect'] as const;

/** 网关工具名：内部 catalog 的唯一发现/调用入口。 */
export const GATEWAY_TOOL_NAME = 'spicehappy';

/** tools/list 的完整暴露面（必须 ≤5——客户端启动时只会看到这 5 个 schema）。 */
export const EXPOSED_TOOL_NAMES: readonly string[] = [...CORE_TOOL_NAMES, GATEWAY_TOOL_NAME];

export const GATEWAY_TOOL_DESCRIPTION =
  'Progressive-discovery gateway: action=search returns capability names + one-line descriptions; ' +
  'action=describe returns the full JSON parameter schema for one capability; action=call executes it. ' +
  'Search first, describe before call, and pass only arguments that the described schema defines.';

export const gatewayInputShape: z.ZodRawShape = {
  action: z.enum(['search', 'describe', 'call']).describe('search: list capabilities (short names/descriptions); describe: full parameter schema; call: execute'),
  query: z.string().optional().describe('search: keywords (e.g. "model", "decrypt", "raw", "sweep"); omit to list everything'),
  name: z.string().optional().describe('describe/call: capability name returned by search (e.g. "models_decrypt")'),
  arguments: z.record(z.string(), z.unknown()).optional().describe('call: arguments object matching the schema returned by describe'),
};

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

/** search：只返回名字+短描述（不返回 schema，避免启动/搜索把上下文塞满）。 */
export function searchCatalog(query?: string): CatalogSearchResult {
  const tokens = (query ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const entries = CATALOG.filter((entry) => {
    if (tokens.length === 0) return true;
    const haystack = `${entry.name} ${entry.title} ${entry.description} ${entry.category}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  }).map(({ name, title, description, category }) => ({ name, title, description, category }));
  return { entries, total: entries.length };
}

/** describe：完整参数 schema（zod → JSON Schema，input 口径）+ 示例。 */
export function describeCatalog(name: string): CatalogDescription {
  const entry = BY_NAME.get(name);
  if (!entry) {
    throw new Error(`unknown catalog entry '${name}'; use action="search" to list capabilities`);
  }
  const { $schema: _schema, ...inputSchema } = z.toJSONSchema(z.object(entry.inputShape), {
    io: 'input',
  }) as Record<string, unknown>;
  return {
    name: entry.name,
    title: entry.title,
    description: entry.description,
    category: entry.category,
    ...(entry.details ? { details: entry.details } : {}),
    inputSchema,
    ...(entry.examples ? { examples: entry.examples } : {}),
  };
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

/** call：按条目的 zod schema 校验后执行；未知条目/非法参数都给出可纠正的错误。 */
export async function callCatalog(name: string, rawArgs: unknown): Promise<unknown> {
  const entry = BY_NAME.get(name);
  if (!entry) {
    throw new CatalogCallError(`unknown catalog entry '${name}'; use action="search" to list capabilities`);
  }
  const parsed = z.object(entry.inputShape).safeParse(rawArgs ?? {});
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
