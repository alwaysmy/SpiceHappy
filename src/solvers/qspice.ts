import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveSolverExe } from '../config.js';
import { spawnBounded } from '../core/sim/spawn-tree.js';
import type { Solver, SolverCapabilities, SolverInfo } from './types.js';

const CAPABILITIES: SolverCapabilities = {
  batchMode: true,
  nativeStep: true,
  controlBlock: false,
  asciiRaw: true,
  rawFormat: 'qraw',
  analyses: ['.op', '.tran', '.ac', '.dc', '.noise', '.tf', '.pz'],
};

/** QSPICE 旧 beta 版到期后由 QSPICE64.exe stderr 打印的固定文案（2026-10-20 实测）。 */
export const QSPICE_EXPIRED_RE = /beta software has expired/i;

export interface QspiceProbeResult {
  ok: boolean;
  /** 不可用原因（可直接展示给用户/测试 skip 说明）。 */
  reason?: string;
}

/**
 * QSPICE 可用性探针：可执行 ≠ 能跑。
 *
 * 背景（2026-10-20）：QSPICE 免费 beta 版到期后，`QSPICE64.exe` 仍存在、能启动，
 * 但对任何网表都立刻退非零码并在 stderr 打印
 * `This beta software has expired. Please install a new version.`
 * 只判断 exe 存在/可执行的可用性探测会得到假阳性，导致真实链路测试 FAIL 而非 skip。
 *
 * 探针跑一个最小 `.op` 网表（与 runner 相同的 `-r/-o` headless 参数，无 GUI），
 * 要求退出码 0 且产出 raw 才算可用；过期 beta 单独识别并给出可操作原因。
 */
export async function probeQspiceRunnable(
  exePath: string,
  opts: { timeoutMs?: number } = {},
): Promise<QspiceProbeResult> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'spicehappy-qspice-probe-'));
  try {
    await writeFile(
      path.join(dir, 'probe.net'),
      '* QSPICE availability probe\nV1 in 0 1\nR1 in 0 1k\n.op\n.end\n',
      'utf8',
    );
    const outcome = await spawnBounded(exePath, ['-r', 'probe.qraw', '-o', 'probe.log', 'probe.net'], dir, timeoutMs);
    const text = `${outcome.stdout}\n${outcome.stderr}`.trim();
    if (outcome.timedOut) {
      return { ok: false, reason: `QSPICE probe timed out after ${timeoutMs}ms` };
    }
    if (outcome.code !== 0) {
      if (QSPICE_EXPIRED_RE.test(text)) {
        return {
          ok: false,
          reason: 'QSPICE beta 已过期（"This beta software has expired."）— 安装新版本后才能跑真实链路',
        };
      }
      const tail = text.split(/\r?\n/).slice(-3).join(' | ');
      return {
        ok: false,
        reason: `QSPICE exited ${outcome.code ?? '(no code)'} for a minimal .op run${tail ? `: ${tail}` : ''}`,
      };
    }
    if (!existsSync(path.join(dir, 'probe.qraw'))) {
      return { ok: false, reason: 'QSPICE exited 0 but produced no probe.qraw' };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: `QSPICE probe failed: ${(err as Error).message}` };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** 便捷布尔版（测试 skip 门常用）。 */
export async function isQspiceRunnable(exePath: string | null | undefined, timeoutMs = 30_000): Promise<boolean> {
  if (!exePath || !existsSync(exePath)) return false;
  return (await probeQspiceRunnable(exePath, { timeoutMs })).ok;
}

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
