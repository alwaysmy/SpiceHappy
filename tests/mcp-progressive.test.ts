/**
 * MCP 渐进式发现回归（进程内）：
 *  - 暴露面：tools/list 用的 EXPOSED_TOOL_NAMES ≤5（4 核心 + 网关）
 *  - catalog：search 只给短描述、describe 才给完整 JSON Schema、call 用 zod 校验
 *  - models：inventory / extract / find / decrypt（真实 DAC882X + --check）
 *  - schematic：schematic_import（.asc → 网表 + ImportReport）/ tsc_export（.tsc → 网表 + manifest），
 *    含 fail-closed 与"先 import 再 sim_run"的 e2e
 *  - measure：raw 后处理与 sim 同源指标
 *  - jobs：状态机 / wait 超时 / cancel（注入 runner）+ catalog 端到端
 */

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CATALOG,
  EXPOSED_TOOL_NAMES,
  CatalogCallError,
  callCatalog,
  describeCatalog,
  runGateway,
  searchCatalog,
} from '../src/mcp/registry.js';
import { JobManager } from '../src/mcp/jobs.js';
import type { DecryptModelResult } from '../src/cli/decrypt.js';
import type { ModelsExtractResult, ModelsFindResult, ModelsInventoryResult } from '../src/mcp/models.js';
import type { SchematicImportResult, TscExportResult } from '../src/mcp/schematic.js';
import type { MeasureResult } from '../src/mcp/measure.js';
import type { SimRequest, SimResult } from '../src/core/sim/contract.js';
import { tinaPath } from './support/tina-env.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const RC_AC = '* rc\nV1 in 0 AC 1\nR1 in out 1k\nC1 out 0 1u\n.ac dec 10 10 1meg\n.end\n';
const DIVIDER_OP = '* divider\nV1 in 0 5\nR1 in out 1k\nR2 out 0 2k\n.op\n.end\n';

function tmpDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 等事件循环把已 resolve 的 promise 续体跑完（不用任意 sleep）。 */
async function flushEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe('MCP 渐进式发现：暴露面与 catalog', () => {
  it('暴露工具数 ≤5，且 = 4 核心工具 + 1 网关', () => {
    expect(EXPOSED_TOOL_NAMES.length).toBeLessThanOrEqual(5);
    expect(EXPOSED_TOOL_NAMES).toEqual(['sim_run', 'sim_compare', 'sim_sweep', 'inspect', 'spicehappy']);
  });

  it('catalog 覆盖 models / schematic / measure / jobs 的全部动作', () => {
    const names = CATALOG.map((e) => e.name);
    expect(names).toEqual([
      'sim_run',
      'sim_compare',
      'sim_sweep',
      'inspect',
      'netlist_lint',
      'schematic_import',
      'tsc_export',
      'models_inventory',
      'models_decrypt',
      'models_extract',
      'models_find',
      'measure',
      'jobs_run',
      'jobs_status',
      'jobs_wait',
      'jobs_cancel',
      'jobs_list',
    ]);
    for (const entry of CATALOG) {
      expect(entry.name).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(entry.title.length).toBeGreaterThan(0);
      expect(entry.description.length).toBeGreaterThan(20);
      expect(Object.keys(entry.inputShape).length).toBeGreaterThan(0);
    }
  });

  it('search 只返回名字+短描述（不塞 schema）', () => {
    const all = searchCatalog();
    expect(all.total).toBe(CATALOG.length);
    for (const entry of all.entries) {
      expect(Object.keys(entry).sort()).toEqual(['category', 'description', 'name', 'title']);
    }
    expect(JSON.stringify(all)).not.toContain('inputSchema');
    expect(searchCatalog('decrypt').entries.map((e) => e.name)).toContain('models_decrypt');
    expect(searchCatalog('job').entries.map((e) => e.name)).toEqual(
      expect.arrayContaining(['jobs_run', 'jobs_status', 'jobs_wait', 'jobs_cancel', 'jobs_list']),
    );
    expect(searchCatalog('no-such-capability').total).toBe(0);
  });

  it('describe 返回完整 JSON Schema（含 required/description）与示例', async () => {
    const d = describeCatalog('models_decrypt');
    const schema = d.inputSchema as { type?: string; properties?: Record<string, unknown>; required?: string[] };
    expect(schema.type).toBe('object');
    expect(schema.properties?.['file']).toBeDefined();
    expect(schema.required).toContain('file');
    expect(d.examples?.length).toBeGreaterThan(0);

    const viaGateway = (await runGateway({ action: 'describe', name: 'measure' })) as {
      inputSchema: { properties?: Record<string, unknown> };
    };
    expect(Object.keys(viaGateway.inputSchema.properties ?? {}).sort()).toEqual(['dialect', 'raw', 'variables']);
  });

  it('describe 未知条目给出可纠正错误', () => {
    expect(() => describeCatalog('no_such_entry')).toThrow(/unknown catalog entry.*search/i);
  });

  it('call 用 zod 校验：缺参数 → CatalogCallError + issues；未知条目 → 明确错误', async () => {
    const err = await callCatalog('models_decrypt', {}).then(
      () => null,
      (e: CatalogCallError) => e,
    );
    expect(err).toBeInstanceOf(CatalogCallError);
    expect(err!.issues.map((i) => i.path)).toContain('file');
    await expect(callCatalog('no_such_entry', {})).rejects.toThrow(/unknown catalog entry/i);
  });

  it('网关 search → describe → call 贯通（measure 真实 raw）', async () => {
    const search = (await runGateway({ action: 'search', query: 'measure' })) as {
      entries: Array<{ name: string }>;
      hint: string;
    };
    expect(search.entries.map((e) => e.name)).toContain('measure');
    expect(search.hint).toContain('describe');

    const call = (await runGateway({
      action: 'call',
      name: 'measure',
      arguments: { raw: path.join(ROOT, 'examples', 'smoke', 'ngspice', 'rc_ac.raw'), variables: ['v(out)'] },
    })) as { name: string; result: MeasureResult };
    expect(call.name).toBe('measure');
    const vout = call.result.metrics.plots[0]!.variables['v(out)'];
    expect(vout?.kind).toBe('ac');
    if (vout?.kind === 'ac') expect(vout.bw3dB).toBeCloseTo(158.75, 0);
  });
});

