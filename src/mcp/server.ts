/**
 * SpiceHappy MCP server (stdio) —— 渐进式发现版本。
 *
 * tools/list 只暴露 5 个工具（客户端启动时拿到的 context 成本上限）：
 *   sim_run / sim_compare / sim_sweep / inspect + `spicehappy` 网关
 *
 * 其余内部能力（schematic_* / models_* / measure / jobs_*）收在 catalog 里，通过网关
 * action=search/describe/call 按需发现与调用（见 `src/mcp/registry.ts`）。
 *
 * 冷启动：server 层用 `protocol-server.ts` 的轻量实现（官方 Protocol + types + stdio），
 * 跳过 McpServer/Server 的 AJV validator 构造；initialize/tools/list/tools/call 语义不变。
 *
 * stdout 是 JSON-RPC 通道——诊断只写 stderr。
 */

import { packageVersion } from '../version.js';
import { getSdkStdio } from './interop.js';
import { createMcpServer, type McpServerLike } from './protocol-server.js';

/** 唯一版本来源：package.json（v0.3.0 起 MCP 表面为渐进式发现）。 */
export const MCP_SERVER_VERSION = packageVersion();

/** 构建 MCP server（未连接 transport；测试/嵌入可复用）。 */
export function buildServer(): McpServerLike {
  return createMcpServer({ name: 'spicehappy', version: MCP_SERVER_VERSION });
}

/** stdio 入口：构建 server + 连接 stdio 传输。 */
export async function serveMcp(): Promise<void> {
  const server = buildServer();
  const { StdioServerTransport } = getSdkStdio();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `[spicehappy] MCP server ready on stdio (${MCP_SERVER_VERSION}; 5 exposed tools, progressive discovery)`,
  );
}
