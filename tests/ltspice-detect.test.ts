/**
 * LTspice 版本探测回归（2026-10-03 审计 §7）：
 *  - 探测必须用 `pwsh`（项目规则：PS 5.1 编码/引号坑多），不允许回退 `powershell`
 *  - 探测必须带超时（此前无 timeout，挂起的 shell 会卡死 detect）
 * 通过注入 runner 断言命令与超时参数，不起真实子进程。
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Ltspice, VERSION_PROBE_TIMEOUT_MS, type VersionProbeRunner } from '../src/solvers/ltspice.js';

let tmp: string;
let fakeExe: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'lts-detect-'));
  fakeExe = path.join(tmp, 'LTspice.exe');
  await writeFile(fakeExe, 'MZ fake pe\n', 'utf8');
});

afterEach(async () => {
  await import('node:fs/promises').then((fs) => fs.rm(tmp, { recursive: true, force: true }));
});

function mkRunner(stdout = ''): { runner: VersionProbeRunner; calls: Array<{ cmd: string; args: string[]; opts: { timeout: number } }> } {
  const calls: Array<{ cmd: string; args: string[]; opts: { timeout: number } }> = [];
  const runner: VersionProbeRunner = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { stdout, stderr: '' };
  };
  return { runner, calls };
}

const CFG = () => ({ solvers: { ltspice: { exe: fakeExe } } });

describe('LTspice.detect 版本探测（pwsh + 超时）', () => {
  it('用 pwsh -NoProfile -Command 读 VersionInfo.FileVersion，超时 10s', async () => {
    const { runner, calls } = mkRunner('24.4.1\r\n');
    const info = await new Ltspice().detect(CFG(), { runner });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toBe('pwsh');
    expect(calls[0]!.cmd).not.toBe('powershell');
    expect(calls[0]!.args[0]).toBe('-NoProfile');
    expect(calls[0]!.args[1]).toBe('-Command');
    expect(calls[0]!.args[2]).toContain('.VersionInfo.FileVersion');
    expect(calls[0]!.opts.timeout).toBe(VERSION_PROBE_TIMEOUT_MS);
    expect(VERSION_PROBE_TIMEOUT_MS).toBe(10_000);
    expect(info.version).toBe('24.4.1');
    expect(info.available).toBe(true);
    expect(info.exePath).toBe(fakeExe);
  });

  it('PS 单引号字面量转义：路径中的 ’ 翻倍', async () => {
    const quoted = path.join(tmp, "it's.exe");
    await writeFile(quoted, 'MZ\n', 'utf8');
    const { runner, calls } = mkRunner('1.2.3');
    await new Ltspice().detect({ solvers: { ltspice: { exe: quoted } } }, { runner });
    expect(calls[0]!.args[2]).toContain(`it''s.exe`);
  });

  it('空输出 → version null（不阻塞可用性）', async () => {
    const { runner } = mkRunner('   \r\n');
    const info = await new Ltspice().detect(CFG(), { runner });
    expect(info.version).toBeNull();
    expect(info.available).toBe(true);
  });

  it('探测失败（pwsh 缺失/超时 kill）→ 吞掉，version null，仍 available', async () => {
    const runner: VersionProbeRunner = async () => {
      throw new Error('spawn ENOENT (or timed out & killed)');
    };
    const info = await new Ltspice().detect(CFG(), { runner });
    expect(info.version).toBeNull();
    expect(info.available).toBe(true);
  });

  it('可执行文件不存在 → available false + 指引（不调用探测）', async () => {
    const spy = vi.fn(mkRunner().runner);
    const info = await new Ltspice().detect({ solvers: { ltspice: { exe: path.join(tmp, 'missing.exe') } } }, { runner: spy });
    expect(info.available).toBe(false);
    expect(info.problems[0]).toMatch(/executable not found/);
    expect(spy).not.toHaveBeenCalled();
  });
});
