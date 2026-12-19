/**
 * Solver-agnostic abstraction over external SPICE simulators.
 * SpiceHappy never solves circuits itself — it drives external solver
 * executables as subprocesses and parses their outputs.
 */

export type SolverId = 'ltspice' | 'ngspice' | 'qspice';

export const SOLVER_IDS: readonly SolverId[] = ['ltspice', 'ngspice', 'qspice'] as const;

export interface SolverInfo {
  id: SolverId;
  name: string;
  /** Absolute path to the solver executable, null if not found. */
  exePath: string | null;
  /** Version string as reported by the solver, null if undetermined. */
  version: string | null;
  available: boolean;
  /** Human-readable reasons why the solver is not usable. */
  problems: string[];
}

export type RawFormat = 'ltspice-binary' | 'ltspice-ascii' | 'ngspice' | 'qraw';

export interface SolverCapabilities {
  /** Supports headless batch execution of a netlist. */
  batchMode: boolean;
  /** Supports the native `.step` directive (ngspice does not — we expand externally). */
  nativeStep: boolean;
  /** Supports `.control` blocks (ngspice only). */
  controlBlock: boolean;
  /** Can emit ASCII raw files (slower, but trivially parseable). */
  asciiRaw: boolean;
  rawFormat: RawFormat;
  /** Supported analysis types as netlist directives. */
  analyses: readonly ('.op' | '.tran' | '.ac' | '.dc' | '.noise' | '.tf' | '.pz' | '.fra')[];
}

export interface Solver {
  readonly id: SolverId;
  readonly name: string;
  /** Command line + args convention for a batch run; file I/O handled by the caller. */
  capabilities: SolverCapabilities;
  /** Locate the executable and probe its version. Never throws. */
  detect(config?: object): Promise<SolverInfo>;
}
