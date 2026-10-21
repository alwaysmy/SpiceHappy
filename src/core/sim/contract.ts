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

/**
 * Solver id accepted in a request. `hspice` is a *routing request*, not a
 * backend: when the netlist is detected as HSPICE dialect it is preprocessed
 * and executed by ngspice (see core/compat/hspice.ts), and the run is annotated
 * with `routedFrom: 'hspice'`. Non-HSPICE netlists requested as hspice fail
 * closed instead of silently running another solver.
 */
export type SimRequestedSolverId = SimSolverId | 'hspice';

export type CircuitSource =
  | {
      kind: 'netlist-path';
      path: string;
      /**
       * When `path` points at an LTspice `.asc` schematic, it is imported to a
       * netlist before simulation. These options override symbol discovery
       * (default: installed LTspice `lib/sym` + built-in pin map).
       */
      ascOptions?: { symbolDirs?: string[]; ltspiceDir?: string; allowUnconnected?: boolean };
    }
  | { kind: 'netlist-text'; text: string; name?: string };

/** Native-engine options carried through the sim request (CLI/HTTP/MCP). */
export interface SimNativeOptions {
  /**
   * OFFLINE DIAGNOSTICS ONLY: downgrade unsupported native model/instance
   * parameters to non-deliverable warnings instead of failing closed.
   * Benchmarks, regression and release paths must not enable this.
   */
  allowUnsupportedModelParams?: boolean;
}

export interface SimRequest {
  circuit: CircuitSource;
  solvers: SimRequestedSolverId[];
  /** Raw analysis cards appended to the netlist; inline analyses are untouched. */
  analyses?: string[];
  /** Raw `.meas` cards appended to the netlist and attributed by analysis type. */
  measures?: string[];
  timeoutMs?: number;
  maxConcurrency?: number;
  keepArtifacts?: boolean;
  /** Native-backend options (offline diagnostic overrides); ignored by external solvers. */
  nativeOptions?: SimNativeOptions;
}

export interface SimArtifactPaths {
  workDir: string;
  netlistPath: string;
  rawPath: string | null;
  logPath: string | null;
}

export interface SimRunResult {
  solver: SimSolverId;
  /**
   * Set when the run was requested with a routed pseudo-solver: currently only
   * `'hspice'` (executed by ngspice after HSPICE dialect preprocessing).
   * `solver` always names the backend that actually executed the netlist.
   */
  routedFrom?: 'hspice';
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
    /** Set when a schematic (currently `.asc`) was imported before simulation. */
    importedFrom?: 'asc';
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
