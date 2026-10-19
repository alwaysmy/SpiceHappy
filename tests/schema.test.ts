import { describe, expect, it, vi } from 'vitest';
import { schemaCommand } from '../src/cli/schema.js';
import { SCHEMA_NAMES, SIM_REQUEST_SCHEMA, SIM_RESULT_SCHEMA } from '../src/core/sim/schema.js';

describe('spicehappy schema (agent-facing contract schemas)', () => {
  it('lists the available schema names when no argument is given', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    schemaCommand(undefined);
    expect(spy.mock.calls[0]?.[0]).toContain('sim-request');
    expect(spy.mock.calls[0]?.[0]).toContain('sim-result');
    spy.mockRestore();
  });

  it('prints a valid JSON schema for sim-request / sim-result', () => {
    for (const [name, schema] of [
      ['sim-request', SIM_REQUEST_SCHEMA],
      ['sim-result', SIM_RESULT_SCHEMA],
    ] as const) {
      const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
      schemaCommand(name);
      const text = spy.mock.calls[0]?.[0] as string;
      spy.mockRestore();
      const parsed = JSON.parse(text) as { $schema?: string; title?: string; type?: string };
      expect(parsed.$schema).toContain('json-schema.org');
      expect(parsed.title).toBe(name === 'sim-request' ? 'SimRequest' : 'SimResult');
      expect(parsed.type).toBe('object');
      expect(schema).toBeTypeOf('object');
    }
    expect(SCHEMA_NAMES).toEqual(['sim-request', 'sim-result']);
  });

  it('rejects an unknown schema name with the available list', () => {
    expect(() => schemaCommand('nope')).toThrow(/unknown schema 'nope'.*sim-request/);
  });
});
