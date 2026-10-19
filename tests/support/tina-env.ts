/**
 * 测试用 TINA 安装路径解析（可移植）。
 *
 * 优先级：
 *   1. `SPICEHAPPY_TINA`     —— tina.exe 路径，同时也接受安装目录本身
 *   2. `SPICEHAPPY_TINA_DIR` —— 安装目录
 *   3. `src/config.ts` 的生产解析链（env 之外：`KNOWN_TINA_PATHS` 的 C:/D: 常见安装位置）
 *
 * 找不到返回 null；调用方用 `it.skipIf(!path)` 在无 TINA 的机器（CI）上自动 skip，
 * 而不是把某个硬编码的 C: 路径当作唯一事实来源。
 */
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { resolveTinaInstallDir as resolveTinaInstallDirFromConfig } from '../../src/config.js';

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** 返回 TINA 安装目录；本机没有安装时返回 null。 */
export function resolveTinaInstallDir(): string | null {
  // 1. SPICEHAPPY_TINA：exe 路径（生产语义）或目录都接受
  const envTina = process.env['SPICEHAPPY_TINA'];
  if (envTina) {
    if (isDirectory(envTina)) return envTina;
    if (isFile(envTina)) return path.dirname(envTina);
  }
  // 2. SPICEHAPPY_TINA_DIR：目录型 env（config.ts 不认这个变量）
  const envDir = process.env['SPICEHAPPY_TINA_DIR'];
  if (envDir && isDirectory(envDir)) return envDir;
  // 3. 生产解析链：KNOWN_TINA_PATHS 覆盖 C:/D: 的常见安装位置
  const known = resolveTinaInstallDirFromConfig({}).path;
  if (known && existsSync(path.join(known, 'tina.exe'))) return known;
  return null;
}

/** 拼接 TINA 安装目录下的路径；安装目录或目标不存在时返回 null。 */
export function tinaPath(...segments: string[]): string | null {
  const dir = resolveTinaInstallDir();
  if (!dir) return null;
  const p = path.join(dir, ...segments);
  return existsSync(p) ? p : null;
}

/** TINA 自带 EXAMPLES 下的文件路径；不存在时返回 null。 */
export function tinaExample(...segments: string[]): string | null {
  return tinaPath('EXAMPLES', ...segments);
}
