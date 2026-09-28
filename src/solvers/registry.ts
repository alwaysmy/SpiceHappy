import { isSolverEnabled, type SpiceHappyConfig } from '../config.js';
import { Ltspice } from './ltspice.js';
import { Ngspice } from './ngspice.js';
import { Qspice } from './qspice.js';
import type { Solver, SolverId } from './types.js';

export const SOLVERS: Record<SolverId, Solver> = {
  ltspice: new Ltspice(),
  ngspice: new Ngspice(),
  qspice: new Qspice(),
};

export function getSolver(id: SolverId): Solver {
  const solver = SOLVERS[id];
  if (!solver) throw new Error(`Unknown solver id: ${id}`);
  return solver;
}

export async function detectAll(config: SpiceHappyConfig): Promise<Map<SolverId, Awaited<ReturnType<Solver['detect']>>>> {
  const entries = await Promise.all(
    (Object.keys(SOLVERS) as SolverId[]).map(async (id) => [id, await SOLVERS[id].detect(config)] as const),
  );
  return new Map(entries);
}

/** Solvers that are enabled in config and detected as available. */
export async function usableSolvers(config: SpiceHappyConfig): Promise<SolverId[]> {
  const detected = await detectAll(config);
  return [...detected.entries()]
    .filter(([id, info]) => isSolverEnabled(id, config) && info.available)
    .map(([id]) => id);
}
