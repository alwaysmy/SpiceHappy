import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { SolverId } from './solvers/types.js';

/**
 * Configuration resolution order (first hit wins):
 *   1. explicit config file passed by the caller
 *   2. SPICEHAPPY_CONFIG env var
 *   3. ./spicehappy.json in the current working directory
 *   4. built-in auto-detection (env var per solver, then well-known install paths,
 *      then PATH)
 */

export interface SolverConfig {
  /** Explicit executable path. */
  exe?: string;
  /** Set false to exclude this backend from `all` and from doctor's requirements. */
  enabled?: boolean;
}

/**
 * 解密提供者（不是仿真后端）。
 * TINA-TI 的唯一作用是从其加密库中取得明文模型；它无法被程序化驱动仿真
 * （见 docs/tina-research.md），因此与 solvers 分开配置。
 */
export interface DecryptConfig {
  tina?: {
    /** tina.exe 路径 */
    exe?: string;
    /** TINA 安装目录（用于定位 SPICELIB 加密库）；给目录时 exe 自动推导 */
    installDir?: string;
    /** Frida venv 的 python.exe（解密 hook 的运行环境） */
    fridaPython?: string;
  };
}

export interface SpiceHappyConfig {
  solvers?: Partial<Record<SolverId, SolverConfig>>;
  /** 解密提供者配置（TINA-TI + spice-crypt） */
  decrypt?: DecryptConfig;
  /** Path to the spice-crypt working copy (for LTspice/PSpice model decryption). */
  spiceCryptDir?: string;
  /**
   * 解密产物输出目录（默认为工作目录下 decrypted-tina/）。
   * 模型不随工具分发——解密产物、下载的厂商模型都留在本地并按需配置。
   */
  decryptedDir?: string;
  /**
   * 模型搜索目录（可选，仅用于提示/给用户参考；仿真网表本身自带 .include/.LIB 路径，
   * 工具不接管模型解析）。用户模型量大时建议用 Everything 等工具检索。
   */
  modelDirs?: string[];
  /**
   * 通用 Python 3 解释器（bundled 离线工具用，如 `models convert` 调用的
   * `tools/tina-private-convert/`）。Frida hook 专用解释器见 `decrypt.tina.fridaPython`。
   * 解析顺序：本字段 > env `SPICEHAPPY_PYTHON` > PATH（python/python3）。
   */
  python?: string;
  /**
   * 仿真工作区根目录（默认按网表项目解析到 `<project>/.spicehappy/workspace`，
   * 找不到项目时落到 `%LOCALAPPDATA%/SpiceHappy/workspace`）。不再使用系统 %TEMP%。
   */
  workspaceDir?: string;
}

/** 路径来源标注，doctor 用它告诉用户"这个路径是怎么来的"。 */
export type PathSource = 'config' | 'env' | 'bundled' | 'known-path' | 'path-lookup' | 'missing';

export interface ResolvedPath {
  path: string | null;
  source: PathSource;
  /** 缺失时的获取/修复指引 */
  hint?: string;
}

/** A solver is enabled unless its config explicitly says `enabled: false`. */
export function isSolverEnabled(id: SolverId, config?: SpiceHappyConfig): boolean {
  return config?.solvers?.[id]?.enabled !== false;
}

const CONFIG_FILENAMES = ['spicehappy.json', '.spicehappy.json'];

export async function loadConfig(explicitPath?: string): Promise<SpiceHappyConfig> {
  const candidates: string[] = [];
  if (explicitPath) candidates.push(explicitPath);
  if (process.env['SPICEHAPPY_CONFIG']) candidates.push(process.env['SPICEHAPPY_CONFIG']);
  for (const name of CONFIG_FILENAMES) {
    candidates.push(path.resolve(process.cwd(), name));
  }
  for (const file of candidates) {
    if (existsSync(file)) {
      try {
        const raw = await readFile(file, 'utf8');
        return JSON.parse(raw) as SpiceHappyConfig;
      } catch (err) {
        throw new Error(`Failed to parse config file ${file}: ${(err as Error).message}`);
      }
    }
  }
  return {};
}

