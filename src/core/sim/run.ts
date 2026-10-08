import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SolverId } from '../../solvers/types.js';
import { buildNgspiceControlNetlist } from './ngspice-control.js';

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
  /** 随行复制到 workDir 的 .include/.lib 依赖（相对原网表目录解析）。 */
  deps: string[];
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
 * 收集网表引用的相对 .include/.lib 依赖（BFS，含一层嵌套），随网表复制进 workDir，
 * 保持相对路径不变——求解器以 workDir 为 cwd，没有随行的依赖会直接丢失（审计 §5.1）。
 * 绝对路径或解析不到的引用原样保留（交由求解器报错，不静默改写）。
 */
async function collectIncludeDeps(netlistPath: string, maxFiles = 32): Promise<string[]> {
  const srcDir = path.dirname(path.resolve(netlistPath));
  const deps: string[] = [];
  const seen = new Set<string>([path.resolve(netlistPath).toLowerCase()]);
  const queue = [path.resolve(netlistPath)];
  while (queue.length > 0 && deps.length < maxFiles) {
    const file = queue.shift()!;
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*\.(?:include|lib)\s+(.+)$/i.exec(line);
      if (!m) continue;
      const ref = m[1]!.trim().replace(/^["']|["']$/g, '');
      if (!ref || path.isAbsolute(ref)) continue;
      const depPath = path.resolve(path.dirname(file), ref);
      const key = depPath.toLowerCase();
      if (seen.has(key)) continue;
      if (!(await exists(depPath))) continue;
      seen.add(key);
      deps.push(depPath);
      queue.push(depPath); // 支持嵌套 include
    }
  }
  void srcDir;
  return deps;
}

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

  // 依赖随行（审计 §5.1）：相对 .include/.lib 复制进 workDir，保持相对路径
  const deps: string[] = [];
  const srcRoot = path.dirname(path.resolve(netlistPath));
  if (path.resolve(destNetlist) !== path.resolve(netlistPath)) {
    for (const dep of await collectIncludeDeps(netlistPath)) {
      const rel = path.relative(srcRoot, dep);
      const dest = path.join(workDir, rel);
      await mkdir(path.dirname(dest), { recursive: true });
      await copyFile(dep, dest);
      deps.push(dest);
    }
  }

  let args: string[];
  let rawPath: string | null;
  let logPath: string | null;
  let actualNetlist = destNetlist;

  switch (solverId) {
    case 'ltspice': {
      // Outputs land next to the netlist with the same basename.
      args = ['-Run', '-b', ...(opts.extraArgs ?? []), path.basename(destNetlist)];
      rawPath = replaceExt(destNetlist, '.raw');
      logPath = replaceExt(destNetlist, '.log');
      break;
    }
    case 'ngspice': {
      // 审计 §3.3：`-b -o log -r raw` 组合下 ngspice 无法执行 .meas（ngspice 46
      // 实测：log 明示 "No .measure possible in batch mode (-b) with -r rawfile set!"，
      // raw 本身完整但测量全部丢失）。含 .meas 的网表改写为 .control 控制流
      // （分析 → write raw → meas）后用 `-b -o log` 运行：一次运行同时产出波形
      // 与测量。无 .meas / 用户自带 .control 的网表保持原直写形态。
      const srcText = await readFile(destNetlist, 'utf8');
      const stem = path.basename(destNetlist, path.extname(destNetlist));
      const measName = `${stem}__ngmeas${path.extname(destNetlist)}`;
      const transformed = buildNgspiceControlNetlist(srcText, `${stem}__ngmeas.raw`);
      if (transformed !== null) {
        actualNetlist = path.join(workDir, measName);
        await writeFile(actualNetlist, transformed, 'utf8');
        rawPath = replaceExt(actualNetlist, '.raw');
        logPath = replaceExt(actualNetlist, '.log');
        args = ['-b', '-o', path.basename(logPath), ...(opts.extraArgs ?? []), measName];
      } else {
        rawPath = replaceExt(destNetlist, '.raw');
        logPath = replaceExt(destNetlist, '.log');
        args = ['-b', '-o', path.basename(logPath), '-r', path.basename(rawPath), ...(opts.extraArgs ?? []), path.basename(destNetlist)];
      }
      break;
    }
    case 'qspice': {
      rawPath = replaceExt(destNetlist, '.qraw');
      logPath = replaceExt(destNetlist, '.log');
      args = ['-r', path.basename(rawPath), '-o', path.basename(logPath), ...(opts.extraArgs ?? []), path.basename(destNetlist)];
      break;
    }
  }

  // 产物归属本次调用（审计 §5.2）：复用 workDir 时先清掉上一次的同名 raw/log，
  // 否则求解器失败也会把旧文件当成"本次结果"读出来。
  for (const stale of [rawPath, logPath]) {
    if (stale && (await exists(stale))) await unlink(stale).catch(() => rm(stale, { force: true }));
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
    netlistPath: actualNetlist,
    rawPath: rawPath && (await exists(rawPath)) ? rawPath : null,
    logPath: logPath && (await exists(logPath)) ? logPath : null,
    stdout: proc.stdout,
    stderr: proc.stderr,
    deps,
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
