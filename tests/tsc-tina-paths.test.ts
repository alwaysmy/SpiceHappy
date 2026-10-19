/**
 * TINA 安装路径探测回归（audit §6 P1-4 / P2-8）。
 *
 *  - env 覆盖（SPICEHAPPY_TINA / SPICEHAPPY_TINA_DIR）在任何机器上都能测；
 *  - `src/config.ts` 的 KNOWN_TINA_PATHS 必须覆盖 D: 盘安装（有 TINA 的机器上验证）；
 *  - 测试 helper 从探测到的安装目录解析真实 EXAMPLES 样例（有 TINA 的机器上验证）。
 */
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  resolveTinaExeDetailed,
  resolveTinaInstallDir as resolveTinaInstallDirFromConfig,
} from '../src/config.js';
import { resolveTinaInstallDir, tinaExample } from './support/tina-env.js';

const ENV_TINA = 'SPICEHAPPY_TINA';
const ENV_TINA_DIR = 'SPICEHAPPY_TINA_DIR';

afterEach(() => {
  delete process.env[ENV_TINA];
  delete process.env[ENV_TINA_DIR];
});

function fakeInstall(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sh-tina-'));
  writeFileSync(path.join(dir, 'tina.exe'), '');
  return dir;
}

describe('TINA 安装探测：环境变量优先', () => {
  it('SPICEHAPPY_TINA 指向 tina.exe：config 解析为 env，安装目录为父目录', () => {
    const dir = fakeInstall();
    process.env[ENV_TINA] = path.join(dir, 'tina.exe');
    const r = resolveTinaExeDetailed({});
    expect(r.source).toBe('env');
    expect(r.path).toBe(path.join(dir, 'tina.exe'));
    expect(resolveTinaInstallDirFromConfig({}).path).toBe(dir);
  });

  it('测试 helper 接受目录型 SPICEHAPPY_TINA 与 SPICEHAPPY_TINA_DIR', () => {
    const dir = fakeInstall();
    process.env[ENV_TINA] = dir;
    expect(resolveTinaInstallDir()).toBe(dir);

    delete process.env[ENV_TINA];
    process.env[ENV_TINA_DIR] = dir;
    expect(resolveTinaInstallDir()).toBe(dir);
    // 假安装目录没有 EXAMPLES：样例解析返回 null（测试据此 skip，而不是拼出假路径）
    expect(tinaExample('Precision', 'Precise Active Voltage Divider.TSC')).toBeNull();
  });

  it('env 指向不存在的路径时明确报错，不静默回退到其它安装', () => {
    process.env[ENV_TINA] = path.join(os.tmpdir(), 'no-such-tina-dir', 'tina.exe');
    const r = resolveTinaExeDetailed({});
    expect(r.path).toBeNull();
    expect(r.source).toBe('env');
    expect(r.hint).toContain('missing file');
  });
});

const CONFIG_INSTALL = resolveTinaInstallDirFromConfig({}).path;
const EXAMPLE = tinaExample('Precision', 'Precise Active Voltage Divider.TSC');

describe('TINA 安装探测：known-path（本机有安装时运行）', () => {
  it.skipIf(!CONFIG_INSTALL)('生产 config 探测到本机安装（KNOWN_TINA_PATHS 含 D: 盘）', () => {
    const r = resolveTinaExeDetailed({});
    expect(r.source).toBe('known-path');
    expect(r.path).not.toBeNull();
    expect(existsSync(path.join(CONFIG_INSTALL!, 'tina.exe'))).toBe(true);
    expect(r.path!.toLowerCase()).toBe(path.join(CONFIG_INSTALL!, 'tina.exe').toLowerCase());
  });

  it.skipIf(!EXAMPLE)('测试 helper 从探测到的安装解析出真实 EXAMPLES 样例', () => {
    expect(EXAMPLE!.toLowerCase()).toContain('examples');
    expect(existsSync(EXAMPLE!)).toBe(true);
  });
});
