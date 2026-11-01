/**
 * 仿真工作区（workspace）：不再把运行产物混进系统 %TEMP%。
 *
 * 解析优先级（从高到低）：
 *   1. 调用方显式 `workspace`（CLI `--workspace` / API option）
 *   2. 环境变量 `SPICEHAPPY_WORKSPACE`
 *   3. 配置 `workspaceDir`（spicehappy.json）
 *   4. 网表所在项目的 `.spicehappy/workspace`（向上找 `spicehappy.json` / `.git`）
 *   5. 用户缓存目录：
 *        Windows: %LOCALAPPDATA%\SpiceHappy\workspace
 *        Unix:    $XDG_CACHE_HOME/spicehappy/workspace 或 ~/.cache/spicehappy/workspace
 *
 * 目录布局：
 *   <root>/workspace.json
 *   <root>/runs/<UTC 时间>-<随机>-<solver>/
 *       .active           运行中标记（含 pid；异常退出后可识别）
 *       .keep             显式保留（--keep / 手工）
 *       spicehappy-run.json
 *       <netlist/raw/log...>
 *
 * 清理策略由 `cleanupWorkDir`（消费后删除）与 `pruneWorkspace`（按年龄/数量）共同负责；
 * 任何清理只允许发生在 workspace 根目录的 `runs/` 下，绝不递归删除 workspace 根或项目。
 */
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, type SpiceHappyConfig } from '../../config.js';

export interface WorkspaceLocation {
  root: string;
  source: 'explicit' | 'env' | 'config' | 'project' | 'user';
  projectRoot?: string;
}

export interface WorkspaceRunOptions {
  explicit?: string;
  netlistPath?: string;
  config?: SpiceHappyConfig;
}

const WORKSPACE_MARKER = 'workspace.json';
const RUNS_DIR = 'runs';

function userWorkspaceRoot(): string {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'SpiceHappy', 'workspace');
  }
  const cache = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(cache, 'spicehappy', 'workspace');
}

async function exists(p: string): Promise<boolean> {
  try {
    await readFile(p);
    return true;
  } catch {
    try {
      await readdir(p);
      return true;
    } catch {
      return false;
    }
  }
}

/** 从网表目录向上找项目根（含 spicehappy.json 或 .git 的最近目录）。 */
async function findProjectRoot(startDir: string | undefined): Promise<string | undefined> {
  if (!startDir) return undefined;
  let dir = path.resolve(startDir);
  for (;;) {
    if (await exists(path.join(dir, 'spicehappy.json')) || await exists(path.join(dir, '.git'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export async function resolveWorkspace(opts: WorkspaceRunOptions = {}): Promise<WorkspaceLocation> {
  if (opts.explicit) return { root: path.resolve(opts.explicit), source: 'explicit' };
  const env = process.env.SPICEHAPPY_WORKSPACE;
  if (env) return { root: path.resolve(env), source: 'env' };

  let config = opts.config;
  if (!config) {
    try {
      config = await loadConfig();
    } catch {
      config = undefined;
    }
  }
  if (config?.workspaceDir) return { root: path.resolve(config.workspaceDir), source: 'config' };

  const projectRoot = await findProjectRoot(
    opts.netlistPath ? path.dirname(path.resolve(opts.netlistPath)) : process.cwd(),
  );
  if (projectRoot) {
    return {
      root: path.join(projectRoot, '.spicehappy', 'workspace'),
      source: 'project',
      projectRoot,
    };
  }
  return { root: userWorkspaceRoot(), source: 'user' };
}

async function ensureWorkspace(root: string): Promise<void> {
  await mkdir(path.join(root, RUNS_DIR), { recursive: true });
  const marker = path.join(root, WORKSPACE_MARKER);
  if (!(await exists(marker))) {
    await writeFile(
      marker,
      JSON.stringify({ schemaVersion: 1, createdAt: new Date().toISOString(), layout: 'runs/<utc>-<id>-<solver>' }, null, 2),
      'utf8',
    );
  }
}

function stamp(date = new Date()): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/** 创建一次运行的 workspace 子目录；不自动删除，由调用方/ prune 处理。 */
export async function createWorkspaceRunDir(
  solverId: string,
  opts: WorkspaceRunOptions = {},
): Promise<{ dir: string; root: string; source: WorkspaceLocation['source'] }> {
  const ws = await resolveWorkspace(opts);
  await ensureWorkspace(ws.root);
  const suffix = Math.random().toString(36).slice(2, 8);
  const dir = path.join(ws.root, RUNS_DIR, `${stamp()}-${suffix}-${solverId.replace(/[^A-Za-z0-9_.-]/g, '_')}`);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, '.active'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), 'utf8');
  return { dir, root: ws.root, source: ws.source };
}

/** 正常结束后移除 active 标记；keep=true 时写 .keep。 */
export async function finalizeWorkspaceRun(dir: string, opts: { keep?: boolean } = {}): Promise<void> {
  await rm(path.join(dir, '.active'), { force: true }).catch(() => {});
  if (opts.keep) await writeFile(path.join(dir, '.keep'), 'kept by --keep\n', 'utf8').catch(() => {});
}

export interface PruneOptions {
  maxAgeMs?: number;
  maxRuns?: number;
  dryRun?: boolean;
}

export interface PruneResult {
  root: string;
  runs: number;
  kept: number;
  removed: Array<{ name: string; bytes: number; reason: 'age' | 'count' }>;
  skipped: Array<{ name: string; reason: 'active' | 'kept' | 'locked' }>;
  totalBytes: number;
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await dirSize(full);
    else {
      try {
        const { stat } = await import('node:fs/promises');
        total += (await stat(full)).size;
      } catch {
        // 占用/消失的文件不计入，不影响 prune 的安全判断
      }
    }
  }
  return total;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 只清理 <root>/runs 下的运行目录；保留 .keep、活跃进程、以及最近 maxRuns 个。 */
export async function pruneWorkspace(root: string, opts: PruneOptions = {}): Promise<PruneResult> {
  const runsDir = path.join(root, RUNS_DIR);
  const maxAgeMs = opts.maxAgeMs ?? 30 * 24 * 3600_000;
  const maxRuns = opts.maxRuns ?? 200;
  const names = (await readdir(runsDir, { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  const result: PruneResult = { root, runs: names.length, kept: 0, removed: [], skipped: [], totalBytes: 0 };
  const now = Date.now();
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!;
    const full = path.join(runsDir, name);
    const age = now - (await import('node:fs/promises').then((m) => m.stat(full))).mtimeMs;
    const active = await readFile(path.join(full, '.active'), 'utf8').then((s) => JSON.parse(s) as { pid?: number }).catch(() => undefined);
    if (active?.pid && isPidAlive(active.pid)) {
      result.skipped.push({ name, reason: 'active' });
      result.kept++;
      continue;
    }
    if (await exists(path.join(full, '.keep'))) {
      result.skipped.push({ name, reason: 'kept' });
      result.kept++;
      continue;
    }
    const tooOld = age > maxAgeMs;
    const tooMany = names.length - i > maxRuns;
    if (!tooOld && !tooMany) {
      result.kept++;
      continue;
    }
    const bytes = await dirSize(full).catch(() => 0);
    result.totalBytes += bytes;
    result.removed.push({ name, bytes, reason: tooOld ? 'age' : 'count' });
    if (!opts.dryRun) {
      try {
        await rm(full, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        result.removed.pop();
        result.totalBytes -= bytes;
        result.skipped.push({ name, reason: 'locked' });
        result.kept++;
      }
    }
  }
  return result;
}
