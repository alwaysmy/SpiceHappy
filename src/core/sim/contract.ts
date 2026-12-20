/**
 * Unified simulation contract (`SimRequest` / `SimResult`, schema v1).
 *
 * Single shape shared by CLI `sim`, HTTP `POST /sim`, and MCP `sim_*`.
 * Netlist-first: analyses are raw SPICE cards, never a typed AST.
 */

import type { SolverId } from '../../solvers/types.js';
import type { OpDiagnostics } from '../diag/op-diag.js';
import type { SolverComparison } from '../validate/compare.js';
import type { SolverMetrics } from '../validate/metrics.js';
import type { AnalysisType } from './split.js';

export const SIM_SCHEMA_VERSION = 1 as const;

/** External solver ids plus the bundled native engine. */
export type SimSolverId = SolverId | 'native';

/**
 * Solver id accepted in a request:
 * - `hspice`: routing request preprocessed & executed on ngspice (`routedFrom: 'hspice'`).
 * - `auto`: picks `native` for supported flat circuits, or the first enabled &
 *   available external solver (ltspice > ngspice > qspice) when subcircuits,
 *   includes, or unsupported analyses are present (`routedFrom: 'auto'`).
 */
export type SimRequestedSolverId = SimSolverId | 'hspice' | 'auto';

export type CircuitSource =
  | {
      kind: 'netlist-path';
      path: string;
      /** Optional LTspice `.asc` symbol-discovery overrides. */
      ascOptions?: { symbolDirs?: string[]; ltspiceDir?: string; allowUnconnected?: boolean };
    }
  | {
      kind: 'netlist-text';
      text: string;
      name?: string;
      /** Optional directory against which relative `.include`/`.lib` directives resolve. */
      baseDir?: string;
    };

/** Native-engine options carried through the sim request (CLI/HTTP/MCP). */
export interface SimNativeOptions {
  /** OFFLINE DIAGNOSTICS ONLY: downgrade unsupported native model/instance params to warnings. */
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
  /** Attach operating-point diagnostics (rail-clamped nodes, near-zero branches, native device regions). */
  diag?: boolean;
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
  /** Set when requested via a routed pseudo-solver (`'hspice'` or `'auto'`). */
  routedFrom?: 'hspice' | 'auto';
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
  /** Operating-point diagnostics when `request.diag === true`. */
  diag?: OpDiagnostics | null;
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
  /** Top-level cross-solver verdict so agents never confuse `status: 'ok'` with comparison pass. */
  comparisonVerdict: 'pass' | 'fail' | 'none';
  circuit: {
    kind: 'netlist-path' | 'netlist-text';
    /** Set when a schematic (`.asc` or `.tsc`) was imported before simulation. */
    importedFrom?: 'asc' | 'tsc';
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
