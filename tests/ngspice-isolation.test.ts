import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SpiceHappyConfig } from '../src/config.js';
import { readRunManifest } from '../src/core/sim/manifest.js';
import { runNetlist, type RunResult } from '../src/core/sim/run.js';
import { runResultToSummary } from '../src/core/validate/run-compare.js';
import { SOLVERS } from '../src/solvers/registry.js';

const tmpDirs: string[] = [];
async function makeTmp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

const ngspiceInfo = await SOLVERS.ngspice.detect({} as SpiceHappyConfig);
const maybeRealNgspice = ngspiceInfo.available && ngspiceInfo.exePath ? describe : describe.skip;

describe('runResultToSummary 诊断码（RAW_MISSING / RAW_EMPTY）', () => {
  it('缺少 raw 文件时返回 RAW_MISSING', async () => {
    const fake: RunResult = {
      solverId: 'ngspice',
      ok: true,
      exitCode: 0,
      timedOut: false,
      durationMs: 10,
      workDir: os.tmpdir(),
      netlistPath: 'a.cir',
      rawPath: null,
      rawStatus: 'missing',
      logPath: null,
      stdout: '',
      stderr: '',
      deps: [],
    };
    const s = await runResultToSummary('ngspice', fake);
    expect(s.ok).toBe(false);
    expect(s.errorCode).toBe('RAW_MISSING');
    expect(s.error).toMatch(/RAW_MISSING/);
  });

  it('0 字节 raw 文件返回 RAW_EMPTY', async () => {
    const dir = await makeTmp('sh-raw-empty-');
    const rawPath = path.join(dir, 'empty.raw');
    await writeFile(rawPath, '', 'utf8');
    const fake: RunResult = {
      solverId: 'ngspice',
      ok: true,
      exitCode: 0,
      timedOut: false,
      durationMs: 10,
      workDir: dir,
      netlistPath: path.join(dir, 'a.cir'),
      rawPath,
      rawStatus: 'empty',
      logPath: null,
      stdout: '',
      stderr: '',
      deps: [],
    };
    const s = await runResultToSummary('ngspice', fake);
    expect(s.ok).toBe(false);
    expect(s.errorCode).toBe('RAW_EMPTY');
    expect(s.error).toMatch(/RAW_EMPTY/);
  });
});

maybeRealNgspice('ngspice -n 环境隔离与透传元数据（真实 ngspice）', () => {
  it('默认传 -n 屏蔽本机 ~/.spiceinit，且 manifest / RunResult 暴露 solverArgs/spiceinitIgnored/controlRewritten', async () => {
    const dir = await makeTmp('sh-ng-iso-');
    const net = path.join(dir, 'rc.cir');
    await writeFile(
      net,
      ['* rc test', 'V1 in 0 5', 'R1 in out 1k', 'R2 out 0 1k', '.op', '.end', ''].join('\n'),
      'utf8',
    );
    const r = await runNetlist('ngspice', ngspiceInfo.exePath!, net, { workDir: dir, timeoutMs: 30_000 });
    expect(r.ok).toBe(true);
    expect(r.spiceinitIgnored).toBe(true);
    expect(r.controlRewritten).toBe(false);
    expect(r.solverArgs?.[0]).toBe('-n');
    expect(r.rawStatus).toBe('ok');

    const logText = await readFile(r.logPath!, 'utf8');
    expect(logText).toMatch(/No compatibility mode selected/i);

    const manifest = await readRunManifest(dir);
    expect(manifest.spiceinitIgnored).toBe(true);
    expect(manifest.controlRewritten).toBe(false);
    expect(manifest.solverArgs).toEqual(r.solverArgs);
  }, 30_000);

  it('ngspiceCompat="hs" 通过 -D ngbehavior=hs 显式注入 HSPICE 兼容，同时保留 -n 隔离', async () => {
    const dir = await makeTmp('sh-ng-hs-');
    const net = path.join(dir, 'hs.cir');
    await writeFile(
      net,
      ['* hs test', 'V1 in 0 5', 'R1 in out 1k', 'R2 out 0 1k', '.op', '.end', ''].join('\n'),
      'utf8',
    );
    const r = await runNetlist('ngspice', ngspiceInfo.exePath!, net, {
      workDir: dir,
      timeoutMs: 30_000,
      ngspiceCompat: 'hs',
    });
    expect(r.ok).toBe(true);
    expect(r.spiceinitIgnored).toBe(true);
    expect(r.solverArgs).toContain('-n');
    expect(r.solverArgs).toContain('-D');
    expect(r.solverArgs).toContain('ngbehavior=hs');

    const logText = await readFile(r.logPath!, 'utf8');
    expect(logText).toMatch(/Compatibility modes selected:\s*hs/i);
  }, 30_000);

  it('含 .meas 时 controlRewritten=true 且 manifest 准确记录', async () => {
    const dir = await makeTmp('sh-ng-meas-');
    const net = path.join(dir, 'meas.cir');
    await writeFile(
      net,
      [
        '* meas test',
        'V1 in 0 PULSE(0 1 0 1n 1n 1m 2m)',
        'R1 in out 1k',
        'C1 out 0 1u',
        '.tran 10u 1m',
        '.meas tran vfinal FIND v(out) AT=1m',
        '.end',
        '',
      ].join('\n'),
      'utf8',
    );
    const r = await runNetlist('ngspice', ngspiceInfo.exePath!, net, { workDir: dir, timeoutMs: 30_000 });
    expect(r.ok).toBe(true);
    expect(r.spiceinitIgnored).toBe(true);
    expect(r.controlRewritten).toBe(true);
    expect(r.solverArgs).toContain('-n');

    const manifest = await readRunManifest(dir);
    expect(manifest.controlRewritten).toBe(true);
    expect(manifest.spiceinitIgnored).toBe(true);
  }, 30_000);
});
