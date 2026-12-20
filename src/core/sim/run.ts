import { access, appendFile, copyFile, link, mkdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { SolverId } from '../../solvers/types.js';
import { buildNgspiceControlNetlist } from './ngspice-control.js';
import { spawnBounded, type SpawnOutcome } from './spawn-tree.js';
import { buildManifest, describeArtifact, RUN_MANIFEST_FILE, writeRunManifest } from './manifest.js';
import { markTempWorkDirOwned } from './workdir.js';
import { createWorkspaceRunDir, finalizeWorkspaceRun } from './workspace.js';

export interface RunOptions {
  /** Directory to run in; defaults to a per-run directory under the workspace. */
  workDir?: string;
  /** Kill the solver after this long; default 120 s. */
  timeoutMs?: number;
  /** 中止信号：触发即与超时同路径杀进程树并标记 aborted。 */
  signal?: AbortSignal;
  /** true = 保留默认 workspace 运行目录（不登记自动清理，并写入 .keep 标记）。 */
  keepWorkDir?: boolean;
  /** true = 跳过 spicehappy-run.json 产物哈希与落盘（用于消费后即删的临时运行）。 */
  skipManifest?: boolean;
  /** 预先解析好的相对 .include/.lib 依赖清单，避免 sweep / 多分析重复 BFS。 */
  precomputedDeps?: readonly string[];
  extraArgs?: string[];
  /**
   * ngspice 默认传 `-n` 屏蔽用户 `~/.spiceinit`（避免本机 `set ngbehavior=hs` 等
   * 个人配置静默污染批处理结果）；设为 true 时才允许加载 `~/.spiceinit`。
   */
  allowSpiceinit?: boolean;
  /** ngspice 显式兼容模式（如 `'hs'`），通过 `-D ngbehavior=<mode>` 注入且仍保持 `-n` 隔离。 */
  ngspiceCompat?: string;
  /** 相对 .include/.lib 依赖的解析根，默认网表所在目录。 */
  includeRoot?: string;
  /** 显式 workspace 根目录；默认按网表项目解析，见 workspace.ts。 */
  workspace?: string;
}

export interface RunResult {
  solverId: SolverId;
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  /** AbortSignal 在本次运行中触发（启动前或运行中）；触发即非成功。 */
  aborted?: boolean;
  durationMs: number;
  /** Directory containing the netlist and all solver outputs. */
  workDir: string;
  netlistPath: string;
  rawPath: string | null;
  /** raw 文件状态：ok（存在且非空）/ empty（存在但 0 字节）/ missing（未产出）。 */
  rawStatus?: 'ok' | 'missing' | 'empty';
  logPath: string | null;
  /** 传给求解器可执行文件的完整参数列表。 */
  solverArgs?: string[];
  /** ngspice 运行时是否通过 `-n` 屏蔽 `~/.spiceinit`（非 ngspice 求解器省略）。 */
  spiceinitIgnored?: boolean;
  /** ngspice 是否因 `.meas` 触发了 `.control` 控制流改写（非 ngspice 求解器省略）。 */
  controlRewritten?: boolean;
  stdout: string;
  stderr: string;
  /** 随行链接/复制到 workDir 的 .include/.lib 依赖（相对原网表目录解析）。 */
  deps: string[];
}

async function spawnWithTimeout(
  exe: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<SpawnOutcome> {
  return spawnBounded(exe, args, cwd, timeoutMs, signal);
}

const DEFAULT_TIMEOUT_MS = 120_000;

/** 优先硬链接（零拷贝、零额外磁盘占用），跨卷/权限失败再回退 copyFile。 */
async function linkOrCopy(src: string, dest: string): Promise<void> {
  try {
    await link(src, dest);
  } catch {
    await copyFile(src, dest);
  }
}

/**
 * 收集网表引用的相对 .include/.lib 依赖（BFS，支持嵌套），随网表链接/复制进 workDir。
 * 绝对路径或解析不到的引用原样保留（交由求解器报错，不静默改写）。
 */
export async function collectIncludeDeps(netlistPath: string, rootDir?: string, maxFiles = 32): Promise<string[]> {
  const first = path.resolve(netlistPath);
  const queue: Array<{ file: string; dir: string }> = [
    { file: first, dir: rootDir !== undefined ? path.resolve(rootDir) : path.dirname(first) },
  ];
  const deps: string[] = [];
  const seen = new Set<string>([first.toLowerCase()]);
  while (queue.length > 0 && deps.length < maxFiles) {
    const { file, dir } = queue.shift()!;
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*\.(?:include|inc|lib)\s+(.+)$/i.exec(line);
      if (!m) continue;
      // Extract only the first path token (quoted or unquoted) so `.lib file.lib tt`
      // and inline `;` / `$` comments do not corrupt the resolved path.
      const rest = m[1]!.trim();
      let ref = '';
      if (rest.startsWith('"') || rest.startsWith("'")) {
        const q = rest[0]!;
        const end = rest.indexOf(q, 1);
        ref = (end > 1 ? rest.slice(1, end) : rest.slice(1)).trim();
      } else {
        const clean = rest.split(/;|\s+\$(?:\s|$)/)[0]!.trim();
        ref = clean.split(/\s+/)[0] ?? '';
      }
      if (!ref || path.isAbsolute(ref)) continue;
      const depPath = path.resolve(dir, ref);
      const key = depPath.toLowerCase();
      if (seen.has(key)) continue;
      if (!(await exists(depPath))) continue;
      seen.add(key);
      deps.push(depPath);
      queue.push({ file: depPath, dir: path.dirname(depPath) });
    }
  }
  return deps;
}

/**
 * Rewrite top-level `.include`/`.inc`/`.lib` directives whose resolved targets
 * escape `includeRoot` (e.g., `../models/d.lib`) to absolute paths inside the
 * copied `destNetlist`, avoiding both path traversal outside `workDir` and
 * silent missing-dependency failures.
 */
function rewriteEscapedIncludes(
  rawText: string,
  includeRoot: string,
  escapedTargets: ReadonlyMap<string, string>,
): string {
  const lines = rawText.split(/\r?\n/);
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = /^(\s*\.(?:include|inc|lib)\s+)(.+)$/i.exec(line);
    if (!m) continue;
    const prefix = m[1]!;
    const rest = m[2]!.trim();
    let ref = '';
    let tail = '';
    if (rest.startsWith('"') || rest.startsWith("'")) {
      const q = rest[0]!;
      const end = rest.indexOf(q, 1);
      if (end > 1) {
        ref = rest.slice(1, end).trim();
        tail = rest.slice(end + 1);
      } else {
        ref = rest.slice(1).trim();
      }
    } else {
      const tokMatch = /^([^\s;$]+)(.*)$/.exec(rest);
      if (!tokMatch) continue;
      ref = tokMatch[1]!;
      tail = tokMatch[2]!;
    }
    if (!ref || path.isAbsolute(ref)) continue;
    const resolved = path.resolve(includeRoot, ref);
    const absTarget = escapedTargets.get(resolved.toLowerCase());
    if (!absTarget) continue;
    const formatted = /\s/.test(absTarget) ? `"${absTarget}"` : absTarget;
    lines[i] = `${prefix}${formatted}${tail}`;
    changed = true;
  }
  return changed ? lines.join('\n') : rawText;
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
  const created = opts.workDir === undefined
    ? await createWorkspaceRunDir(solverId, {
        ...(opts.workspace !== undefined ? { explicit: opts.workspace } : {}),
        netlistPath,
      })
    : null;
  const workDir = opts.workDir ?? created!.dir;
  if (created && opts.keepWorkDir !== true) {
    markTempWorkDirOwned(workDir);
  }
  await mkdir(workDir, { recursive: true });
  const destNetlist = path.join(workDir, path.basename(netlistPath));
  try {
    if (path.resolve(destNetlist) !== path.resolve(netlistPath)) {
      await copyFile(netlistPath, destNetlist);
    }
  } catch (err) {
    if (created !== null) {
      await finalizeWorkspaceRun(workDir).catch(() => {});
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
    throw err;
  }

  // 依赖随行：相对 .include/.lib 优先硬链接进 workDir，保持相对路径。
  const deps: string[] = [];
  const srcRoot = path.dirname(path.resolve(netlistPath));
  const includeRoot = opts.includeRoot !== undefined ? path.resolve(opts.includeRoot) : srcRoot;
  const selfInPlace = path.resolve(destNetlist) === path.resolve(netlistPath);
  if (!selfInPlace || includeRoot !== srcRoot) {
    const depList = opts.precomputedDeps ?? (await collectIncludeDeps(netlistPath, includeRoot));
    const escapedTargets = new Map<string, string>();
    for (const dep of depList) {
      const rel = path.relative(includeRoot, dep);
      // Guard against `..` path traversal escaping the isolated workDir;
      // rewrite those directives in the copied destNetlist to absolute paths instead.
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        const absDep = path.resolve(dep);
        escapedTargets.set(absDep.toLowerCase(), absDep);
        continue;
      }
      const dest = path.join(workDir, rel);
      if (path.resolve(dest) === path.resolve(dep)) continue;
      await mkdir(path.dirname(dest), { recursive: true });
      await linkOrCopy(dep, dest);
      deps.push(dest);
    }
    if (escapedTargets.size > 0) {
      const rawText = await readFile(destNetlist, 'utf8');
      const rewritten = rewriteEscapedIncludes(rawText, includeRoot, escapedTargets);
      if (rewritten !== rawText) {
        await writeFile(destNetlist, rewritten, 'utf8');
      }
    }
  }

  let args: string[];
  let rawPath: string | null;
  let logPath: string | null;
  let actualNetlist = destNetlist;
  let hasMeas = false;
  let spiceinitIgnored: boolean | undefined;
  let controlRewritten: boolean | undefined;

  switch (solverId) {
    case 'ltspice': {
      args = ['-Run', '-b', ...(opts.extraArgs ?? []), path.basename(destNetlist)];
      rawPath = replaceExt(destNetlist, '.raw');
      logPath = replaceExt(destNetlist, '.log');
      break;
    }
    case 'ngspice': {
      spiceinitIgnored = opts.allowSpiceinit !== true;
      const initFlags: string[] = [];
      if (spiceinitIgnored) initFlags.push('-n');
      if (opts.ngspiceCompat) initFlags.push('-D', `ngbehavior=${opts.ngspiceCompat}`);

      const srcText = await readFile(destNetlist, 'utf8');
      const stem = path.basename(destNetlist, path.extname(destNetlist));
      const measName = `${stem}__ngmeas${path.extname(destNetlist)}`;
      const transformed = buildNgspiceControlNetlist(srcText, `${stem}__ngmeas.raw`);
      if (transformed !== null) {
        controlRewritten = true;
        actualNetlist = path.join(workDir, measName);
        await writeFile(actualNetlist, transformed, 'utf8');
        rawPath = replaceExt(actualNetlist, '.raw');
        logPath = replaceExt(actualNetlist, '.log');
        args = [...initFlags, '-b', '-o', path.basename(logPath), ...(opts.extraArgs ?? []), measName];
      } else {
        controlRewritten = false;
        rawPath = replaceExt(destNetlist, '.raw');
        logPath = replaceExt(destNetlist, '.log');
        args = [...initFlags, '-b', '-o', path.basename(logPath), '-r', path.basename(rawPath), ...(opts.extraArgs ?? []), path.basename(destNetlist)];
      }
      break;
    }
    case 'qspice': {
      rawPath = replaceExt(destNetlist, '.qraw');
      logPath = replaceExt(destNetlist, '.log');
      args = ['-r', path.basename(rawPath), '-o', path.basename(logPath), ...(opts.extraArgs ?? []), path.basename(destNetlist)];
      const srcText = await readFile(destNetlist, 'utf8');
      hasMeas = /^\s*\.meas/im.test(srcText);
      break;
    }
  }

  for (const stale of [rawPath, logPath, path.join(workDir, RUN_MANIFEST_FILE)]) {
    if (stale && (await exists(stale))) await unlink(stale).catch(() => rm(stale, { force: true }));
  }

  const started = Date.now();
  const proc = await spawnWithTimeout(exePath, args, workDir, timeoutMs, opts.signal);
  const durationMs = Date.now() - started;

  if (solverId === 'qspice' && hasMeas && proc.code === 0 && !proc.timedOut && !proc.aborted && logPath && rawPath) {
    const qpost = path.join(path.dirname(path.resolve(exePath)), 'QPOST.exe');
    if (await exists(qpost)) {
      const post = await spawnBounded(
        qpost,
        [path.basename(actualNetlist), '-r', path.basename(rawPath)],
        workDir,
        timeoutMs,
        opts.signal,
      );
      const measText = `${post.stdout}${post.stderr}`.trim();
      if (measText) await appendFile(logPath, `\n${measText}\n`, 'utf8');
      if (post.code !== 0 && post.stderr) {
        proc.stderr = `${proc.stderr}\n[qspice QPOST exit=${post.code}] ${post.stderr.trim()}`.trim();
      }
    } else if (proc.stderr === '') {
      proc.stderr = '[spicehappy] QPOST.exe not found next to QSPICE64.exe — .meas results unavailable';
    }
  }

  const rawStat = rawPath !== null ? await statOrNull(rawPath) : null;
  const rawExists = rawStat !== null;
  const rawStatus: 'ok' | 'missing' | 'empty' = rawStat === null ? 'missing' : rawStat.size === 0 ? 'empty' : 'ok';
  const logExists = logPath !== null && (await exists(logPath));
  const ok = proc.code === 0 && !proc.timedOut && !proc.aborted;

  let stderr = proc.stderr;
  if (proc.aborted) stderr = `${stderr}\n[spicehappy] run aborted via AbortSignal`.trim();
  if (opts.skipManifest !== true) {
    try {
      const netlistBytes = await readFile(actualNetlist);
      const manifest = buildManifest({
        solverId,
        solverExe: exePath,
        solverArgs: args,
        ...(spiceinitIgnored !== undefined ? { spiceinitIgnored } : {}),
        ...(controlRewritten !== undefined ? { controlRewritten } : {}),
        netlist: {
          name: path.basename(actualNetlist),
          sha256: createHash('sha256').update(netlistBytes).digest('hex'),
        },
        ok,
        exitCode: proc.code,
        timedOut: proc.timedOut,
        ...(proc.aborted ? { aborted: true } : {}),
        durationMs,
        raw: rawExists && rawPath !== null ? await describeArtifact(rawPath) : null,
        log: logExists && logPath !== null ? await describeArtifact(logPath) : null,
        deps: await Promise.all(
          deps.map((d) => describeArtifact(d, path.relative(workDir, d))),
        ).then((xs) => xs.filter((x): x is NonNullable<typeof x> => x !== null)),
      });
      await writeRunManifest(workDir, manifest);
    } catch (err) {
      stderr = `${stderr}\n[spicehappy] manifest write failed: ${(err as Error).message}`.trim();
    }
  }

  if (created !== null) {
    await finalizeWorkspaceRun(workDir, { keep: opts.keepWorkDir === true }).catch(() => {});
  }

  return {
    solverId,
    ok,
    exitCode: proc.code,
    timedOut: proc.timedOut,
    aborted: proc.aborted,
    durationMs,
    workDir,
    netlistPath: actualNetlist,
    rawPath: rawExists && rawPath !== null ? rawPath : null,
    rawStatus,
    logPath: logExists && logPath !== null ? logPath : null,
    solverArgs: args,
    ...(spiceinitIgnored !== undefined ? { spiceinitIgnored } : {}),
    ...(controlRewritten !== undefined ? { controlRewritten } : {}),
    stdout: proc.stdout,
    stderr,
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

async function statOrNull(p: string) {
  try {
    return await stat(p);
  } catch {
    return null;
  }
}
