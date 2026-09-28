import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp } from 'node:fs/promises';
import { access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SolverId } from '../../solvers/types.js';

export interface RunOptions {
  /** Directory to run in; defaults to a fresh temp dir (cleaned unless keepWorkDir). */
  workDir?: string;
  /** Kill the solver after this long; default 120 s. */
  timeoutMs?: number;
  keepWorkDir?: boolean;
  extraArgs?: string[];
}

export interface RunResult {
  solverId: SolverId;
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** Directory containing the netlist and all solver outputs. */
  workDir: string;
  netlistPath: string;
  rawPath: string | null;
  logPath: string | null;
  stdout: string;
  stderr: string;
}

async function spawnWithTimeout(
  exe: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ code: number | null; timedOut: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(exe, args, { cwd, windowsHide: true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: null, timedOut, stdout, stderr: `${stderr}\n${err.message}`.trim() });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut, stdout, stderr });
    });
  });
}

const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Run a netlist on a solver in an isolated working directory and locate the
 * produced raw/log artifacts.
 */
export async function runNetlist(
  solverId: SolverId,
  exePath: string,
  netlistPath: string,
  opts: RunOptions = {},
): Promise<RunResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const workDir = opts.workDir ?? (await mkdtemp(path.join(os.tmpdir(), `spicehappy-${solverId}-`)));
  await mkdir(workDir, { recursive: true });
  const destNetlist = path.join(workDir, path.basename(netlistPath));
  if (path.resolve(destNetlist) !== path.resolve(netlistPath)) {
    await copyFile(netlistPath, destNetlist);
  }

  let args: string[];
  let rawPath: string | null;
  let logPath: string | null;

  switch (solverId) {
    case 'ltspice': {
      // Outputs land next to the netlist with the same basename.
      args = ['-Run', '-b', ...(opts.extraArgs ?? []), path.basename(destNetlist)];
      rawPath = replaceExt(destNetlist, '.raw');
      logPath = replaceExt(destNetlist, '.log');
      break;
    }
    case 'ngspice': {
      rawPath = replaceExt(destNetlist, '.raw');
      logPath = replaceExt(destNetlist, '.log');
      args = ['-b', '-o', path.basename(logPath), '-r', path.basename(rawPath), ...(opts.extraArgs ?? []), path.basename(destNetlist)];
      break;
    }
    case 'qspice': {
      rawPath = replaceExt(destNetlist, '.qraw');
      logPath = replaceExt(destNetlist, '.log');
      args = ['-r', path.basename(rawPath), '-o', path.basename(logPath), ...(opts.extraArgs ?? []), path.basename(destNetlist)];
      break;
    }
  }

  const started = Date.now();
  const proc = await spawnWithTimeout(exePath, args, workDir, timeoutMs);
  const durationMs = Date.now() - started;

  return {
    solverId,
    ok: proc.code === 0 && !proc.timedOut,
    exitCode: proc.code,
    timedOut: proc.timedOut,
    durationMs,
    workDir,
    netlistPath: destNetlist,
    rawPath: rawPath && (await exists(rawPath)) ? rawPath : null,
    logPath: logPath && (await exists(logPath)) ? logPath : null,
    stdout: proc.stdout,
    stderr: proc.stderr,
  };
}

function replaceExt(file: string, ext: string): string {
  return file.slice(0, -path.extname(file).length) + ext;
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}
