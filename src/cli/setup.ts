import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { loadConfig, packageRoot, resolveFridaPythonDetailed, resolveSpiceCryptDirDetailed, resolveTinaExeDetailed, type ResolvedPath } from '../config.js';

const execFileAsync = promisify(execFile);

/**
 * spicehappy setup —— 一键准备"零安装可用"的环境：
 *   1. 校验内置 ngspice（BSD，随仓库分发）
 *   2. 校验内置 spice-crypt（AGPL，随仓库分发）
 *   3. 创建项目内 Frida venv（TINA 解密用；不入 git，由本命令生成）
 *
 * 外部求解器（LTspice / QSPICE / TINA-TI）是专有软件，无法内置——本命令只检测
 * 并给出获取指引，不代下载安装。
 */

export interface SetupOptions {
  config?: string;
  json?: boolean;
  /** 只检测不创建（CI 用） */
  check?: boolean;
}

interface SetupStep {
  step: string;
  status: 'ok' | 'created' | 'missing' | 'skipped' | 'failed';
  detail: string;
  hint?: string;
}

function fromResolved(step: string, r: ResolvedPath, okLabel: string): SetupStep {
  if (r.path) return { step, status: 'ok', detail: `${okLabel} (${r.source}): ${r.path}` };
  return { step, status: 'missing', detail: 'not found', ...(r.hint ? { hint: r.hint } : {}) };
}

async function ensureFridaVenv(checkOnly: boolean): Promise<SetupStep> {
  const existing = resolveFridaPythonDetailed();
  if (existing.path) {
    return { step: 'frida-venv', status: 'ok', detail: `frida environment present (${existing.source}): ${existing.path}` };
  }
  if (checkOnly) {
    return { step: 'frida-venv', status: 'missing', detail: 'not created', hint: 'run `spicehappy setup` (without --check) to create it' };
  }
  // 找 uv
  let uv: string | null = null;
  try {
    const { stdout } = await execFileAsync(process.platform === 'win32' ? 'where' : 'which', ['uv']);
    uv = stdout.split(/\r?\n/)[0]?.trim() || null;
  } catch {
    uv = null;
  }
  if (!uv) {
    return {
      step: 'frida-venv',
      status: 'failed',
      detail: 'uv not found on PATH',
      hint: 'install uv (https://docs.astral.sh/uv/) then re-run, or set decrypt.tina.fridaPython manually',
    };
  }
  const venvDir = path.join(packageRoot(), '.venv-frida');
  try {
    await mkdir(venvDir, { recursive: true });
    await execFileAsync(uv, ['venv', '--python', '3.12', venvDir], { timeout: 180_000 });
    // hook 依赖 Frida 17 的 API（Module.getGlobalExportByName）；锁大版本避免静默失效。
    await execFileAsync(uv, ['pip', 'install', '--python', venvDir, 'frida>=17,<18', 'frida-tools'], { timeout: 300_000 });
    const py = path.join(venvDir, 'Scripts', 'python.exe');
    if (!existsSync(py)) {
      return { step: 'frida-venv', status: 'failed', detail: 'venv created but python.exe missing', hint: `check ${venvDir}` };
    }
    return { step: 'frida-venv', status: 'created', detail: `created ${venvDir} (frida + frida-tools installed)` };
  } catch (err) {
    return { step: 'frida-venv', status: 'failed', detail: (err as Error).message.slice(0, 200), hint: 'run manually: uv venv --python 3.12 .venv-frida && uv pip install --python .venv-frida "frida>=17,<18" frida-tools' };
  }
}

/** 同步 spice-crypt 的 Python 依赖（uv sync）。 */
async function ensureSpiceCrypt(checkOnly: boolean): Promise<SetupStep> {
  const dir = resolveSpiceCryptDirDetailed();
  if (!dir.path) {
    return { step: 'spice-crypt', status: 'missing', detail: 'checkout not found', ...(dir.hint ? { hint: dir.hint } : {}) };
  }
  const venvDir = path.join(dir.path, '.venv');
  if (existsSync(venvDir)) {
    return { step: 'spice-crypt', status: 'ok', detail: `checkout + env present (${dir.source})` };
  }
  if (checkOnly) {
    return { step: 'spice-crypt', status: 'missing', detail: 'checkout present but .venv not synced', hint: 'run `spicehappy setup` to `uv sync` it' };
  }
  let uv: string | null = null;
  try {
    const { stdout } = await execFileAsync(process.platform === 'win32' ? 'where' : 'which', ['uv']);
    uv = stdout.split(/\r?\n/)[0]?.trim() || null;
  } catch {
    uv = null;
  }
  if (!uv) {
    return { step: 'spice-crypt', status: 'failed', detail: 'uv not found', hint: 'install uv, then `cd spice-crypt && uv sync`' };
  }
  try {
    await execFileAsync(uv, ['sync'], { cwd: dir.path, timeout: 300_000 });
    return { step: 'spice-crypt', status: 'created', detail: `uv sync done in ${dir.path}` };
  } catch (err) {
    return { step: 'spice-crypt', status: 'failed', detail: (err as Error).message.slice(0, 200), hint: `run manually: cd ${dir.path} && uv sync` };
  }
}

export async function setupCommand(opts: SetupOptions): Promise<void> {
  const config = await loadConfig(opts.config);
  void config;
  const steps: SetupStep[] = [];

  // 1) 内置 ngspice（repo 自带）
  const { resolveSolverExeDetailed } = await import('../config.js');
  steps.push(fromResolved('ngspice (bundled)', resolveSolverExeDetailed('ngspice'), 'ngspice ready'));
  // 2) 内置 spice-crypt
  steps.push(await ensureSpiceCrypt(opts.check === true));
  // 3) Frida venv
  steps.push(await ensureFridaVenv(opts.check === true));
  // 4) 外部求解器：仅检测提示
  steps.push(fromResolved('tina (decrypt provider)', resolveTinaExeDetailed(), 'tina.exe found'));

  if (opts.json) {
    console.log(JSON.stringify({ steps }, null, 2));
  } else {
    console.log('SpiceHappy setup');
    console.log('='.repeat(70));
    for (const s of steps) {
      const tag = { ok: 'OK  ', created: 'DONE', missing: 'MISS', skipped: 'SKIP', failed: 'FAIL' }[s.status];
      console.log(`[${tag}] ${s.step.padEnd(24)} ${s.detail}`);
      if (s.hint) console.log(`         -> ${s.hint}`);
    }
    console.log('='.repeat(70));
    const bad = steps.filter((s) => s.status === 'failed' || s.status === 'missing');
    if (bad.length) console.log(`${bad.length} item(s) need attention (see hints above)`);
    else console.log('all set — bundled solvers and decrypt tooling are ready');
  }
  if (steps.some((s) => s.status === 'failed')) process.exitCode = 1;
}
