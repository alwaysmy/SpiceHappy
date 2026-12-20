/**
 * Machine-readable JSON Schemas for the unified sim contract.
 *
 * These are the stable, agent-facing shape descriptions (draft 2020-12). They are
 * intentionally hand-maintained alongside `contract.ts`: the contract has a wide
 * union of run/metric shapes that is clearer to document here than to derive from
 * TypeScript types at build time. `spicehappy schema` prints them, so an agent can
 * fetch the exact request/result schema without reading source code.
 */
export const SIM_REQUEST_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'spicehappy/sim-request@1',
  title: 'SimRequest',
  type: 'object',
  additionalProperties: false,
  required: ['circuit', 'solvers'],
  properties: {
    circuit: {
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'path'],
          properties: {
            kind: { const: 'netlist-path' },
            path: { type: 'string', description: 'Netlist, LTspice .asc schematic, (TSC not accepted directly)' },
            ascOptions: {
              type: 'object',
              additionalProperties: false,
              properties: {
                symbolDirs: { type: 'array', items: { type: 'string' } },
                ltspiceDir: { type: 'string' },
                allowUnconnected: { type: 'boolean' },
              },
            },
          },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'text'],
          properties: {
            kind: { const: 'netlist-text' },
            text: { type: 'string' },
            name: { type: 'string' },
            baseDir: { type: 'string', description: 'Base directory for resolving relative .include/.lib files' },
          },
        },
      ],
    },
    solvers: {
      type: 'array',
      minItems: 1,
      items: { enum: ['ltspice', 'ngspice', 'qspice', 'native', 'hspice', 'auto'] },
    },
    analyses: { type: 'array', items: { type: 'string' } },
    measures: { type: 'array', items: { type: 'string' } },
    timeoutMs: { type: 'number', exclusiveMinimum: 0 },
    maxConcurrency: { type: 'integer', minimum: 1 },
    keepArtifacts: { type: 'boolean' },
    diag: { type: 'boolean', description: 'Attach operating-point diagnostics (rail-clamped nodes, near-zero branches, and native device regions)' },
    nativeOptions: {
      type: 'object',
      additionalProperties: false,
      properties: {
        allowUnsupportedModelParams: { type: 'boolean' },
      },
    },
  },
} as const;

export const SIM_RESULT_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'spicehappy/sim-result@1',
  title: 'SimResult',
  type: 'object',
  additionalProperties: true,
  required: ['schemaVersion', 'status', 'circuit', 'runs', 'measurements', 'warnings'],
  properties: {
    schemaVersion: { const: 1 },
    status: { enum: ['ok', 'partial', 'fail'] },
    circuit: {
      type: 'object',
      required: ['kind', 'name', 'sha256', 'inlineAnalyses', 'inlineMeasures', 'externalAnalyses', 'externalMeasures'],
      properties: {
        kind: { enum: ['netlist-path', 'netlist-text'] },
        importedFrom: { enum: ['asc', 'tsc'] },
        name: { type: 'string' },
        sha256: { type: 'string' },
        inlineAnalyses: { type: 'array', items: { type: 'string' } },
        inlineMeasures: { type: 'integer' },
        externalAnalyses: { type: 'array', items: { type: 'string' } },
        externalMeasures: { type: 'integer' },
      },
    },
    runs: {
      type: 'array',
      items: {
        type: 'object',
        required: ['solver', 'analysisId', 'ok', 'durationMs', 'warnings'],
        properties: {
          solver: { enum: ['ltspice', 'ngspice', 'qspice', 'native'] },
          routedFrom: { enum: ['hspice', 'auto'] },
          solverVersion: { type: ['string', 'null'] },
          analysisId: { type: 'string' },
          analysisType: { type: 'string' },
          analysis: { type: 'string' },
          ok: { type: 'boolean' },
          durationMs: { type: 'number' },
          metrics: { type: 'object' },
          diag: { type: ['object', 'null'] },
          warnings: { type: 'array', items: { type: 'string' } },
          artifacts: { type: ['object', 'null'] },
        },
      },
    },
    measurements: {
      type: 'array',
      items: {
        type: 'object',
        required: ['name', 'value'],
        properties: {
          analysisId: { type: 'string' },
          name: { type: 'string' },
          value: { type: 'number' },
          source: { enum: ['inline-meas', 'external-meas', 'derived'] },
        },
      },
    },
    comparisons: { type: 'array' },
    warnings: { type: 'array', items: { type: 'string' } },
    artifacts: { type: 'object' },
  },
} as const;

export type SchemaName = 'sim-request' | 'sim-result';

export const SCHEMA_NAMES: readonly SchemaName[] = ['sim-request', 'sim-result'];

export function getSchema(name: SchemaName): unknown {
  return name === 'sim-request' ? SIM_REQUEST_SCHEMA : SIM_RESULT_SCHEMA;
}
