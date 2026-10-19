/**
 * SpiceHappy MCP server (stdio).
 *
 * Four tools, all thin wrappers over the same core used by the CLI:
 *   sim_run / sim_compare / sim_sweep / inspect
 *
 * stdout is the JSON-RPC channel — diagnostics go to stderr only.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { inspectTool, simCompareTool, simRunTool, simSweepTool } from './tools.js';

const circuitSchema = z.object({
  path: z.string().optional().describe('Path to a SPICE netlist (.cir/.net/.sp)'),
  text: z.string().optional().describe('Raw netlist text (alternative to path)'),
  name: z.string().optional().describe('Display name when passing text (e.g. rc.cir)'),
});

const solverSchema = z.enum(['ltspice', 'ngspice', 'qspice', 'native']);

function ok(value: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function fail(err: unknown): { isError: true; content: Array<{ type: 'text'; text: string }> } {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: (err as Error).message }) }] };
}

export function buildServer(): McpServer {
  const server = new McpServer({ name: 'spicehappy', version: '0.2.0' });

  server.registerTool(
    'sim_run',
    {
      title: 'Run a SPICE simulation',
      description:
        'Run one circuit on one or more solvers. Analyses are split and run in parallel; measurements are returned inline. ' +
        'Use circuit.path for a netlist file or circuit.text for raw netlist source. Default solver is the bundled native engine.',
      inputSchema: {
        circuit: circuitSchema,
        solvers: z.array(solverSchema).optional().describe('Default: ["native"]'),
        analyses: z.array(z.string()).optional().describe('Raw analysis cards appended to the netlist (e.g. ".ac dec 10 1 1meg")'),
        measures: z.array(z.string()).optional().describe('Raw .meas cards appended and attributed by analysis type'),
        timeoutMs: z.number().int().positive().optional(),
        maxConcurrency: z.number().int().positive().optional(),
        keepArtifacts: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        return ok(await simRunTool(args));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    'sim_compare',
    {
      title: 'Cross-validate solvers',
      description:
        'Run the same circuit on at least two solvers and return per-analysis metric comparisons. ' +
        'Native vs ngspice is a good default; both ship with the toolkit.',
      inputSchema: {
        circuit: circuitSchema,
        solvers: z.array(solverSchema).min(2).describe('At least two solvers, e.g. ["native","ngspice"]'),
        analyses: z.array(z.string()).optional(),
        measures: z.array(z.string()).optional(),
        timeoutMs: z.number().int().positive().optional(),
        maxConcurrency: z.number().int().positive().optional(),
        keepArtifacts: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        return ok(await simCompareTool(args));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    'sim_sweep',
    {
      title: 'Parameter sweep / external Monte Carlo',
      description:
        'Drive an external solver over parameter combinations or Monte Carlo samples. ' +
        'For the native engine, prefer sim_run with --analysis plus the CLI `mc` command.',
      inputSchema: {
        netlist: z.string().describe('Path to the base netlist'),
        solver: z.enum(['ltspice', 'ngspice', 'qspice']).optional().describe('Default: ltspice'),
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
      },
    },
    async (args) => {
      try {
        return ok(await simSweepTool(args));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    'inspect',
    {
      title: 'Inspect solver and metric capabilities',
      description: 'kind=solvers → availability/paths; kind=limits → native device/analysis matrix; kind=metrics → comparable metric keys.',
      inputSchema: {
        kind: z.enum(['solvers', 'limits', 'metrics']),
      },
    },
    async (args) => {
      try {
        return ok(await inspectTool(args));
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
  console.error('[spicehappy] MCP server ready on stdio');
}