describe('MCP catalog：models_*', () => {
  it('models_extract 提取 .TSC 内嵌 VCVS 子电路', async () => {
    const r = (await callCatalog('models_extract', {
      file: path.join(ROOT, 'tests', 'fixtures', 'drv632.tsc'),
      limit: 100,
    })) as ModelsExtractResult;
    expect(r.kind).toBe('tsc');
    expect(r.lineCount).toBeGreaterThan(0);
    expect(r.lines.join('\n')).toContain('.SUBCKT VCVS');
  });

  const TSM = tinaPath('MACROLIB', 'UA741.TSM');
  it.skipIf(!TSM)('models_extract 提取真实 .TSM 宏容器网表', async () => {
    const r = (await callCatalog('models_extract', { file: TSM!, kind: 'tsm' })) as ModelsExtractResult;
    expect(r.kind).toBe('tsm');
    expect(r.lines.some((l) => /\.?subckt\s+UA741/i.test(l))).toBe(true);
  });

  it('models_inventory 扫描目录：按格式统计 + 条目清单', async () => {
    const dir = tmpDir('sh-mcp-inv-');
    writeFileSync(path.join(dir, 'plain.lib'), '.SUBCKT OPAMP a b\n.ENDS\n');
    writeFileSync(path.join(dir, 'pspice.lib'), '**$ENCRYPTED_LIB\n**$INTERFACE\n');
    writeFileSync(path.join(dir, 'notes.txt'), 'not a model');
    const r = (await callCatalog('models_inventory', { dir, limit: 10 })) as ModelsInventoryResult;
    expect(r.dir).toBe(dir);
    expect(r.totals.files).toBe(2); // .txt 不算模型文件
    expect(r.totals.byFormat['plain']).toBe(1);
    expect(r.totals.byFormat['pspice']).toBe(1);
    expect(r.entries.map((e) => path.basename(e.file))).toEqual(
      expect.arrayContaining(['plain.lib', 'pspice.lib']),
    );
  });

  it('models_find：明文库命中 .SUBCKT，找不到时返回空列表', async () => {
    const dir = tmpDir('sh-mcp-find-');
    writeFileSync(
      path.join(dir, 'mylib.lib'),
      '* my models\n.SUBCKT MY_OPAMP INP INN OUT\nR1 INP OUT 1k\n.ENDS\n',
    );
    const hit = (await callCatalog('models_find', { name: 'my_opamp', dirs: [dir] })) as ModelsFindResult;
    expect(hit.matches).toHaveLength(1);
    expect(hit.matches[0]!.kind).toBe('subckt');
    expect(hit.matches[0]!.file).toBe(path.join(dir, 'mylib.lib'));

    const miss = (await callCatalog('models_find', { name: 'NOT_THERE', dirs: [dir] })) as ModelsFindResult;
    expect(miss.matches).toEqual([]);
    expect(miss.scanned).toBe(1);
  });

  const DAC882X = tinaPath('SPICELIB', 'DAC882X.LIB');
  it.skipIf(!DAC882X)('models_decrypt：真实 TINA 加密库 DAC882X + --check', async () => {
    const out = path.join(tmpDir('sh-mcp-dec-'), 'DAC882X.lib');
    const r = (await callCatalog('models_decrypt', { file: DAC882X!, out, check: true })) as DecryptModelResult;
    expect(r.ok).toBe(true);
    expect(r.detected.format).toBe('tina');
    expect(r.routed).toBe('tina');
    expect(r.log).toMatch(/check ok/);
    expect(r.output).toBe(out);
    expect(existsSync(out)).toBe(true);
    expect(readFileSync(out, 'latin1')).toContain('* DAC882X');
  });

  it('models_decrypt：未知格式 ok:false 且不虚构产物路径（与 CLI 一致）', async () => {
    const junk = path.join(tmpDir('sh-mcp-junk-'), 'junk.bin');
    writeFileSync(junk, Buffer.from([0x00, 0x01, 0x02, 0xff]));
    const r = (await callCatalog('models_decrypt', { file: junk })) as DecryptModelResult;
    expect(r.ok).toBe(false);
    expect(r.output).toBeNull();
    expect(r.log).toMatch(/unrecognized format/i);
  });
});

