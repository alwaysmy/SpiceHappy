/**
 * MCP 启动热路径的 CJS 互操作层（task-35 冷启动优化）。
 *
 * `spicehappy mcp` 是短生命周期进程，冷启动成本 ≈ Node 地板 + 模块装载/编译。
 * `@modelcontextprotocol/sdk` 与 `zod` 都是双构建包（package.json exports 同时提供
 * import/require）：这里用官方 **CJS 构建** 加载二者，收益与代价：
 *   - 少走 ESM 逐模块 resolve/loader/module_job 开销（实测 ~10-20ms，见
 *     `audit/exec/perf-mcp-coldstart.md` 的 CPU profile 与 A/B）；
 *   - zod 只加载一份 CJS 实例：SDK 内部 `require('zod')` 与本文件共用 module cache。
 *     若 SDK 走 CJS 而业务代码走 ESM，会同时装载两份 zod（重复 ~50ms）。
 * 类型仍来自包自带的 `.d.ts`（`typeof import(...)`），运行时行为与 ESM 构建一致；
 * 升级 SDK 时 `npm test` 的 MCP 用例即回归面。
 */

import { createRequire } from 'node:module';

const requireCjs = createRequire(import.meta.url);

let zodNamespace: typeof import('zod')['z'] | undefined;

/** zod 命名空间（与 SDK 的 CJS 构建共用同一个 require 缓存实例）。 */
export function getZod(): typeof import('zod')['z'] {
  zodNamespace ??= (requireCjs('zod') as typeof import('zod')).z;
  return zodNamespace;
}

let sdkMcp: typeof import('@modelcontextprotocol/sdk/server/mcp.js') | undefined;

/** MCP SDK 的 `McpServer` 等（官方 CJS 构建）。 */
export function getSdkMcp(): typeof import('@modelcontextprotocol/sdk/server/mcp.js') {
  sdkMcp ??= requireCjs('@modelcontextprotocol/sdk/server/mcp.js') as typeof import('@modelcontextprotocol/sdk/server/mcp.js');
  return sdkMcp;
}

let sdkStdio: typeof import('@modelcontextprotocol/sdk/server/stdio.js') | undefined;

/** MCP SDK 的 stdio 传输（官方 CJS 构建）。 */
export function getSdkStdio(): typeof import('@modelcontextprotocol/sdk/server/stdio.js') {
  sdkStdio ??= requireCjs('@modelcontextprotocol/sdk/server/stdio.js') as typeof import('@modelcontextprotocol/sdk/server/stdio.js');
  return sdkStdio;
}

let sdkTypes: typeof import('@modelcontextprotocol/sdk/types.js') | undefined;

/** MCP 协议类型/schema（InitializeRequestSchema、CallToolRequestSchema、McpError 等）。 */
export function getSdkTypes(): typeof import('@modelcontextprotocol/sdk/types.js') {
  sdkTypes ??= requireCjs('@modelcontextprotocol/sdk/types.js') as typeof import('@modelcontextprotocol/sdk/types.js');
  return sdkTypes;
}

let sdkProtocol: typeof import('@modelcontextprotocol/sdk/shared/protocol.js') | undefined;

/** SDK 的 `Protocol` 基类（JSON-RPC 请求/通知分发；不含 AJV/Server 高层封装）。 */
export function getSdkProtocol(): typeof import('@modelcontextprotocol/sdk/shared/protocol.js') {
  sdkProtocol ??= requireCjs('@modelcontextprotocol/sdk/shared/protocol.js') as typeof import('@modelcontextprotocol/sdk/shared/protocol.js');
  return sdkProtocol;
}

let sdkZodCompat: typeof import('@modelcontextprotocol/sdk/server/zod-compat.js') | undefined;

/** SDK 内部的 zod 兼容层（v3/v4/v4-mini schema 归一化与校验）。 */
export function getSdkZodCompat(): typeof import('@modelcontextprotocol/sdk/server/zod-compat.js') {
  sdkZodCompat ??= requireCjs('@modelcontextprotocol/sdk/server/zod-compat.js') as typeof import('@modelcontextprotocol/sdk/server/zod-compat.js');
  return sdkZodCompat;
}

let sdkJsonSchemaCompat: typeof import('@modelcontextprotocol/sdk/server/zod-json-schema-compat.js') | undefined;

/** SDK 的 zod → JSON Schema 转换（与 McpServer tools/list 同一实现/口径）。 */
export function getSdkZodJsonSchemaCompat(): typeof import('@modelcontextprotocol/sdk/server/zod-json-schema-compat.js') {
  sdkJsonSchemaCompat ??= requireCjs('@modelcontextprotocol/sdk/server/zod-json-schema-compat.js') as typeof import('@modelcontextprotocol/sdk/server/zod-json-schema-compat.js');
  return sdkJsonSchemaCompat;
}
