import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { simulate } from '../src/core/sim/execute.js';
import { AscImportError } from '../src/core/import/ltspice-asc.js';
import { startServer } from '../src/server/server.js';
import { simCommand } from '../src/cli/sim.js';
import { SOLVERS } from '../src/solvers/registry.js';

const ngspiceAvailable = (await SOLVERS.ngspice.detect({})).available;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, 'fixtures', 'asc');

describe('unified sim contract accepts LTspice .asc schematics', () => {
  it('imports .asc before running (native) and marks importedFrom=asc', async () => {
    const result = await simulate({
      circuit: { kind: 'netlist-path', path: path.join(FIXTURES, 'rc_sim.asc') },
      solvers: ['native'],
    });
    expect(result.status).toBe('ok');
    expect(result.circuit.importedFrom).toBe('asc');
    expect(result.circuit.name.endsWith('.asc')).toBe(true);
    expect(result.runs.length).toBeGreaterThan(0);
    expect(result.runs.every((r) => r.ok)).toBe(true);
  });

  it('fails closed on an unknown schematic symbol instead of emitting a partial netlist', async () => {
    await expect(
      simulate({
        circuit: { kind: 'netlist-path', path: path.join(FIXTURES, 'unknown_symbol.asc') },
        solvers: ['native'],
      }),
    ).rejects.toBeInstanceOf(AscImportError);
  });

  it('HTTP POST /sim accepts a .asc path (agent-facing path)', async () => {
    const server = await startServer({ port: '0' });
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/sim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          circuit: { kind: 'netlist-path', path: path.join(FIXTURES, 'rc_sim.asc') },
          solvers: ['native'],
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { status: string; circuit: { importedFrom?: string } };
      expect(body.status).toBe('ok');
      expect(body.circuit.importedFrom).toBe('asc');
    } finally {
      await server.close();
    }
  });

  it.skipIf(!ngspiceAvailable)('imports a Prefix X subcircuit .asc (ngspice) and carries .include deps', async () => {
    const result = await simulate({
      circuit: { kind: 'netlist-path', path: path.join(FIXTURES, 'x_subckt.asc') },
      solvers: ['ngspice'],
    });
    expect(result.status).toBe('ok');
    expect(result.circuit.importedFrom).toBe('asc');
    expect(result.runs.length).toBeGreaterThan(0);
    expect(result.runs.every((r) => r.ok)).toBe(true);
  }, 60_000);

  it.skipIf(!ngspiceAvailable)('imports a hierarchical .asc (ngspice) as self-contained .subckt blocks', async () => {
    const result = await simulate({
      circuit: { kind: 'netlist-path', path: path.join(FIXTURES, 'hier_divider', 'top.asc') },
      solvers: ['ngspice'],
    });
    expect(result.status).toBe('ok');
    expect(result.circuit.importedFrom).toBe('asc');
    expect(result.runs.every((run) => run.ok)).toBe(true);
  }, 60_000);
  it('CLI sim keeps the .asc import metadata (regression: verifier v0.6.0 c)', async () => {
    const result = await simCommand(path.join(FIXTURES, 'rc_sim.asc'), { solver: 'native', json: true });
    expect(result.status).toBe('ok');
    expect(result.circuit.importedFrom).toBe('asc');
    expect(result.circuit.name.endsWith('.asc')).toBe(true);
  });
});
