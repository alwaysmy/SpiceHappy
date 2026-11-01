import { appendFile, copyFile, mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { access } from 'node:fs/promises';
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
  /** 中止信号：触发即与超时同路径杀进程树并标记 aborted（审计 §5.3）。 */
  signal?: AbortSignal;
  /** true = 保留默认 workspace 运行目录（不登记自动清理，并写入 .keep 标记）。 */
  keepWorkDir?: boolean;
  extraArgs?: string[];
  /**
   * 相对 .include/.lib 依赖的解析根，默认网表所在目录。注入网表不在原输入目录时
   * （如 sweep 的 *__sweep.cir / 外部展开的实例化网表）传原网表目录，依赖仍按
   * 原目录解析并随行复制进 workDir，保持相对路径（审计 §5.5 隔离的配套）。
   */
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
  signal?: AbortSignal,
): Promise<SpawnOutcome> {
  return spawnBounded(exe, args, cwd, timeoutMs, signal);
}

const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * 收集网表引用的相对 .include/.lib 依赖（BFS，含一层嵌套），随网表复制进 workDir，
 * 保持相对路径不变——求解器以 workDir 为 cwd，没有随行的依赖会直接丢失（审计 §5.1）。
 * 绝对路径或解析不到的引用原样保留（交由求解器报错，不静默改写）。
 * rootDir：首层（网表本体）相对引用的解析根，默认网表所在目录；注入网表不在原
 * 输入目录时由调用方传入原目录（审计 §5.5）。嵌套 include 仍相对引用者所在目录。
 */
async function collectIncludeDeps(netlistPath: string, rootDir?: string, maxFiles = 32): Promise<string[]> {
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
      const m = /^\s*\.(?:include|lib)\s+(.+)$/i.exec(line);
      if (!m) continue;
      const ref = m[1]!.trim().replace(/^["']|["']$/g, '');
      if (!ref || path.isAbsolute(ref)) continue;
      const depPath = path.resolve(dir, ref);
      const key = depPath.toLowerCase();
      if (seen.has(key)) continue;
      if (!(await exists(depPath))) continue;
      seen.add(key);
      deps.push(depPath);
      queue.push({ file: depPath, dir: path.dirname(depPath) }); // 支持嵌套 include
    }
  }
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
  const created = opts.workDir === undefined
    ? await createWorkspaceRunDir(solverId, {
        ...(opts.workspace !== undefined ? { explicit: opts.workspace } : {}),
        netlistPath,
      })
    : null;
  const workDir = opts.workDir ?? created!.dir;
  // 生命周期（审计 §5.5）：默认目录位于 workspace/runs 下，只有工具自建的运行目录
  // 登记自动清理；调用方指定的 workDir 一律不登记（调用方拥有），--keep 不登记。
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
    // 复制失败时 runNetlist 尚未返回，调用方无法 cleanup；这里必须清掉刚建的
    // workspace 目录，避免留下空目录（真实 PGIA 网表 ENOENT 已复现）。
    if (created !== null) {
      await finalizeWorkspaceRun(workDir).catch(() => {});
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
    throw err;
  }

  // 依赖随行（审计 §5.1）：相对 .include/.lib 复制进 workDir，保持相对路径。
  // 解析根 includeRoot 默认网表所在目录；注入网表（sweep）传原输入目录。
  // 网表已在本目录且解析根未外置时无需复制（避免自复制）。
  const deps: string[] = [];
  const srcRoot = path.dirname(path.resolve(netlistPath));
  const includeRoot = opts.includeRoot !== undefined ? path.resolve(opts.includeRoot) : srcRoot;
  const selfInPlace = path.resolve(destNetlist) === path.resolve(netlistPath);
  if (!selfInPlace || includeRoot !== srcRoot) {
    for (const dep of await collectIncludeDeps(netlistPath, includeRoot)) {
      const rel = path.relative(includeRoot, dep);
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
  let hasMeas = false;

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
      // QSPICE 的 .meas 不由 QSPICE64 内核执行（只嵌入 qraw 作 plot suggestion）——
      // 真正测量由同目录 QPOST.exe 后处理完成（QSPICE.chm "Measure Statements"，
      // 2026-10-09 实测）。仿真成功且网表含 .meas 时追加 QPOST 步骤，输出并入 log，
      // sweep 的 parseQspiceMeasLog 从同一 log 读取。QPOST 缺失/失败不判仿真失败
      // ——测量缺失走 no-measures 可见路径。
      const srcText = await readFile(destNetlist, 'utf8');
      hasMeas = /^\s*\.meas/im.test(srcText);
      break;
    }
  }

  // 产物归属本次调用（审计 §5.2）：复用 workDir 时先清掉上一次的同名 raw/log，
  // 否则求解器失败也会把旧文件当成"本次结果"读出来。stale manifest 同理
  // （不清会被 readRunManifest 当成本次运行的记录）。
  for (const stale of [rawPath, logPath, path.join(workDir, RUN_MANIFEST_FILE)]) {
    if (stale && (await exists(stale))) await unlink(stale).catch(() => rm(stale, { force: true }));
  }

  const started = Date.now();
  const proc = await spawnWithTimeout(exePath, args, workDir, timeoutMs, opts.signal);
  let durationMs = Date.now() - started;

  // QSPICE 两步链路（QSPICE64 → QPOST）：把 .meas 结果并入 log。
  // QPOST 语法：`QPOST.exe <netlist> -r <qraw>`，网表是位置参数必须在前；
  // 测量结果默认打 console——用 stdout 捕获后追加到 log（不用 -o，它会整文件
  // 覆盖 QSPICE64 已写的仿真 log）。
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
      // QSPICE.chm 说 "printed on the console"——实测 QPOST 46 把测量结果写
      // stderr 管道（node 管道下现形；终端手动跑时 stdout/stderr 混流不可辨）。
      const measText = `${post.stdout}${post.stderr}`.trim();
      if (measText) await appendFile(logPath, `
${measText}
`, 'utf8');
      if (post.code !== 0 && post.stderr) {
        // QPOST 失败信息附到仿真输出（不影响 ok 语义——波形仍在）
        proc.stderr = `${proc.stderr}
[qspice QPOST exit=${post.code}] ${post.stderr.trim()}`.trim();
      }
    } else if (proc.stderr === '') {
      proc.stderr = '[spicehappy] QPOST.exe not found next to QSPICE64.exe — .meas results unavailable';
    }
  }

  const rawExists = rawPath !== null && (await exists(rawPath));
  const logExists = logPath !== null && (await exists(logPath));
  const ok = proc.code === 0 && !proc.timedOut && !proc.aborted;

  // run manifest（审计 §5.5）：成功/失败/超时/中止都记录。best-effort——写失败
  // 不改变本次 run 的成败语义，但要在 stderr 里可见（不静默吞）。
  let stderr = proc.stderr;
  if (proc.aborted) stderr = `${stderr}\n[spicehappy] run aborted via AbortSignal`.trim();
  try {
    const netlistBytes = await readFile(actualNetlist);
    const manifest = buildManifest({
      solverId,
      solverExe: exePath,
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
    logPath: logExists && logPath !== null ? logPath : null,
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
