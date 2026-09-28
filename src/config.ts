import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { SolverId } from './solvers/types.js';

/**
 * Configuration resolution order (first hit wins):
 *   1. explicit config file passed by the caller
 *   2. SPICEHAPPY_CONFIG env var
 *   3. ./spicehappy.json in the current working directory
 *   4. built-in auto-detection (env var per solver, then well-known install paths,
 *      then PATH)
 */

export interface SolverConfig {
  /** Explicit executable path. */
  exe?: string;
  /** Set false to exclude this backend from `all` and from doctor's requirements. */
  enabled?: boolean;
}

export interface SpiceHappyConfig {
  solvers?: Partial<Record<SolverId, SolverConfig>>;
  /** Path to the spice-crypt working copy (for LTspice model decryption). */
  spiceCryptDir?: string;
  /** Directories to scan for .lib/.mod model libraries. */
  modelDirs?: string[];
}

/** A solver is enabled unless its config explicitly says `enabled: false`. */
export function isSolverEnabled(id: SolverId, config?: SpiceHappyConfig): boolean {
  return config?.solvers?.[id]?.enabled !== false;
}

const CONFIG_FILENAMES = ['spicehappy.json', '.spicehappy.json'];

export async function loadConfig(explicitPath?: string): Promise<SpiceHappyConfig> {
  const candidates: string[] = [];
  if (explicitPath) candidates.push(explicitPath);
  if (process.env['SPICEHAPPY_CONFIG']) candidates.push(process.env['SPICEHAPPY_CONFIG']);
  for (const name of CONFIG_FILENAMES) {
    candidates.push(path.resolve(process.cwd(), name));
  }
  for (const file of candidates) {
    if (existsSync(file)) {
      try {
        const raw = await readFile(file, 'utf8');
        return JSON.parse(raw) as SpiceHappyConfig;
      } catch (err) {
        throw new Error(`Failed to parse config file ${file}: ${(err as Error).message}`);
      }
    }
  }
  return {};
}

/** Directory containing the SpiceHappy package itself (for bundled tools like ngspice). */
export function packageRoot(): string {
  // dist/config.js -> ..   |   src/config.ts -> ..
  return path.resolve(import.meta.dirname, '..');
}

function firstExisting(paths: string[]): string | null {
  for (const p of paths) {
    if (p && existsSync(p)) return p;
  }
  return null;
}

function findOnPath(exeNames: string[]): string | null {
  // process.env.PATH can be a string[] when the parent shell passes both PATH and
  // Path (Git Bash -> npm on Windows); Node surfaces duplicate env keys as arrays.
  const rawPath = process.env['PATH'] as string | string[] | undefined;
  const pathStr = Array.isArray(rawPath) ? rawPath.join(path.delimiter) : (rawPath ?? '');
  for (const dir of pathStr.split(path.delimiter)) {
    if (!dir) continue;
    for (const exe of exeNames) {
      const candidate = path.join(dir, exe);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

const localAppData = process.env['LOCALAPPDATA'] ?? '';

/**
 * Well-known executable locations per solver. All are Windows paths; the
 * array order is the detection priority.
 */
const KNOWN_PATHS: Record<SolverId, string[]> = {
  ltspice: [
    process.env['SPICEHAPPY_LTSPICE'] ?? '',
    path.join(localAppData, 'Programs', 'ADI', 'LTspice', 'LTspice.exe'),
    'C:\\Program Files\\ADI\\LTspice\\LTspice.exe',
    'C:\\Program Files\\LTC\\LTspiceXVII\\XVIIx64.exe',
    'C:\\Program Files\\LTC\\LTspiceIV\\LTspiceIV.exe',
  ],
  ngspice: [
    process.env['SPICEHAPPY_NGSPICE'] ?? '',
    path.join(packageRoot(), 'tools', 'ngspice', 'Spice64', 'bin', 'ngspice_con.exe'),
    path.join(packageRoot(), 'tools', 'ngspice', 'bin', 'ngspice_con.exe'),
  ],
  qspice: [
    process.env['SPICEHAPPY_QSPICE'] ?? '',
    'C:\\Program Files\\QSPICE\\QSPICE64.exe',
    'C:\\Program Files\\QSPICE\\bin\\QSPICE64.exe',
  ],
};

const PATH_LOOKUPS: Partial<Record<SolverId, string[]>> = {
  ngspice: ['ngspice_con.exe', 'ngspice.exe'],
  qspice: ['QSPICE64.exe'],
  ltspice: ['LTspice.exe', 'XVIIx64.exe'],
};

export function resolveSolverExe(id: SolverId, config?: SpiceHappyConfig): string | null {
  const configured = config?.solvers?.[id]?.exe;
  if (configured) {
    if (existsSync(configured)) return configured;
    return null; // user pinned a path that does not exist — do not silently fall back
  }
  return firstExisting(KNOWN_PATHS[id]) ?? findOnPath(PATH_LOOKUPS[id] ?? []);}

/** spice-crypt checkout used for decrypting LTspice-encrypted models. */
export function resolveSpiceCryptDir(config?: SpiceHappyConfig): string | null {
  const candidates = [
    config?.spiceCryptDir ?? '',
    process.env['SPICEHAPPY_SPICE_CRYPT'] ?? '',
    path.join(packageRoot(), 'spice-crypt'),
  ];
  const hit = firstExisting(candidates);
  return hit && existsSync(path.join(hit, 'pyproject.toml')) ? hit : null;
}
