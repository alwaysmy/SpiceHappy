import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveSolverExe } from '../config.js';
import type { Solver, SolverCapabilities, SolverInfo } from './types.js';

const execFileAsync = promisify(execFile);

const CAPABILITIES: SolverCapabilities = {
  batchMode: true,
  nativeStep: true,
  controlBlock: false,
  asciiRaw: true,
  rawFormat: 'ltspice-binary',
  analyses: ['.op', '.tran', '.ac', '.dc', '.noise', '.tf', '.pz'],
};

/** Read the PE file version via PowerShell (LTspice has no reliable -version flag). */
async function fileVersion(exePath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('powershell', [
      '-NoProfile',
      '-Command',
      `(Get-Item -LiteralPath '${exePath.replace(/'/g, "''")}').VersionInfo.FileVersion`,
    ]);
    const v = stdout.trim();
    return v || null;
  } catch {
    return null;
  }
}

export class Ltspice implements Solver {
  readonly id = 'ltspice' as const;
  readonly name = 'LTspice';
  capabilities = CAPABILITIES;

  async detect(config = {}): Promise<SolverInfo> {
    const exePath = resolveSolverExe(this.id, config);
    const problems: string[] = [];
    if (!exePath) {
      problems.push('executable not found; install LTspice or set SPICEHAPPY_LTSPICE / spicehappy.json');
      return { id: this.id, name: this.name, exePath: null, version: null, available: false, problems };
    }
    const version = await fileVersion(exePath);
    return { id: this.id, name: this.name, exePath, version, available: true, problems };
  }
}
