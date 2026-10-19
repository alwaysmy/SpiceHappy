/**
 * MCP stdio JSON-RPC e2e：真起 `spicehappy mcp` 子进程。
 *
 * 验收点：
 *  - tools/list 暴露面 ≤5（4 核心 + 网关）
 *  - 渐进式发现：search 只给名字/短描述；describe 才返回完整 schema；call 执行
 *  - 错误走 isError + 结构化信息（未知条目/缺参数）
 *  - 核心工具 sim_run 仍可直接调用
 */
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { McpStdioClient } from './support/mcp-stdio.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const TEST_TIMEOUT = 120_000;

describe('MCP stdio e2e：渐进式发现', () => {
  let client: McpStdioClient;

  beforeAll(async () => {
    client = await McpStdioClient.start(ROOT);
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await client?.close();
  });

  it('tools/list 只暴露 5 个工具：4 核心 + 网关', async () => {
    const tools = await client.listTools();
    expect(tools).toHaveLength(5);
    expect(tools.map((t) => t.name)).toEqual(['sim_run', 'sim_compare', 'sim_sweep', 'inspect', 'spicehappy']);

    // 网关自身的 schema 很小：action/query/name/arguments 四个字段
    const gateway = tools.find((t) => t.name === 'spicehappy')!;
    const properties = (gateway.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
    expect(Object.keys(properties).sort()).toEqual(['action', 'arguments', 'name', 'query']);
    expect((gateway.description ?? '')).toContain('search');
  }, TEST_TIMEOUT);

  it('search 返回短描述（无 schema）；describe 才返回完整参数 schema', async () => {
    const search = await client.callTool('spicehappy', { action: 'search', query: 'model' });
    expect(search.isError).toBe(false);
    const entries = (search.json as { entries: Array<Record<string, unknown>> }).entries;
    expect(entries.map((e) => e.name)).toEqual(
      expect.arrayContaining(['models_inventory', 'models_decrypt', 'models_extract', 'models_find']),
    );
    for (const entry of entries) expect(entry['inputSchema']).toBeUndefined();
    expect(JSON.stringify(search.json)).not.toContain('properties');

    const describe = await client.callTool('spicehappy', { action: 'describe', name: 'models_decrypt' });
    expect(describe.isError).toBe(false);
    const description = describe.json as {
      inputSchema: { type: string; properties: Record<string, unknown>; required?: string[] };
      examples?: string[];
    };
    expect(description.inputSchema.type).toBe('object');
    expect(description.inputSchema.properties['file']).toBeDefined();
    expect(description.inputSchema.required).toContain('file');
    expect(description.examples?.length).toBeGreaterThan(0);
  }, TEST_TIMEOUT);

  it('call 执行 catalog 能力（measure 真实 raw）', async () => {
    const result = await client.callTool('spicehappy', {
      action: 'call',
      name: 'measure',
      arguments: {
        raw: path.join(ROOT, 'examples', 'smoke', 'ngspice', 'rc_ac.raw'),
        variables: ['v(out)'],
      },
    });
    expect(result.isError).toBe(false);
    const payload = result.json as {
      name: string;
      result: { metrics: { plots: Array<{ variables: Record<string, { kind: string; bw3dB?: number }> }> } };
    };
    expect(payload.name).toBe('measure');
    const vout = payload.result.metrics.plots[0]!.variables['v(out)'];
    expect(vout?.kind).toBe('ac');
    if (vout?.kind === 'ac') expect(vout.bw3dB).toBeCloseTo(158.75, 0);
  }, TEST_TIMEOUT);

  it('未知条目 / 非法参数 → isError + 可纠正信息（不崩）', async () => {
    const unknown = await client.callTool('spicehappy', {
      action: 'call',
      name: 'no_such_capability',
      arguments: {},
    });
    expect(unknown.isError).toBe(true);
    expect(JSON.stringify(unknown.json)).toMatch(/unknown catalog entry/i);

    const invalid = await client.callTool('spicehappy', {
      action: 'call',
      name: 'models_decrypt',
      arguments: {},
    });
    expect(invalid.isError).toBe(true);
    expect(JSON.stringify(invalid.json)).toContain('file');

    // 新增 catalog 条目同样走 zod 校验：缺 file → isError + issues（机读、可自我纠正）
    const invalidSchematic = await client.callTool('spicehappy', {
      action: 'call',
      name: 'schematic_import',
      arguments: {},
    });
    expect(invalidSchematic.isError).toBe(true);
    const body = invalidSchematic.json as { error?: string; issues?: Array<{ path: string }> };
    expect(body.error).toMatch(/invalid arguments/i);
    expect(body.issues?.map((i) => i.path)).toContain('file');

    // 失败 payload 透传机器可读 code（如 AscImportError.code），Agent 可据此分支
    const badSchematic = await client.callTool('spicehappy', {
      action: 'call',
      name: 'schematic_import',
      arguments: {
        file: path.join(ROOT, 'tests', 'fixtures', 'asc', 'unknown_symbol.asc'),
        builtinSymbolsOnly: true,
      },
    });
    expect(badSchematic.isError).toBe(true);
    expect((badSchematic.json as { code?: string }).code).toBe('UNKNOWN_SYMBOL');
  }, TEST_TIMEOUT);

  it('schematic_import（catalog call）：真实 .asc → 网表 + ImportReport', async () => {
    const result = await client.callTool('spicehappy', {
      action: 'call',
      name: 'schematic_import',
      arguments: {
        file: path.join(ROOT, 'tests', 'fixtures', 'asc', 'rc_sim.asc'),
        builtinSymbolsOnly: true,
      },
    });
    expect(result.isError).toBe(false);
    const payload = result.json as {
      name: string;
      result: {
        netlist: string;
        netlistPath: string | null;
        report: { componentCount: number; netCount: number; netlistSha256: string };
      };
    };
    expect(payload.name).toBe('schematic_import');
    expect(payload.result.netlistPath).toBeNull();
    expect(payload.result.report.componentCount).toBe(3);
    expect(payload.result.report.netCount).toBe(3);
    expect(payload.result.report.netlistSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(payload.result.netlist).toContain('R1 IN OUT 1k');
  }, TEST_TIMEOUT);

  it('核心工具 sim_run 仍可直接调用（不经过网关）', async () => {
    const result = await client.callTool('sim_run', {
      circuit: { text: 'V1 in 0 5\nR1 in out 1k\nR2 out 0 2k\n.op\n.end\n', name: 'div.cir' },
    });
    expect(result.isError).toBe(false);
    const sim = result.json as { status: string; runs: Array<{ solver: string }> };
    expect(sim.status).toBe('ok');
    expect(sim.runs[0]!.solver).toBe('native');
  }, TEST_TIMEOUT);
});