describe('MCP catalog：schematic_import / tsc_export（原理图导入导出）', () => {
  const ASC = path.join(ROOT, 'tests', 'fixtures', 'asc', 'rc_sim.asc');
  const ASC_UNCONNECTED = path.join(ROOT, 'tests', 'fixtures', 'asc', 'unconnected.asc');
  const ASC_UNKNOWN = path.join(ROOT, 'tests', 'fixtures', 'asc', 'unknown_symbol.asc');
  const TSC = path.join(ROOT, 'tests', 'fixtures', 'tps40140.tsc');

  it('catalog 暴露两个 schematic 条目，search 可按关键词发现', () => {
    const schematicEntries = CATALOG.filter((e) => e.category === 'schematic').map((e) => e.name);
    expect(schematicEntries).toEqual(['schematic_import', 'tsc_export']);
    expect(searchCatalog('schematic').entries.map((e) => e.name)).toEqual(
      expect.arrayContaining(['schematic_import', 'tsc_export']),
    );
    expect(searchCatalog('asc import').entries.map((e) => e.name)).toContain('schematic_import');
    expect(searchCatalog('tsc export').entries.map((e) => e.name)).toContain('tsc_export');
  });

  it('describe：schematic_import / tsc_export 的 schema 与必填字段', async () => {
    const imp = describeCatalog('schematic_import').inputSchema as {
      type?: string;
      properties?: Record<string, unknown>;
      required?: string[];
    };
    expect(imp.type).toBe('object');
    expect(Object.keys(imp.properties ?? {}).sort()).toEqual([
      'allowUnconnected',
      'builtinSymbolsOnly',
      'file',
      'ltspiceDir',
      'out',
      'symbolDirs',
    ]);
    expect(imp.required).toContain('file');

    const exp = describeCatalog('tsc_export').inputSchema as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    expect(Object.keys(exp.properties ?? {}).sort()).toEqual([
      'allowMissingModels',
      'analyses',
      'file',
      'measures',
      'out',
    ]);
    expect(exp.required).toEqual(expect.arrayContaining(['file', 'out']));

    // 网关 describe 与直接 describe 同源
    const viaGateway = (await runGateway({ action: 'describe', name: 'tsc_export' })) as {
      inputSchema: { required?: string[] };
      examples?: string[];
    };
    expect(viaGateway.inputSchema.required).toContain('out');
    expect(viaGateway.examples?.length).toBeGreaterThan(0);
  });

  it('schematic_import：真实 .asc → 网表 + ImportReport（并把网表写到 out）', async () => {
    const out = path.join(tmpDir('sh-mcp-asc-'), 'rc_sim.net');
    const r = (await callCatalog('schematic_import', {
      file: ASC,
      builtinSymbolsOnly: true,
      out,
    })) as SchematicImportResult;

    expect(r.source).toBe(ASC);
    expect(r.report.componentCount).toBe(3);
    expect(r.report.netCount).toBe(3);
    expect(r.report.deviceCounts).toEqual({ V: 1, R: 1, C: 1 });
    expect(r.report.directives).toEqual(['.tran 10u 10m']);
    expect(r.report.netlistSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.report.warnings).toEqual([]);
    expect(r.netlist).toContain('R1 IN OUT 1k');
    expect(r.netlist).toContain('.tran 10u 10m');

    expect(r.netlistPath).toBe(out);
    expect(existsSync(out)).toBe(true);
    expect(readFileSync(out, 'utf8')).toBe(r.netlist);
  });

  it('schematic_import fail-closed：未知符号 / 未连接引脚 → 明确错误码', async () => {
    await expect(
      callCatalog('schematic_import', { file: ASC_UNKNOWN, builtinSymbolsOnly: true }),
    ).rejects.toMatchObject({ code: 'UNKNOWN_SYMBOL' });
    await expect(
      callCatalog('schematic_import', { file: ASC_UNCONNECTED, builtinSymbolsOnly: true }),
    ).rejects.toMatchObject({ code: 'UNCONNECTED_PIN' });
    // 显式 allowUnconnected 才降级为 warning（与 CLI --allow-unconnected 一致）
    const relaxed = (await callCatalog('schematic_import', {
      file: ASC_UNCONNECTED,
      builtinSymbolsOnly: true,
      allowUnconnected: true,
    })) as SchematicImportResult;
    expect(relaxed.report.unconnectedPins.length).toBeGreaterThan(0);
  });

  it('tsc_export：真实 .tsc → 网表 + manifest（静态，无 TINA）', async () => {
    const outDir = tmpDir('sh-mcp-tsc-');
    const r = (await callCatalog('tsc_export', { file: TSC, out: outDir })) as TscExportResult;

    expect(r.manifest.static).toBe(true);
    expect(r.manifest.tsc).toBe(TSC);
    expect(r.manifest.components).toBeGreaterThan(50);
    expect(r.manifest.analyses.length).toBeGreaterThan(0);
    expect(r.manifest.warnings.join('\n')).toMatch(/DC 扫描参数已从 TSC 解码|no analysis directive/i);
    expect(r.netlistFiles).toEqual(r.manifest.analyses.map((a) => a.file));
    for (const file of r.netlistFiles) expect(existsSync(file)).toBe(true);
    expect(r.manifestPath).toBe(path.join(path.resolve(outDir), 'tps40140.manifest.json'));
    expect(existsSync(r.manifestPath)).toBe(true);
    expect((JSON.parse(readFileSync(r.manifestPath, 'utf8')) as { components: number }).components).toBe(
      r.manifest.components,
    );
  });

  it('tsc_export fail-closed：非 TSC 文件 / 缺 out → 明确错误', async () => {
    const junk = path.join(tmpDir('sh-mcp-tsc-junk-'), 'junk.tsc');
    writeFileSync(junk, Buffer.from('not a tina design'));
    await expect(
      callCatalog('tsc_export', { file: junk, out: tmpDir('sh-mcp-tsc-out-') }),
    ).rejects.toThrow(/no components decoded|no TINA version header/i);
    await expect(callCatalog('tsc_export', { file: TSC })).rejects.toMatchObject({
      name: 'CatalogCallError',
    });
  });

  it('推荐工作流：先 schematic_import 检查，再 sim_run 同一 .asc（native 实跑）', async () => {
    const imported = (await callCatalog('schematic_import', {
      file: ASC,
      builtinSymbolsOnly: true,
    })) as SchematicImportResult;
    expect(imported.report.componentCount).toBe(3);

    const sim = (await callCatalog('sim_run', {
      circuit: { path: ASC },
      solvers: ['native'],
    })) as SimResult;
    expect(sim.status).toBe('ok');
    expect(sim.circuit.importedFrom).toBe('asc');
    expect(sim.circuit.name.endsWith('.asc')).toBe(true);
    expect(sim.runs.length).toBeGreaterThan(0);
    expect(sim.runs.every((r) => r.ok)).toBe(true);
  });

  it('参数错误 → CatalogCallError + issues（网关 call 同路径）', async () => {
    const err = await callCatalog('schematic_import', {}).then(
      () => null,
      (e: CatalogCallError) => e,
    );
    expect(err).toBeInstanceOf(CatalogCallError);
    expect(err!.issues.map((i) => i.path)).toContain('file');

    const gatewayErr = await runGateway({
      action: 'call',
      name: 'tsc_export',
      arguments: { file: TSC },
    }).then(
      () => null,
      (e: CatalogCallError) => e,
    );
    expect(gatewayErr).toBeInstanceOf(CatalogCallError);
    expect(gatewayErr!.issues.map((i) => i.path)).toContain('out');
  });
});

