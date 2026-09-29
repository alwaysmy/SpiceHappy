import http from 'node:http';
import { isSolverEnabled, loadConfig } from '../config.js';
import { crossValidateByRun, compareRawPaths, runOne } from '../core/validate/run-compare.js';
import type { Tolerances } from '../core/validate/compare.js';
import { detectAll } from '../solvers/registry.js';
import { SOLVER_IDS, type SolverId } from '../solvers/types.js';

/**
 * SpiceHappy HTTP API —— CLI 与未来 MCP 的公共传输层。
 * 零依赖（node:http），JSON 进出，默认只绑 127.0.0.1。
 *
 * 端点：
 *   GET  /health           求解器可用性
 *   POST /run              跑网表（单/多求解器）并返回测量摘要
 *   POST /compare          跑网表 + 交叉验证
 *   POST /compare-raw      离线比对已有 raw 文件
 */

const MAX_BODY = 1 << 20; // 1 MB

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > MAX_BODY) throw new Error('request body too large');
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null) throw new Error('body must be a JSON object');
  return parsed as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, code: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

function asSolverList(value: unknown): SolverId[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error('solvers must be an array of solver ids');
  const out: SolverId[] = [];
  for (const v of value) {
    const s = String(v).toLowerCase();
    if (!(SOLVER_IDS as readonly string[]).includes(s)) throw new Error(`unknown solver '${s}'`);
    out.push(s as SolverId);
  }
  return out;
}

export interface ServerOptions {
  port: string;
  host?: string;
  config?: string;
}

export async function serveCommand(opts: ServerOptions): Promise<void> {
  const host = opts.host ?? '127.0.0.1';
  const port = Number(opts.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`invalid port: ${opts.port}`);

  const server = http.createServer(async (req, res) => {
    const url = req.url ?? '/';
    try {
      if (req.method === 'GET' && url === '/health') {
        const config = await loadConfig(opts.config);
        const detected = await detectAll(config);
        const solvers = [...detected.values()].map((s) => ({
          id: s.id,
          available: s.available && isSolverEnabled(s.id, config),
          version: s.version,
          exePath: s.exePath,
        }));
        sendJson(res, 200, { ok: true, service: 'spicehappy', solvers });
        return;
      }

      if (req.method === 'POST' && url === '/compare') {
        const body = await readJsonBody(req);
        const netlist = String(body['netlist'] ?? '');
        if (!netlist) throw new Error('netlist (path) is required');
        const config = await loadConfig(opts.config);
        const solversRaw = asSolverList(body['solvers']) ?? SOLVER_IDS.filter((id) => isSolverEnabled(id, config));
        const solvers = solversRaw.filter((id) => isSolverEnabled(id, config));
        if (solvers.length < 2) throw new Error('need at least 2 enabled solvers');
        const report = await crossValidateByRun(netlist, solvers, config, {
          ...(typeof body['reference'] === 'string' ? { reference: body['reference'] as SolverId } : {}),
          ...(typeof body['tolerances'] === 'object' && body['tolerances'] !== null ? { tolerances: body['tolerances'] as Partial<Tolerances> } : {}),
          ...(typeof body['timeoutMs'] === 'number' ? { timeoutMs: body['timeoutMs'] } : {}),
        });
        sendJson(res, 200, report);
        return;
      }

      if (req.method === 'POST' && url === '/compare-raw') {
        const body = await readJsonBody(req);
        const files = body['files'];
        if (!Array.isArray(files) || files.length < 2) throw new Error('files must be an array of {solver, path} (>=2)');
        const entries = files.map((f) => {
          const rec = f as Record<string, unknown>;
          const solver = String(rec['solver'] ?? '').toLowerCase();
          const path = String(rec['path'] ?? '');
          if (!(SOLVER_IDS as readonly string[]).includes(solver)) throw new Error(`unknown solver '${solver}'`);
          if (!path) throw new Error('each entry needs a path');
          return { solver: solver as SolverId, path };
        });
        const report = await compareRawPaths(entries, {
          ...(typeof body['reference'] === 'string' ? { reference: body['reference'] as SolverId } : {}),
          ...(typeof body['tolerances'] === 'object' && body['tolerances'] !== null ? { tolerances: body['tolerances'] as Partial<Tolerances> } : {}),
        });
        sendJson(res, 200, report);
        return;
      }

      if (req.method === 'POST' && url === '/run') {
        const body = await readJsonBody(req);
        const netlist = String(body['netlist'] ?? '');
        if (!netlist) throw new Error('netlist (path) is required');
        const config = await loadConfig(opts.config);
        const requested = asSolverList(body['solvers']) ?? [SOLVER_IDS.find((id) => isSolverEnabled(id, config)) ?? 'ltspice'];
        const runner = await import('../core/validate/run-compare.js');
        const results = [];
        for (const id of requested) {
          const r = await runner.runOne(netlist, id, config, {
            ...(typeof body['timeoutMs'] === 'number' ? { timeoutMs: body['timeoutMs'] } : {}),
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
        return;
      }

      if (req.method === 'GET' && url === '/') {
        sendJson(res, 200, {
          service: 'spicehappy',
          endpoints: {
            'GET /health': 'solver availability',
            'POST /run': '{ netlist, solvers?, timeoutMs? }',
            'POST /compare': '{ netlist, solvers?, reference?, tolerances?, timeoutMs? }',
            'POST /compare-raw': '{ files: [{solver, path}], reference?, tolerances? }',
          },
        });
        return;
      }

      sendJson(res, 404, { error: `no route for ${req.method} ${url}` });
    } catch (err) {
      sendJson(res, 400, { error: (err as Error).message });
    }
  });

  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  console.log(`spicehappy API listening on http://${host}:${port}`);
  console.log('  GET  /health      POST /run      POST /compare      POST /compare-raw');
  // keep process alive until Ctrl+C
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      console.log('\nshutting down…');
      server.close(() => resolve());
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
}
