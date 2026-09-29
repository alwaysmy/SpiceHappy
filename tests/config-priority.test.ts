import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveSolverExeDetailed } from '../src/config.js';

/**
 * 路径解析优先级（用户要求：ngspice 默认用内置，配置可覆盖为用户路径）：
 *   config(spicehappy.json) > env(SPICEHAPPY_*) > bundled(项目内 tools/) > known-path > PATH
 */

const ENV_KEY = 'SPICEHAPPY_NGSPICE';

afterEach(() => {
  delete process.env[ENV_KEY];
});

describe('ngspice path resolution priority', () => {
  it('defaults to the bundled copy when nothing is configured', () => {
    delete process.env[ENV_KEY];
    const r = resolveSolverExeDetailed('ngspice', {});
    expect(r.path).not.toBeNull();
    expect(r.source).toBe('bundled');
    expect(r.path!.toLowerCase()).toContain('tools');
    expect(r.path!.toLowerCase()).toContain('ngspice');
  });

  it('config override wins over bundled (user-supplied path)', () => {
    // 造一个假的 exe 文件充当"用户自己的 ngspice"
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sh-ng-'));
    const fake = path.join(dir, 'ngspice_con.exe');
    writeFileSync(fake, '');
    const r = resolveSolverExeDetailed('ngspice', { solvers: { ngspice: { exe: fake } } });
    expect(r.source).toBe('config');
    expect(r.path).toBe(fake);
  });

  it('env override wins over bundled when no config given', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sh-ng-'));
    const fake = path.join(dir, 'ngspice_con.exe');
    writeFileSync(fake, '');
    process.env[ENV_KEY] = fake;
    const r = resolveSolverExeDetailed('ngspice', {});
    expect(r.source).toBe('env');
    expect(r.path).toBe(fake);
  });

  it('config wins over env (config is the most explicit)', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sh-ng-'));
    const fromEnv = path.join(dir, 'env-ngspice_con.exe');
    const fromCfg = path.join(dir, 'cfg-ngspice_con.exe');
    writeFileSync(fromEnv, '');
    writeFileSync(fromCfg, '');
    process.env[ENV_KEY] = fromEnv;
    const r = resolveSolverExeDetailed('ngspice', { solvers: { ngspice: { exe: fromCfg } } });
    expect(r.source).toBe('config');
    expect(r.path).toBe(fromCfg);
  });

  it('a broken configured path reports the problem instead of silently falling back', () => {
    const r = resolveSolverExeDetailed('ngspice', { solvers: { ngspice: { exe: 'C:/does/not/exist/ngspice_con.exe' } } });
    expect(r.path).toBeNull();
    expect(r.source).toBe('config');
    expect(r.hint).toContain('does not exist');
  });

  it('deep-frozen behavior documented: bundled only applies to ngspice (BSD)', () => {
    // ltspice/qspice 是专有软件不可内置——其解析结果永远不该是 bundled
    for (const id of ['ltspice', 'qspice'] as const) {
      const r = resolveSolverExeDetailed(id, {});
      if (r.path) expect(r.source).not.toBe('bundled');
    }
    expect(existsSync('tools/ngspice')).toBe(true);
  });
});