describe('MCP catalog：measure（raw 后处理）', () => {
  it('ngspice rc_ac.raw → v(out) 的 AC 指标，与 sim 结果同源', async () => {
    const r = (await callCatalog('measure', {
      raw: path.join(ROOT, 'examples', 'smoke', 'ngspice', 'rc_ac.raw'),
      variables: ['v(out)'],
    })) as MeasureResult;
    expect(r.dialect).toBe('ngspice');
    expect(r.plots[0]!.kind).toBe('ac');
    const vout = r.metrics.plots[0]!.variables['v(out)'];
    expect(vout?.kind).toBe('ac');
    if (vout?.kind === 'ac') {
      expect(vout.bw3dB).toBeCloseTo(158.75, 0);
      expect(vout.dcGainDb).toBeCloseTo(0, 1);
    }
  });

  it('变量过滤 + 缺失变量显式报告（不静默）', async () => {
    const r = (await callCatalog('measure', {
      raw: path.join(ROOT, 'examples', 'smoke', 'ngspice', 'rc_ac.raw'),
      variables: ['v(out)', 'v(nope)'],
    })) as MeasureResult;
    expect(r.missingVariables).toEqual(['v(nope)']);
    expect(Object.keys(r.metrics.plots[0]!.variables)).toEqual(['v(out)']);
  });

  it('显式 dialect 覆盖 + 不存在的 raw 报错', async () => {
    const r = (await callCatalog('measure', {
      raw: path.join(ROOT, 'examples', 'smoke', 'ltspice', 'rc_ac.raw'),
      dialect: 'ltspice',
    })) as MeasureResult;
    expect(r.dialect).toBe('ltspice');
    await expect(callCatalog('measure', { raw: path.join(ROOT, 'no-such.raw') })).rejects.toThrow(
      /ENOENT|no such file/i,
    );
  });
});

