import { resolveSolverExe } from '../config.js';
import type { Solver, SolverCapabilities, SolverInfo } from './types.js';

const CAPABILITIES: SolverCapabilities = {
  batchMode: true,
  nativeStep: true,
  controlBlock: false,
  asciiRaw: true,
  rawFormat: 'qraw',
  analyses: ['.op', '.tran', '.ac', '.dc', '.noise', '.tf', '.pz'],
};

export class Qspice implements Solver {
  readonly id = 'qspice' as const;
  readonly name = 'QSPICE';
  capabilities = CAPABILITIES;

  async detect(config = {}): Promise<SolverInfo> {
    const exePath = resolveSolverExe(this.id, config);
    const problems: string[] = [];
    if (!exePath) {
      problems.push(
        'executable not found; install QSPICE from https://p.qorvo.com/qspice (free, email registration) or set SPICEHAPPY_QSPICE / spicehappy.json',
      );
      return { id: this.id, name: this.name, exePath: null, version: null, available: false, problems };
    }
    return { id: this.id, name: this.name, exePath, version: null, available: true, problems };
  }
}
