/**
 * 轻量 MCP server（task-35 冷启动优化）。
 *
 * 直接用官方 SDK 的 `Protocol` 基类 + `types` 协议 schema + `stdio` 传输，跳过
 * `McpServer`/`Server` 高层封装：后者构造时会 eager 创建 AJV JSON-Schema validator
 * （`ajv` + `ajv-formats` 静态 import + 实例化，实测占 MCP 冷启动约 45-55 ms），
 * 而本项目的工具输入校验与 JSON Schema 生成已由 catalog（zod）与 SDK 自带的
 * `toJsonSchemaCompat` 完成，用不到 AJV。
 *
 * 行为对齐（与 `McpServer` 路径逐项核对，见 `tests/mcp-stdio.test.ts` e2e）：
 *   - initialize：协议版本协商（命中 SUPPORTED_PROTOCOL_VERSIONS 则回声，否则
 *     LATEST；capabilities.tools.listChanged=true；serverInfo=spicehappy@version）；
 *   - notifications/initialized：记录握手完成（无副作用）；
 *   - tools/list：5 个暴露工具，inputSchema 用 SDK 同一 `toJsonSchemaCompat`
 *     （strictUnions=true、pipeStrategy='input'）生成，首次 list 时构造并缓存；
 *   - tools/call：参数先按工具 zod schema 校验（错误文案与 McpServer 一致：
 *     `Input validation error: Invalid arguments for tool <name>: ...`），未知工具
 *     返回 `Tool <name> not found` 的 isError 结果；业务错误保持原有 JSON 错误体；
 *   - ping：Protocol 基类内置自动回复；未注册 method 走基类 MethodNotFound。
 */

import type {
  CallToolRequest,
  CallToolResult,
  InitializeRequest,
  InitializeResult,
  ListToolsRequest,
  ListToolsResult,
  ServerNotification,
  ServerRequest,
  ServerResult,
} from '@modelcontextprotocol/sdk/types.js';
import type { Protocol as ProtocolBase, ProtocolOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  getSdkProtocol,
  getSdkTypes,
  getSdkZodCompat,
  getSdkZodJsonSchemaCompat,
} from './interop.js';
import {
  CORE_TOOL_NAMES,
  GATEWAY_TOOL_DESCRIPTION,
  GATEWAY_TOOL_NAME,
  callCatalog,
  getCatalogEntry,
  getGatewayInputShape,
  runGateway,
  type GatewayArgs,
} from './registry.js';

type ProtocolInstance = ProtocolBase<ServerRequest, ServerNotification, ServerResult>;

/** tools/list 返回的工具定义（字段与 McpServer 注册路径一致）。 */
type ToolInputSchema = ListToolsResult['tools'][number]['inputSchema'];
type ToolExecution = NonNullable<ListToolsResult['tools'][number]['execution']>;

interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: ToolInputSchema;
  execution: ToolExecution;
}

/** McpServer.registerTool 的默认 taskSupport（非 task 工具）。 */
const TOOL_EXECUTION: ToolExecution = { taskSupport: 'forbidden' };

/** 与 McpServer 注册 tools 时相同的 capabilities。 */
const SERVER_CAPABILITIES = { tools: { listChanged: true } };

export interface McpServerLike {
  connect(transport: Transport): Promise<void>;
  close(): Promise<void>;
}

interface McpServerOptions {
  name: string;
  version: string;
}

