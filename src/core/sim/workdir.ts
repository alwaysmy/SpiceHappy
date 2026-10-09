import { rm } from 'node:fs/promises';
import path from 'node:path';

/**
 * workDir 生命周期与所有权（审计 §5.5）。
 *
 * 规则：
 *  - 只有**本工具自建**的默认临时目录会被登记；调用方通过 RunOptions.workDir 指定的
 *    目录一律不登记——清理永远不碰调用方的目录。
 *  - keepWorkDir === true 的默认临时目录不登记（--keep 语义：保留给调用方）。
 *  - 删除不在 runNetlist 返回前发生：RunResult.rawPath/logPath 指向 workDir 内的文件，
 *    是返回契约的一部分，调用方（CLI / core 编排层 / 未来 MCP）消费完产物后调用
 *    cleanupWorkDir(result) 触发删除。
 *
 * 单独成模块而非放进 run.ts：CLI 与编排层直接从这里导入清理函数，不依赖 runner 本体
 * （测试里 mock runner 时清理语义仍可用）。
 */

const ownedTempWorkDirs = new Set<string>();

function keyOf(dir: string): string {
  // Windows 路径大小写不敏感，登记与查询用同一规范形
  return path.resolve(dir).toLowerCase();
}

/** 登记一个由本工具创建、默认应在产物消费后清理的临时目录（runSweep 等编排层自建根目录时用）。 */
export function markTempWorkDirOwned(dir: string): void {
  ownedTempWorkDirs.add(keyOf(dir));
}

/** 目录是否为本工具自建且待清理（keep 的默认目录与调用方目录都是 false）。 */
export function isOwnedTempWorkDir(dir: string): boolean {
  return ownedTempWorkDirs.has(keyOf(dir));
}

/**
 * 清理一次运行的 workDir：只删工具自建、未 keep 的临时目录。
 * 返回是否实际删除；对调用方指定 / 已 keep / 未登记的目录是 no-op（返回 false，不抛错）。
 */
export async function cleanupWorkDir(result: { workDir: string }): Promise<boolean> {
  const key = keyOf(result.workDir);
  if (!ownedTempWorkDirs.has(key)) return false;
  ownedTempWorkDirs.delete(key);
  try {
    await rm(result.workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    return true;
  } catch {
    // 删除失败（文件被占用等，Windows 常见）：重新登记，之后仍可重试
    ownedTempWorkDirs.add(key);
    return false;
  }
}