describe('MCP jobs（异步执行控制面）', () => {
  const request: SimRequest = { circuit: { kind: 'netlist-text', text: DIVIDER_OP, name: 'div.cir' }, solvers: ['native'] };

  it('状态机：running → wait 超时 → cancel（注入 runner，不依赖真仿真）', async () => {
    let resolveRun!: (result: SimResult) => void;
    let signal: AbortSignal | undefined;
    const manager = new JobManager(
      (_req, opts) => {
        signal = opts.signal;
        return new Promise<SimResult>((resolve) => {
          resolveRun = resolve;
        });
      },
      10,
    );

    const started = manager.start(request);
    expect(started.state).toBe('running');
    expect(started.request.solvers).toEqual(['native']);

    const waited = await manager.wait(started.jobId, 20);
    expect(waited.timedOut).toBe(true);
    expect(waited.state).toBe('running');

    const cancelled = manager.cancel(started.jobId);
    expect(cancelled.state).toBe('cancelled');
    expect(cancelled.cancelRequested).toBe(true);
    expect(signal?.aborted).toBe(true);

    // 取消后才 resolve 的 runner 不得把状态改回 completed
    resolveRun({ status: 'ok' } as SimResult);
    await flushEventLoop();
    expect(manager.status(started.jobId).state).toBe('cancelled');
    expect(manager.status(started.jobId).result).toBeUndefined();
  });

  it('runner 抛异常 → failed + error；终态 cancel 幂等', async () => {
    const manager = new JobManager(async () => {
      throw new Error('runner boom');
    });
    const started = manager.start(request);
    const waited = await manager.wait(started.jobId, 5_000);
    expect(waited.state).toBe('failed');
    expect(waited.error).toContain('runner boom');
    expect(manager.cancel(started.jobId).state).toBe('failed');
  });

  it('未知/非法 jobId 给出可纠正错误', async () => {
    await expect(callCatalog('jobs_status', { jobId: 'job_ffffffffffff' })).rejects.toThrow(/unknown jobId/i);
    await expect(callCatalog('jobs_status', { jobId: 'abc' })).rejects.toThrow(/invalid jobId/i);
  });

  it('catalog 端到端：jobs_run → jobs_wait → jobs_status/list/cancel', async () => {
    const started = (await callCatalog('jobs_run', {
      circuit: { text: DIVIDER_OP, name: 'div.cir' },
    })) as { jobId: string; state: string };
    expect(started.jobId).toMatch(/^job_[0-9a-f]+$/);

    const waited = (await callCatalog('jobs_wait', { jobId: started.jobId, timeoutMs: 60_000 })) as {
      state: string;
      timedOut: boolean;
      result?: SimResult;
    };
    expect(waited.timedOut).toBe(false);
    expect(waited.state).toBe('completed');
    expect(waited.result?.status).toBe('ok');

    const status = (await callCatalog('jobs_status', { jobId: started.jobId })) as { state: string };
    expect(status.state).toBe('completed');

    const list = (await callCatalog('jobs_list', { limit: 10 })) as {
      jobs: Array<{ jobId: string; result?: unknown }>;
    };
    const listed = list.jobs.find((j) => j.jobId === started.jobId);
    expect(listed).toBeDefined();
    expect(listed!.result).toBeUndefined(); // 列表不塞大结果

    const cancelled = (await callCatalog('jobs_cancel', { jobId: started.jobId })) as { state: string };
    expect(cancelled.state).toBe('completed'); // 终态幂等
  });
});