/** Directory containing the SpiceHappy package itself (for bundled tools like ngspice). */
export function packageRoot(): string {
  // dist/config.js -> ..   |   src/config.ts -> ..
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

function firstExisting(paths: string[]): string | null {
  for (const p of paths) {
    if (p && existsSync(p)) return p;
  }
  return null;
}

function findOnPath(exeNames: string[]): string | null {
  // process.env.PATH can be a string[] when the parent shell passes both PATH and
  // Path (Git Bash -> npm on Windows); Node surfaces duplicate env keys as arrays.
  const rawPath = process.env['PATH'] as string | string[] | undefined;
  const pathStr = Array.isArray(rawPath) ? rawPath.join(path.delimiter) : (rawPath ?? '');
  for (const dir of pathStr.split(path.delimiter)) {
    if (!dir) continue;
    for (const exe of exeNames) {
      const candidate = path.join(dir, exe);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

const localAppData = process.env['LOCALAPPDATA'] ?? '';

/**
 * Well-known executable locations per solver. All are Windows paths; the
 * array order is the detection priority.
 */
const KNOWN_PATHS: Record<SolverId, string[]> = {
  ltspice: [
    process.env['SPICEHAPPY_LTSPICE'] ?? '',
    path.join(localAppData, 'Programs', 'ADI', 'LTspice', 'LTspice.exe'),
    'C:\\Program Files\\ADI\\LTspice\\LTspice.exe',
    'C:\\Program Files\\LTC\\LTspiceXVII\\XVIIx64.exe',
    'C:\\Program Files\\LTC\\LTspiceIV\\LTspiceIV.exe',
  ],
  ngspice: [
    process.env['SPICEHAPPY_NGSPICE'] ?? '',
    path.join(packageRoot(), 'tools', 'ngspice', 'Spice64', 'bin', 'ngspice_con.exe'),
    path.join(packageRoot(), 'tools', 'ngspice', 'bin', 'ngspice_con.exe'),
  ],
  qspice: [
    process.env['SPICEHAPPY_QSPICE'] ?? '',
    'C:\\Program Files\\QSPICE\\QSPICE64.exe',
    'C:\\Program Files\\QSPICE\\bin\\QSPICE64.exe',
  ],
};

const PATH_LOOKUPS: Partial<Record<SolverId, string[]>> = {
  ngspice: ['ngspice_con.exe', 'ngspice.exe'],
  qspice: ['QSPICE64.exe'],
  ltspice: ['LTspice.exe', 'XVIIx64.exe'],
};

/** 每个求解器的获取指引（缺失时展示给用户）。 */
export const SOLVER_HINTS: Record<SolverId, string> = {
  ltspice: 'install from https://www.analog.com/en/resources/design-tools-and-calculators/ltspice-simulator.html (free; ADI proprietary — not bundleable)',
  ngspice: 'bundled with SpiceHappy (tools/ngspice) — if missing, re-clone or extract the official package into tools/ngspice/Spice64/',
  qspice: 'install from https://p.qorvo.com/qspice (free; email registration)',
};

/**
 * 解析求解器可执行文件，并标注来源。
 * 优先级：config > env > bundled（项目内 tools/）> 已知安装路径 > PATH。
 */
export function resolveSolverExeDetailed(id: SolverId, config?: SpiceHappyConfig): ResolvedPath {
  const configured = config?.solvers?.[id]?.exe;
  if (configured) {
    return existsSync(configured)
      ? { path: configured, source: 'config' }
      : { path: null, source: 'config', hint: `configured path does not exist: ${configured}` };
  }
  const envExe = process.env[`SPICEHAPPY_${id.toUpperCase()}`];
  if (envExe) {
    return existsSync(envExe)
      ? { path: envExe, source: 'env' }
      : { path: null, source: 'env', hint: `env SPICEHAPPY_${id.toUpperCase()} points to a missing file: ${envExe}` };
  }
  // bundled（仅 ngspice 会有；其它求解器的已知路径列表是"安装探测"，不算 bundled）
  const bundled = BUNDLED_PATHS[id] ?? [];
  const bundledHit = firstExisting(bundled);
  if (bundledHit) return { path: bundledHit, source: 'bundled' };
  const knownHit = firstExisting(KNOWN_PATHS[id]);
  if (knownHit) return { path: knownHit, source: 'known-path' };
  const pathHit = findOnPath(PATH_LOOKUPS[id] ?? []);
  if (pathHit) return { path: pathHit, source: 'path-lookup' };
  return { path: null, source: 'missing', hint: SOLVER_HINTS[id] };
}

/** 项目内自带的求解器（可离线、零安装）。目前仅 ngspice（BSD 许可）。 */
const BUNDLED_PATHS: Partial<Record<SolverId, string[]>> = {
  ngspice: [
    path.join(packageRoot(), 'tools', 'ngspice', 'Spice64', 'bin', 'ngspice_con.exe'),
    path.join(packageRoot(), 'tools', 'ngspice', 'bin', 'ngspice_con.exe'),
  ],
};

export function resolveSolverExe(id: SolverId, config?: SpiceHappyConfig): string | null {
  return resolveSolverExeDetailed(id, config).path;
}

/** spice-crypt checkout used for decrypting LTspice/PSpice-encrypted models. */
export function resolveSpiceCryptDirDetailed(config?: SpiceHappyConfig): ResolvedPath {
  const configured = config?.spiceCryptDir;
  if (configured) {
    return isSpiceCryptDir(configured)
      ? { path: configured, source: 'config' }
      : { path: null, source: 'config', hint: `configured spiceCryptDir is not a spice-crypt checkout: ${configured}` };
  }
  const envDir = process.env['SPICEHAPPY_SPICE_CRYPT'];
  if (envDir) {
    return isSpiceCryptDir(envDir)
      ? { path: envDir, source: 'env' }
      : { path: null, source: 'env', hint: `env SPICEHAPPY_SPICE_CRYPT is not a checkout: ${envDir}` };
  }
  const bundled = path.join(packageRoot(), 'spice-crypt');
  if (isSpiceCryptDir(bundled)) return { path: bundled, source: 'bundled' };
  return {
    path: null,
    source: 'missing',
    hint: 'bundled spice-crypt checkout missing — re-clone the repo, or set spiceCryptDir / SPICEHAPPY_SPICE_CRYPT',
  };
}

export function resolveSpiceCryptDir(config?: SpiceHappyConfig): string | null {
  return resolveSpiceCryptDirDetailed(config).path;
}

function isSpiceCryptDir(dir: string): boolean {
  return existsSync(path.join(dir, 'pyproject.toml'));
}

/* ------------------------------------------------------------------ *
 * TINA-TI 解密提供者（不是仿真求解器）
 * ------------------------------------------------------------------ */

const KNOWN_TINA_PATHS = [
  'C:\\Program Files (x86)\\DesignSoft\\Tina 9 - TI\\tina.exe',
  'C:\\Program Files\\DesignSoft\\Tina 9 - TI\\tina.exe',
  'D:\\Program Files (x86)\\DesignSoft\\Tina 9 - TI\\tina.exe',
  'D:\\Program Files\\DesignSoft\\Tina 9 - TI\\tina.exe',
];

const TINA_HINT =
  'install TINA-TI from https://www.ti.com/tool/TINA-TI (free; TI/DesignSoft proprietary — not bundleable). ' +
  'TINA-TI is only needed to decrypt its encrypted model libraries; simulation backends do not require it.';

/** tina.exe 解析：config(exe|installDir) > env > 已知安装路径 > PATH。 */
export function resolveTinaExeDetailed(config?: SpiceHappyConfig): ResolvedPath {
  const tina = config?.decrypt?.tina;
  if (tina?.exe) {
    return existsSync(tina.exe)
      ? { path: tina.exe, source: 'config' }
      : { path: null, source: 'config', hint: `configured tina exe does not exist: ${tina.exe}` };
  }
  if (tina?.installDir) {
    const p = path.join(tina.installDir, 'tina.exe');
    return existsSync(p)
      ? { path: p, source: 'config' }
      : { path: null, source: 'config', hint: `configured tina installDir has no tina.exe: ${tina.installDir}` };
  }
  const envExe = process.env['SPICEHAPPY_TINA'];
  if (envExe) {
    return existsSync(envExe)
      ? { path: envExe, source: 'env' }
      : { path: null, source: 'env', hint: `env SPICEHAPPY_TINA points to a missing file: ${envExe}` };
  }
  const known = firstExisting(KNOWN_TINA_PATHS);
  if (known) return { path: known, source: 'known-path' };
  const pathHit = findOnPath(['tina.exe']);
  if (pathHit) return { path: pathHit, source: 'path-lookup' };
  return { path: null, source: 'missing', hint: TINA_HINT };
}

export function resolveTinaExe(config?: SpiceHappyConfig): string | null {
  return resolveTinaExeDetailed(config).path;
}

/** TINA 安装目录（用于定位 SPICELIB 加密库）。 */
export function resolveTinaInstallDir(config?: SpiceHappyConfig): ResolvedPath {
  const exe = resolveTinaExeDetailed(config);
  if (!exe.path) return exe;
  return { path: path.dirname(exe.path), source: exe.source };
}

/**
 * Frida venv 的 python.exe（tina-decrypt 的 hook 运行环境）。
 * 优先级：config > env > 项目内 .venv-frida > 错误提示。
 * 注意：不再回退到 %TEMP%（临时目录会被清理，环境会静默失效）。
 */
export function resolveFridaPythonDetailed(config?: SpiceHappyConfig): ResolvedPath {
  const configured = config?.decrypt?.tina?.fridaPython;
  if (configured) {
    return existsSync(configured)
      ? { path: configured, source: 'config' }
      : { path: null, source: 'config', hint: `configured fridaPython does not exist: ${configured}` };
  }
  const envPy = process.env['SPICEHAPPY_FRIDA_PY'];
  if (envPy) {
    return existsSync(envPy)
      ? { path: envPy, source: 'env' }
      : { path: null, source: 'env', hint: `env SPICEHAPPY_FRIDA_PY points to a missing file: ${envPy}` };
  }
  const bundled = path.join(packageRoot(), '.venv-frida', 'Scripts', 'python.exe');
  if (existsSync(bundled)) return { path: bundled, source: 'bundled' };
  return {
    path: null,
    source: 'missing',
    hint: 'run `spicehappy setup` to create the Frida environment (needs uv), or set decrypt.tina.fridaPython / SPICEHAPPY_FRIDA_PY',
  };
}

export function resolveFridaPython(config?: SpiceHappyConfig): string | null {
  return resolveFridaPythonDetailed(config).path;
}

/**
 * 解密产物输出目录解析：config > env > 默认（cwd/decrypted-tina）。
 * 模型不随工具分发；产物留在本地，路径可配置。
 */
export function resolveDecryptedDir(config?: SpiceHappyConfig): ResolvedPath {
  if (config?.decryptedDir) return { path: path.resolve(config.decryptedDir), source: 'config' };
  const envDir = process.env['SPICEHAPPY_DECRYPTED_DIR'];
  if (envDir) return { path: path.resolve(envDir), source: 'env' };
  return { path: path.resolve(process.cwd(), 'decrypted-tina'), source: 'bundled' };
}

/**
 * 通用 Python 3 解释器（bundled 离线工具用，如 `models convert`）。
 * 优先级：config.python > env `SPICEHAPPY_PYTHON` > PATH（python/python3）。
 * 与 Frida 专用解释器（`resolveFridaPythonDetailed`）分开：后者只在 tina-decrypt 的
 * hook 路径使用，不应把 Frida venv 的 Python 误当通用解释器。
 */
export function resolvePythonDetailed(config?: SpiceHappyConfig): ResolvedPath {
  const configured = config?.python;
  if (configured) {
    return existsSync(configured)
      ? { path: configured, source: 'config' }
      : { path: null, source: 'config', hint: `configured python does not exist: ${configured}` };
  }
  const envPy = process.env['SPICEHAPPY_PYTHON'];
  if (envPy) {
    return existsSync(envPy)
      ? { path: envPy, source: 'env' }
      : { path: null, source: 'env', hint: `env SPICEHAPPY_PYTHON points to a missing file: ${envPy}` };
  }
  const found = findOnPath(['python.exe', 'python3.exe', 'python', 'python3']);
  if (found) return { path: found, source: 'path-lookup' };
  return {
    path: null,
    source: 'missing',
    hint: 'install Python 3 (python on PATH), or set config `python` / env SPICEHAPPY_PYTHON',
  };
}

export function resolvePython(config?: SpiceHappyConfig): string | null {
  return resolvePythonDetailed(config).path;
}
