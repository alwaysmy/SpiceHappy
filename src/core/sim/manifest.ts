import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SolverId } from '../../solvers/types.js';

/**
 * run manifest（审计 §5.5）：每次运行（含失败/超时/中止）在 workDir 写
 * spicehappy-run.json，给 run 一个可审计的身份——求解器、退出状态、时长、
 * 网表与产物的哈希。读取用 readRunManifest(workDir)。
 */

/** workDir 内的 run 清单文件名。 */
export const RUN_MANIFEST_FILE = 'spicehappy-run.json';

export interface ManifestArtifact {
  /** 相对 workDir 的路径（顶层产物即 basename；嵌套依赖保留相对子路径）。 */
  name: string;
  /** 字节大小。 */
  bytes: number;
  sha256: string;
}

export interface RunManifest {
  manifestVersion: 1;
  /** 运行完成时刻（ISO 8601）。 */
  createdAt: string;
  solverId: SolverId;
  /** 求解器二进制路径（身份与可复现性）。 */
  solverExe: string;
  /** 传给求解器的完整参数列表。 */
  solverArgs?: string[];
  /** ngspice 是否通过 -n 屏蔽了本机 ~/.spiceinit。 */
  spiceinitIgnored?: boolean;
  /** ngspice 是否因 .meas 触发了 .control 控制流改写。 */
  controlRewritten?: boolean;
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  /** AbortSignal 在本次运行中触发。 */
  aborted?: boolean;
  durationMs: number;
  /** 实际交给求解器的网表（ngspice 控制流改写后为 *__ngmeas 文件）。 */
  netlist: { name: string; sha256: string };
  raw: ManifestArtifact | null;
  log: ManifestArtifact | null;
  deps: ManifestArtifact[];
}

export interface BuildManifestInput {
  solverId: SolverId;
  solverExe: string;
  solverArgs?: string[];
  spiceinitIgnored?: boolean;
  controlRewritten?: boolean;
  netlist: { name: string; sha256: string };
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  aborted?: boolean;
  durationMs: number;
  raw: ManifestArtifact | null;
  log: ManifestArtifact | null;
  deps: ManifestArtifact[];
  /** 测试注入用；默认当前时间。 */
  createdAt?: string;
}

/** 组装 manifest（纯函数，无 IO）。 */
export function buildManifest(input: BuildManifestInput): RunManifest {
  return {
    manifestVersion: 1,
    createdAt: input.createdAt ?? new Date().toISOString(),
    solverId: input.solverId,
    solverExe: input.solverExe,
    ...(input.solverArgs !== undefined ? { solverArgs: input.solverArgs } : {}),
    ...(input.spiceinitIgnored !== undefined ? { spiceinitIgnored: input.spiceinitIgnored } : {}),
    ...(input.controlRewritten !== undefined ? { controlRewritten: input.controlRewritten } : {}),
    ok: input.ok,
    exitCode: input.exitCode,
    timedOut: input.timedOut,
    durationMs: input.durationMs,
    netlist: input.netlist,
    raw: input.raw,
    log: input.log,
    deps: input.deps,
    ...(input.aborted !== undefined ? { aborted: input.aborted } : {}),
  };
}

/** 流式读文件并算 sha256（避免大 .raw 整文件驻留内存）；文件不可读返回 null。 */
export async function describeArtifact(
  absPath: string,
  name: string = path.basename(absPath),
): Promise<ManifestArtifact | null> {
  try {
    const st = await stat(absPath);
    const hash = createHash('sha256');
    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(absPath);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', () => resolve());
      stream.on('error', reject);
    });
    return { name, bytes: st.size, sha256: hash.digest('hex') };
  } catch {
    return null;
  }
}

/** 写 manifest 到 workDir（覆盖旧文件）。 */
export async function writeRunManifest(workDir: string, manifest: RunManifest): Promise<void> {
  await writeFile(path.join(workDir, RUN_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

/** 读取并校验 workDir 里的 manifest；缺失/损坏抛带上下文的 Error。 */
export async function readRunManifest(workDir: string): Promise<RunManifest> {
  const file = path.join(workDir, RUN_MANIFEST_FILE);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    throw new Error(`no run manifest in ${workDir} (expected ${RUN_MANIFEST_FILE})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`invalid run manifest in ${file}: ${(err as Error).message}`);
  }
  const m = parsed as Partial<RunManifest>;
  if (m.manifestVersion !== 1 || typeof m.solverId !== 'string') {
    throw new Error(`invalid run manifest in ${file}: missing manifestVersion/solverId`);
  }
  return parsed as RunManifest;
}
