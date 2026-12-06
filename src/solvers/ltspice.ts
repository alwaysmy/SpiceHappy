import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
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

/** 版本探测超时（execFile timeout 到点 kill 子进程）。 */
export const VERSION_PROBE_TIMEOUT_MS = 10_000;

/** 可注入的探测执行器（测试用；默认 promisify(execFile)）。 */
export type VersionProbeRunner = (
  cmd: string,
  args: string[],
  opts: { timeout: number; encoding: 'utf8' },
) => Promise<{ stdout: string; stderr: string }>;

async function defaultVersionProbeRunner(
  cmd: string,
  args: string[],
  opts: { timeout: number; encoding: 'utf8' },
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(cmd, args, opts);
}

export interface VersionProbe {
  runner?: VersionProbeRunner;
}

/** 进程内版本缓存（按 exePath + mtimeMs 失效），避免 MCP/HTTP 每次请求都 spawn pwsh。 */
const versionCache = new Map<string, { mtimeMs: number; version: string | null }>();

export function clearLtspiceDetectCache(): void {
  versionCache.clear();
}

function fileMtime(exePath: string): number {
  try {
    return statSync(exePath).mtimeMs;
  } catch {
    return -1;
  }
}

/** Read the PE file version via pwsh 7 (LTspice has no reliable -version flag). */
async function fileVersion(exePath: string, probe: VersionProbe = {}): Promise<string | null> {
  const useCache = probe.runner === undefined;
  const mtimeMs = useCache ? fileMtime(exePath) : -1;
  if (useCache && mtimeMs >= 0) {
    const cached = versionCache.get(exePath);
    if (cached && cached.mtimeMs === mtimeMs) return cached.version;
  }
  const run = probe.runner ?? defaultVersionProbeRunner;
  try {
    const { stdout } = await run('pwsh', [
      '-NoProfile',
      '-Command',
      `(Get-Item -LiteralPath '${exePath.replace(/'/g, "''")}').VersionInfo.FileVersion`,
    ], { timeout: VERSION_PROBE_TIMEOUT_MS, encoding: 'utf8' });
    const v = stdout.trim() || null;
    if (useCache && mtimeMs >= 0) versionCache.set(exePath, { mtimeMs, version: v });
    return v;
  } catch {
    return null;
  }
}

export class Ltspice implements Solver {
  readonly id = 'ltspice' as const;
  readonly name = 'LTspice';
  capabilities = CAPABILITIES;

  /** probe 仅供测试注入探测执行器；正常调用只传 config。 */
  async detect(config = {}, probe: VersionProbe = {}): Promise<SolverInfo> {
    const exePath = resolveSolverExe(this.id, config);
    const problems: string[] = [];
    if (!exePath) {
      problems.push('executable not found; install LTspice or set SPICEHAPPY_LTSPICE / spicehappy.json');
      return { id: this.id, name: this.name, exePath: null, version: null, available: false, problems };
    }
    const version = await fileVersion(exePath, probe);
    return { id: this.id, name: this.name, exePath, version, available: true, problems };
  }
}