function ok(value: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function fail(err: unknown): { content: Array<{ type: 'text'; text: string }>; isError: true } {
  const e = err as { message?: string; name?: string; issues?: unknown; code?: unknown };
  const body: Record<string, unknown> = { error: e?.message ?? String(err) };
  if (e?.name && e.name !== 'Error') body['errorType'] = e.name;
  if (typeof e?.code === 'string') body['code'] = e.code;
  if (e?.issues !== undefined) body['issues'] = e.issues;
  return { content: [{ type: 'text', text: JSON.stringify(body) }], isError: true };
}

/** 原始文本工具错误（McpServer 对输入校验/未知工具的错误形态：纯文本 isError）。 */
function toolError(err: unknown): { content: Array<{ type: 'text'; text: string }>; isError: true } {
  return { content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true };
}

function zodToInputJsonSchema(shape: unknown): ToolInputSchema {
  const zodCompat = getSdkZodCompat();
  const objectSchema = zodCompat.normalizeObjectSchema(shape as Parameters<typeof zodCompat.normalizeObjectSchema>[0]);
  if (!objectSchema) throw new Error('tool input schema is not an object schema');
  return getSdkZodJsonSchemaCompat().toJsonSchemaCompat(objectSchema, {
    strictUnions: true,
    pipeStrategy: 'input',
  }) as ToolInputSchema;
}

/** 5 个对外工具的 tools/list 定义（首次调用时构造并缓存；JSON Schema 只生成一次）。 */
function buildToolDefinitions(): ToolDefinition[] {
  const definitions: ToolDefinition[] = [];
  for (const name of CORE_TOOL_NAMES) {
    const entry = getCatalogEntry(name);
    if (!entry) throw new Error(`catalog entry missing for exposed tool '${name}'`);
    definitions.push({
      name,
      title: entry.title,
      description: entry.description,
      inputSchema: zodToInputJsonSchema(entry.inputShape),
      execution: TOOL_EXECUTION,
    });
  }
  definitions.push({
    name: GATEWAY_TOOL_NAME,
    title: 'SpiceHappy capability gateway',
    description: GATEWAY_TOOL_DESCRIPTION,
    inputSchema: zodToInputJsonSchema(getGatewayInputShape()),
    execution: TOOL_EXECUTION,
  });
  return definitions;
}

/**
 * 创建与 McpServer 等价的轻量 MCP server。
 * 调用方负责 `connect(StdioServerTransport)`；返回对象与 McpServer 的 connect/close 同形。
 */
export function createMcpServer(options: McpServerOptions): McpServerLike {
  const Types = getSdkTypes();
  const { Protocol } = getSdkProtocol();
  const ProtocolCtor = Protocol as unknown as new (protocolOptions?: ProtocolOptions) => ProtocolInstance;

  // Protocol 的构造函数会立刻注册内置 handler（ping/cancelled/progress），并调用
  // assertRequestHandlerCapability —— 直接用实例无法满足 abstract 方法，因此这里
  // 用一个最小子类补齐能力断言（本 server 不主动发请求，断言保持 no-op）。
  class SpiceHappyProtocol extends ProtocolCtor {
    protected assertCapabilityForMethod(): void {}
    protected assertNotificationCapability(): void {}
    protected assertRequestHandlerCapability(): void {}
    protected assertTaskCapability(): void {}
    protected assertTaskHandlerCapability(): void {}
  }

  const server = new SpiceHappyProtocol();

  let toolDefinitions: ToolDefinition[] | undefined;

  server.setRequestHandler(Types.InitializeRequestSchema, (request: InitializeRequest): InitializeResult => {
    const requestedVersion = request.params.protocolVersion;
    const protocolVersion = (Types.SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
      ? requestedVersion
      : Types.LATEST_PROTOCOL_VERSION;
    return {
      protocolVersion,
      capabilities: SERVER_CAPABILITIES,
      serverInfo: { name: options.name, version: options.version },
    };
  });

  server.setNotificationHandler(Types.InitializedNotificationSchema, () => {
    // 握手完成；当前实现没有需要初始化后启用的能力（与 McpServer 的 oninitialized 等义）。
  });

  server.setRequestHandler(Types.ListToolsRequestSchema, (_request: ListToolsRequest): ListToolsResult => {
    toolDefinitions ??= buildToolDefinitions();
    return { tools: toolDefinitions };
  });

  server.setRequestHandler(Types.CallToolRequestSchema, async (request: CallToolRequest): Promise<CallToolResult> => {
    const { name } = request.params;
    try {
      // 1) 与 McpServer.validateToolInput 相同：先用暴露工具的 zod schema 校验参数
      const shape =
        name === GATEWAY_TOOL_NAME
          ? getGatewayInputShape()
          : getCatalogEntry(name)?.inputShape;
      if (!shape) throw new Error(`Tool ${name} not found`);
      const zodCompat = getSdkZodCompat();
      const objectSchema = zodCompat.normalizeObjectSchema(
        shape as Parameters<typeof zodCompat.normalizeObjectSchema>[0],
      );
      const parsed = await zodCompat.safeParseAsync(
        (objectSchema ?? shape) as Parameters<typeof zodCompat.safeParseAsync>[0],
        request.params.arguments ?? {},
      );
      if (!parsed.success) {
        const error = 'error' in parsed ? parsed.error : 'Unknown error';
        throw new Types.McpError(
          Types.ErrorCode.InvalidParams,
          `Input validation error: Invalid arguments for tool ${name}: ${zodCompat.getParseErrorMessage(error)}`,
        );
      }
      const args = parsed.data as Record<string, unknown>;

      // 2) 业务分发；业务错误保持原有 JSON 错误体（与旧 server.ts 的 fail() 一致）
      try {
        if (name === GATEWAY_TOOL_NAME) return ok(await runGateway(args as unknown as GatewayArgs));
        return ok(await callCatalog(name, args));
      } catch (err) {
        return fail(err);
      }
    } catch (err) {
      return toolError(err);
    }
  });

  return {
    connect: (transport) => server.connect(transport),
    close: () => server.close(),
  };
}
