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

/**
 * 版本探测超时（2026-10-03 审计 §7：探测无超时会让 detect 卡死在挂起的 shell 上）。
 * execFile 的 timeout 到点后 kill 子进程并 reject（killed:true）；这里吞掉返回 null。
 */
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

/**
 * Read the PE file version via pwsh 7（LTspice has no reliable -version flag）。
 *
 * 统一用 `pwsh` 而非 `powershell`（项目规则，见 docs/DEVELOPMENT.md §1：PS 5.1
 * 编码/引号坑多）。命令本身 `(Get-Item -LiteralPath '…').VersionInfo.FileVersion`
 * 在 pwsh 7 与 5.1 行为一致（2026-10-08 实测 pwsh 7.6.6 → "26.0.2.1"）。
 * 探测失败（pwsh 缺失/超时/权限）不阻塞可用性判定，返回 null。
 */
async function fileVersion(exePath: string, probe: VersionProbe = {}): Promise<string | null> {
  const run = probe.runner ?? defaultVersionProbeRunner;
  try {
    const { stdout } = await run('pwsh', [
      '-NoProfile',
      '-Command',
      `(Get-Item -LiteralPath '${exePath.replace(/'/g, "''")}').VersionInfo.FileVersion`,
    ], { timeout: VERSION_PROBE_TIMEOUT_MS, encoding: 'utf8' });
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
