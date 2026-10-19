import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 读取仓库根 `package.json` 的 version 作为唯一版本来源。
 *
 * 编译产物位置：`dist/version.js`（`here = dist`）与源码位置：`src/version.ts`
 * （`here = src`）都只差一级到仓库根，因此统一用 `..` 解析。
 * 读取失败不阻断命令（返回 '0.0.0'），避免打包环境异常时 CLI/MCP 直接崩溃。
 */
export function packageVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const root = path.resolve(here, '..');
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}