describe('MCP catalog: netlist_lint & sim_run diag', () => {
  it('gateway search/describe/call 覆盖 netlist_lint 并检出引脚拼写错误', async () => {
    const found = searchCatalog('lint');
    expect(found.entries.map((e) => e.name)).toContain('netlist_lint');

    const desc = describeCatalog('netlist_lint');
    const schema = desc.inputSchema as { properties?: Record<string, unknown> };
    expect(schema.properties?.['text']).toBeDefined();
    expect(schema.properties?.['subckt']).toBeDefined();
    expect(schema.properties?.['pins']).toBeDefined();

    const report = (await callCatalog('netlist_lint', {
      text: '.subckt inamp vip vim vout vcp ven gnd\nR1 vip vout 10k\n.ends\n.end\n',
      subckt: 'inamp',
      pins: ['vip', 'vim', 'vout', 'vcc', 'vee', 'gnd'],
    })) as { ok: boolean; issues: Array<{ code: string }> };
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === 'SUBCKT_PIN_MISMATCH')).toBe(true);
  });

  it('sim_run 支持 diag: true 并返回 native 器件工作区诊断', async () => {
    const result = (await callCatalog('sim_run', {
      circuit: {
        text: [
          '* diag via mcp',
          '.model D1 D(Is=1e-14 N=1)',
          'V1 in 0 5',
          'R1 in out 1k',
          'D1 out 0 D1',
          '.op',
          '.end',
        ].join('\n'),
        name: 'mcp_diag.cir',
      },
      solvers: ['native'],
      diag: true,
    })) as SimResult;
    expect(result.status).toBe('ok');
    const diag = result.runs[0]!.diag;
    expect(diag).toBeDefined();
    expect(diag!.devices?.length).toBe(1);
    expect(diag!.devices![0]!.region).toBe('FORWARD');
  });
});
