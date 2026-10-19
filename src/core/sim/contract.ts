/**
 * Unified simulation contract (`SimRequest` / `SimResult`, schema v1).
 *
 * This is the single shape shared by CLI `sim`, HTTP `POST /sim` and (later)
 * MCP `sim_*`. It is deliberately netlist-first: analyses are raw SPICE cards,
 * never a typed AST.
 */

import type { SolverId } from '../../solvers/types.js';
import type { SolverComparison } from '../validate/compare.js';
import type { SolverMetrics } from '../validate/metrics.js';
import type { AnalysisType } from './split.js';

export const SIM_SCHEMA_VERSION = 1 as const;

/** External solver ids plus the bundled native engine. */
export type SimSolverId = SolverId | 'native';

export type CircuitSource =
  | { kind: 'netlist-path'; path: string }
  | { kind: 'netlist-text'; text: string; name?: string };

export interface SimRequest {
  circuit: CircuitSource;
  solvers: SimSolverId[];
  /** Raw analysis cards appended to the netlist; inline analyses are untouched. */
  analyses?: string[];
  /** Raw `.meas` cards appended to the netlist and attributed by analysis type. */
  measures?: string[];
  timeoutMs?: number;
  maxConcurrency?: number;
  keepArtifacts?: boolean;
}

export interface SimArtifactPaths {
  workDir: string;
  netlistPath: string;
  rawPath: string | null;
  logPath: string | null;
}

export interface SimRunResult {
  solver: SimSolverId;
  solverVersion: string | null;
  analysisId: string;
  analysisType: AnalysisType | 'none' | 'control';
  /** Raw directive that was executed ('' for default/control). */
  analysis: string;
  origin: 'inline' | 'external' | 'none';
  ok: boolean;
  durationMs: number;
  exitCode: number | null;
  timedOut: boolean;
  warnings: string[];
  error?: string;
  metrics?: SolverMetrics;
  artifacts?: SimArtifactPaths;
}

export type MeasurementSource = 'inline-meas' | 'external-meas' | 'derived';

export interface SimMeasurement {
  solver: SimSolverId;
  analysisId: string;
  name: string;
  value: number;
  unit?: string;
  source: MeasurementSource;
  plot?: string;
  variable?: string;
}

/** Cross-solver comparison, tagged with the analysis it belongs to. */
export type SimComparison = SolverComparison & { analysisId: string };

export interface SimResult {
  schemaVersion: typeof SIM_SCHEMA_VERSION;
  status: 'ok' | 'partial' | 'fail';
  circuit: {
    kind: 'netlist-path' | 'netlist-text';
    name: string;
    sha256: string;
    inlineAnalyses: string[];
    inlineMeasures: number;
    externalAnalyses: string[];
    externalMeasures: number;
  };
  runs: SimRunResult[];
  measurements: SimMeasurement[];
  comparisons?: SimComparison[];
  /** Plan-level warnings (not tied to one solver run). */
  warnings: string[];
  artifacts?: {
    root: string | null;
    persisted: boolean;
  };
}
