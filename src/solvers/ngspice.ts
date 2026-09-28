import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveSolverExe } from '../config.js';
import type { Solver, SolverCapabilities, SolverInfo } from './types.js';

const execFileAsync = promisify(execFile);

const CAPABILITIES: SolverCapabilities = {
  batchMode: true,
  nativeStep: false,
  controlBlock: true,
  asciiRaw: true,
  rawFormat: 'ngspice',
  analyses: ['.op', '.tran', '.ac', '.dc', '.noise', '.tf', '.pz'],
};

async function probeVersion(exePath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(exePath, ['-v'], { timeout: 15_000 });
    const m = /ngspice-(\d+)/.exec(stdout);
    return m ? `ngspice-${m[1]}` : stdout.split('\n')[0]?.trim() || null;
  } catch {
    return null;
  }
}

export class Ngspice implements Solver {
  readonly id = 'ngspice' as const;
  readonly name = 'ngspice';
  capabilities = CAPABILITIES;

  async detect(config = {}): Promise<SolverInfo> {
    const exePath = resolveSolverExe(this.id, config);
    const problems: string[] = [];
    if (!exePath) {
      problems.push(
        'executable not found; extract ngspice into tools/ngspice, install it, or set SPICEHAPPY_NGSPICE / spicehappy.json',
      );
      return { id: this.id, name: this.name, exePath: null, version: null, available: false, problems };
    }
    const version = await probeVersion(exePath);
    if (!version) problems.push('found executable but could not read version (it may be broken)');
    return {
      id: this.id,
      name: this.name,
      exePath,
      version,
      available: Boolean(version),
      problems,
    };
  }
}
