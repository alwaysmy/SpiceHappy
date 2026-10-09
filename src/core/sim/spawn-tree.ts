import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

/**
 * 有界子进程运行原语（审计 §5.3 回归的实现侧）。
 *
 * 契约（对应 tests/runner-proctree.test.ts）：
 *  - 超时/中止 → 杀整棵进程树（Windows: `taskkill /PID <pid> /T /F`；
 *    POSIX: detached 进程组 `kill(-pid)`），之后至多再等 CLOSE_GRACE_MS 的
 *    close；到点销毁本端流句柄强制返回——孙进程握着管道也拖不住调用方。
 *  - stdout/stderr 各 OUTPUT_LIMIT 上限，超限丢弃后续数据并打截断标记
 *    （防失控求解器把内存吃爆）。
 *  - AbortSignal：预先中止 → 不 spawn 直接返回（stderr 为空，由上层补文案）；
 *    运行中中止 → 与超时同路径清理，标记 aborted。
 */

export interface SpawnOutcome {
  code: number | null;
  timedOut: boolean;
  aborted: boolean;
  stdout: string;
  stderr: string;
}

const OUTPUT_LIMIT = 2 * 1024 * 1024;
const TRUNCATION_MARK = '\n...[spicehappy: output truncated at 2 MiB]';
const CLOSE_GRACE_MS = 1_000;

/** 杀整棵进程树。Windows 用 taskkill /T（按父子关系递归）；POSIX 用进程组。 */
function killTree(child: Pick<ChildProcess, 'pid' | 'kill' | 'stdout' | 'stderr'>): void {  const pid = child.pid;
  if (pid === undefined) {
    child.kill('SIGKILL');
    return;
  }
  if (process.platform === 'win32') {
    // stdio ignore：taskkill 自身的输出不属于求解器输出；失败（进程已退）忽略
    const t = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    t.on('error', () => {});
  } else {
    try {
      process.kill(-pid, 'SIGKILL'); // detached 进程组
    } catch {
      child.kill('SIGKILL'); // 组已不存在时退回直接杀
    }
  }
}

export function spawnBounded(
  exe: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<SpawnOutcome> {
  if (signal?.aborted) {
    return Promise.resolve({ code: null, timedOut: false, aborted: true, stdout: '', stderr: '' });
  }
  return new Promise((resolve) => {
    // POSIX 上 detached 建独立进程组，才能 kill(-pid) 杀全树；
    // Windows 上保持普通子进程（windowsHide 抑制控制台），杀树交给 taskkill /T。
    const child = spawn(exe, args, {
      cwd,
      windowsHide: true,
      ...(process.platform !== 'win32' ? { detached: true } : {}),
    });

    let stdout = '';
    let stderr = '';
    let stdoutCapped = false;
    let stderrCapped = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;

    const append = (chunk: Buffer, which: 'out' | 'err'): void => {
      const text = chunk.toString();
      if (which === 'out') {
        if (stdoutCapped) return;
        if (stdout.length + text.length > OUTPUT_LIMIT) {
          stdout += text.slice(0, Math.max(0, OUTPUT_LIMIT - stdout.length)) + TRUNCATION_MARK;
          stdoutCapped = true;
        } else {
          stdout += text;
        }
      } else {
        if (stderrCapped) return;
        if (stderr.length + text.length > OUTPUT_LIMIT) {
          stderr += text.slice(0, Math.max(0, OUTPUT_LIMIT - stderr.length)) + TRUNCATION_MARK;
          stderrCapped = true;
        } else {
          stderr += text;
        }
      }
    };

    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code, timedOut, aborted, stdout, stderr });
    };

    /** 超时/中止共用：杀全树 + close 兜底（孙进程握管道时 1s 后强返回）。 */
    const hardKill = (): void => {
      killTree(child);
      graceTimer = setTimeout(() => {
        // close 迟迟不来（管道仍被后代持有）：销毁本端句柄并强制返回。
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(null);
      }, CLOSE_GRACE_MS);
    };

    const onAbort = (): void => {
      aborted = true;
      hardKill();
    };

    child.stdout?.on('data', (d: Buffer) => append(d, 'out'));
    child.stderr?.on('data', (d: Buffer) => append(d, 'err'));
    child.on('error', (err: Error) => {
      // ENOENT 等 spawn 失败：并轨到结果而不是抛出
      stderr = `${stderr}\n${err.message}`.trim();
      finish(null);
    });
    child.on('close', (code) => finish(code));

    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      timedOut = true;
      hardKill();
    }, timeoutMs);
  });
}
