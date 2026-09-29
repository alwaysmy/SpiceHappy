import { spawn } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveFridaPython, resolveTinaExe, resolveTinaInstallDir, type SpiceHappyConfig } from '../config.js';

/**
 * spicehappy tina-decrypt: orchestrate the headless Frida worker per library.
 *
 * TINA-TI 是"解密提供者"而非仿真后端（无法程序化驱动仿真，见 docs/tina-research.md）。
 * 路径解析全部走 config.ts 的统一链路（config > env > bundled > known > PATH），
 * 不再硬编码 %TEMP% 回退（临时目录会被系统清理，导致环境静默失效）。
 */

export interface DecryptOptions {
  config?: string;
  out?: string;
  json?: boolean;
  timeout?: string;
}

interface ModelMap {
  [model: string]: string;
}

const WORKER = path.resolve(import.meta.dirname, '..', '..', 'tools', 'tina-decrypt', 'tina_worker.py');
const MODEL_MAP = path.resolve(import.meta.dirname, '..', '..', 'tools', 'tina-decrypt', 'model_map.json');

async function loadModelMap(): Promise<ModelMap> {
  if (!existsSync(MODEL_MAP)) throw new Error(`model map missing: ${MODEL_MAP} (run the mapping scan)`);
  return JSON.parse(await readFile(MODEL_MAP, 'utf8')) as ModelMap;
}

function runWorker(
  pyExe: string,
  tinaExe: string,
  tscPath: string,
  pattern: string,
  outPath: string,
  timeoutS: number,
): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(pyExe, [WORKER, '--tsc', tscPath, '--pattern', pattern, '--out', outPath, '--tina', tinaExe, '--timeout', String(timeoutS)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d) => (output += d.toString()));
    child.stderr.on('data', (d) => (output += d.toString()));
    child.on('close', (code) => resolve({ code: code ?? 1, output }));
  });
}

export async function tinaDecrypt(target: string, opts: DecryptOptions): Promise<void> {
  const { loadConfig } = await import('../config.js');
  const cfg: SpiceHappyConfig = await loadConfig(opts.config);

  // 解密提供者的路径全部走统一解析链（带来源标注，便于诊断）
  const frida = resolveFridaPython({ ...cfg, ...(opts.config ? {} : {}) });
  if (!frida) throw new Error(
    'Frida environment not found. Run `spicehappy setup` to create it (needs uv), ' +
    'or set decrypt.tina.fridaPython / SPICEHAPPY_FRIDA_PY.',
  );
  const tinaExe = resolveTinaExe(cfg);
  if (!tinaExe) throw new Error(
    'tina.exe not found. Install TINA-TI (https://www.ti.com/tool/TINA-TI) and/or set ' +
    'decrypt.tina.exe / decrypt.tina.installDir / SPICEHAPPY_TINA.',
  );

  const map = await loadModelMap();
  const timeoutS = opts.timeout ? Number(opts.timeout) : 60;
  const outDir = opts.out ?? path.resolve('decrypted-tina');
  await mkdir(outDir, { recursive: true });

  const targets: Array<{ model: string; lib: string }> = [];

  if (target === 'all') {
    for (const [model, tsc] of Object.entries(map)) {
      // only models whose .lib exists and is encrypted are targets; the map
      // already only contains models TINA ships, so treat all as targets
      targets.push({ model, lib: tsc });
    }
  } else {
    const tsc = map[target.toUpperCase()];
    if (!tsc) throw new Error(`no example circuit found for model ${target} (see model_map.json)`);
    targets.push({ model: target.toUpperCase(), lib: tsc });
  }

  const results: Array<{ model: string; status: string; out?: string; note?: string }> = [];
  // TINA 安装目录走统一解析（支持 config/env 覆盖；非默认安装时不会失效）
  const tinaDir = resolveTinaInstallDir(cfg);
  if (!tinaDir.path) {
    throw new Error(
      'TINA install directory not found — cannot locate example circuits. ' +
      'Install TINA-TI or set decrypt.tina.installDir / decrypt.tina.exe / SPICEHAPPY_TINA.',
    );
  }
  for (const { model, lib: tsc } of targets) {
    const outPath = path.join(outDir, `${model}.lib`);
    const tscAbs = path.resolve(tinaDir.path, tsc);
    if (!existsSync(tscAbs)) {
      results.push({ model, status: 'skip', note: `example missing: ${tsc}` });
      continue;
    }
    const pattern = `SUBCKT ${model}`;
    const r = await runWorker(frida, tinaExe, tscAbs, pattern, outPath, timeoutS);
    const ok = r.code === 0 && existsSync(outPath);
    results.push(
      ok
        ? { model, status: 'ok', out: outPath }
        : { model, status: 'fail', note: r.output.split('\n').slice(-3).join(' | ') },
    );
    if (!opts.json) {
      console.log(`[${ok ? 'OK  ' : 'FAIL'}] ${model} -> ${ok ? outPath : (results[results.length - 1]!.note ?? '')}`);
    }
  }

  if (opts.json) console.log(JSON.stringify(results, null, 2));
  const failed = results.filter((r) => r.status === 'fail').length;
  if (failed) process.exitCode = 1;
}

