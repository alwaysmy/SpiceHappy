/**
 * 测试用 MCP stdio 客户端：真起 `spicehappy mcp` 子进程，走 JSON-RPC 2.0。
 *
 * 用途：验证 tools/list 暴露面（≤5）与网关 e2e（search/describe/call），
 * 而不是只测内部函数。进程按 PID 精确管理：close() 先关 stdin，等退出，超时才 kill。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class McpStdioClient {
  private buffer = '';
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private closed = false;

  private constructor(
    private readonly child: ChildProcess,
    readonly stderr: () => string,
  ) {
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => this.onData(chunk));
    child.once('exit', (code) => {
      this.closed = true;
      for (const [, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`mcp server exited (code=${code})`));
      }
      this.pending.clear();
    });
  }

  static async start(repoRoot: string): Promise<McpStdioClient> {
    const cli = path.join(repoRoot, 'src', 'cli', 'index.ts');
    const child = spawn(process.execPath, ['--import', 'tsx', cli, 'mcp'], {
      cwd: repoRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    let stderrText = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrText += chunk;
    });
    const client = new McpStdioClient(child, () => stderrText);
    await client.request(
      'initialize',
      {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'spicehappy-vitest', version: '0.0.0' },
      },
      30_000,
    );
    client.notify('notifications/initialized', {});
    return client;
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let message: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        continue; // 非 JSON-RPC 行（诊断）忽略
      }
      if (typeof message.id !== 'number') continue;
      const pending = this.pending.get(message.id);
      if (!pending) continue;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message ?? 'JSON-RPC error'));
      else pending.resolve(message.result);
    }
  }

  private write(payload: unknown): void {
    if (!this.child.stdin || this.child.stdin.destroyed) throw new Error('mcp server stdin is closed');
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: '2.0', method, params });
  }

  request(method: string, params: unknown, timeoutMs = 60_000): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('mcp server is closed'));
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  /** tools/call 的便捷封装：返回解析后的 JSON 内容。 */
  async callTool(name: string, args: unknown): Promise<{ isError: boolean; json: unknown }> {
    const result = (await this.request('tools/call', { name, arguments: args })) as {
      isError?: boolean;
      content?: Array<{ type: string; text: string }>;
    };
    const text = result.content?.[0]?.text ?? '';
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { isError: result.isError === true, json };
  }

  async listTools(): Promise<Array<{ name: string; description?: string; inputSchema?: unknown }>> {
    const result = (await this.request('tools/list', {})) as {
      tools?: Array<{ name: string; description?: string; inputSchema?: unknown }>;
    };
    return result.tools ?? [];
  }

  /** 先关 stdin（MCP server 会正常退出），超时才 kill；不按进程名批量杀。 */
  async close(): Promise<void> {
    if (this.child.exitCode !== null || this.closed) return;
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      this.child.once('exit', done);
      try {
        this.child.stdin?.end();
      } catch {
        done();
        return;
      }
      const timer = setTimeout(() => {
        this.child.kill('SIGKILL');
        done();
      }, 5_000);
    });
  }
}
