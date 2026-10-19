/**
 * SpiceHappy MCP server (stdio) —— 渐进式发现版本。
 *
 * tools/list 只暴露 5 个工具（客户端启动时拿到的 context 成本上限）：
 *   sim_run / sim_compare / sim_sweep / inspect + `spicehappy` 网关
 *
 * 其余内部能力（schematic_* / models_* / measure / jobs_*）收在 catalog 里，通过网关
 * action=search/describe/call 按需发现与调用（见 `src/mcp/registry.ts`）。
 *
 * stdout 是 JSON-RPC 通道——诊断只写 stderr。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { packageVersion } from '../version.js';
import {
  CORE_TOOL_NAMES,
  GATEWAY_TOOL_DESCRIPTION,
  GATEWAY_TOOL_NAME,
  callCatalog,
  gatewayInputShape,
  getCatalogEntry,
  runGateway,
  type GatewayArgs,
} from './registry.js';

/** 唯一版本来源：package.json（v0.3.0 起 MCP 表面为渐进式发现）。 */
export const MCP_SERVER_VERSION = packageVersion();

function ok(value: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function fail(err: unknown): { isError: true; content: Array<{ type: 'text'; text: string }> } {
  const e = err as { message?: string; name?: string; issues?: unknown; code?: unknown };
  const body: Record<string, unknown> = { error: e?.message ?? String(err) };
  if (e?.name && e.name !== 'Error') body['errorType'] = e.name;
  // Preserve machine-readable codes (e.g. AscImportError.code = UNKNOWN_SYMBOL,
  // or Node fs ENOENT) so agents can branch without parsing the message.
  if (typeof e?.code === 'string') body['code'] = e.code;
  if (e?.issues !== undefined) body['issues'] = e.issues;
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(body) }] };
}

export function buildServer(): McpServer {
  const server = new McpServer({ name: 'spicehappy', version: MCP_SERVER_VERSION });

  // 4 个核心入口：schema 直接来自 catalog（单一权威，不在 server 里重复声明）
  for (const name of CORE_TOOL_NAMES) {
    const entry = getCatalogEntry(name);
    if (!entry) throw new Error(`catalog entry missing for exposed tool '${name}'`);
    server.registerTool(
      name,
      {
        title: entry.title,
        description: entry.description,
        inputSchema: entry.inputShape,
      },
      async (args) => {
        try {
          return ok(await callCatalog(name, args));
        } catch (err) {
          return fail(err);
        }
      },
    );
  }

  // 网关：search → describe → call 的唯一入口
  server.registerTool(
    GATEWAY_TOOL_NAME,
    {
      title: 'SpiceHappy capability gateway',
      description: GATEWAY_TOOL_DESCRIPTION,
      inputSchema: gatewayInputShape,
    },
    async (args) => {
      try {
        return ok(await runGateway(args as unknown as GatewayArgs));
      } catch (err) {
        return fail(err);
      }
    },
  );

  return server;
}

export async function serveMcp(): Promise<void> {
  const server = buildServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[spicehappy] MCP server ready on stdio (${MCP_SERVER_VERSION}; 5 exposed tools, progressive discovery)`);
}
