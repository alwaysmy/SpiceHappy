import { spawn } from 'node:child_process';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

/**
 * spicehappy tina-decrypt: orchestrate the headless Frida worker per library.
 *
 * Requires: frida venv (tools/tina-decrypt/../../.venv-frida or frida-env),
 * tina_worker.py (same dir), TINA-TI installed (config tinaExe or default path).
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
const DEFAULT_VENV_PY = path.resolve(os.homedir(), 'AppData', 'Local', 'Temp', 'tina_probe', 'frida-env', 'Scripts', 'python.exe');

async function findVenvPython(config?: { fridaPython?: string }): Promise<string> {
  const candidates = [
    config?.fridaPython ?? '',
    process.env['SPICEHAPPY_FRIDA_PY'] ?? '',
    DEFAULT_VENV_PY,
  ];
  for (const c of candidates) if (c && existsSync(c)) return c;
  throw new Error(
    'frida venv python not found. Create one: uv venv --python 3.12 <dir> && uv pip install --python <dir> frida frida-tools\n' +
      'then set SPICEHAPPY_FRIDA_PY or spicehappy.json -> fridaPython',
  );
}

async function loadModelMap(): Promise<ModelMap> {
  if (!existsSync(MODEL_MAP)) throw new Error(`model map missing: ${MODEL_MAP} (run the mapping scan)`);
  return JSON.parse(await readFile(MODEL_MAP, 'utf8')) as ModelMap;
}

async function findTinaExe(config?: { tinaExe?: string }): Promise<string> {
  const candidates = [
    config?.tinaExe ?? '',
    process.env['SPICEHAPPY_TINA'] ?? '',
    'C:\\Program Files (x86)\\DesignSoft\\Tina 9 - TI\\tina.exe',
  ];
  for (const c of candidates) if (c && existsSync(c)) return c;
  throw new Error('tina.exe not found; set SPICEHAPPY_TINA or spicehappy.json -> tinaExe');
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
  const pyExe = await findVenvPython(opts.config ? JSON.parse(await readFile(opts.config, 'utf8')) : undefined);
  const cfg = opts.config ? (JSON.parse(await readFile(opts.config, 'utf8')) as { tinaExe?: string; fridaPython?: string }) : {};
  const tinaExe = await findTinaExe(cfg);
  const map = await loadModelMap();
  const timeoutS = opts.timeout ? Number(opts.timeout) : 60;
  const outDir = opts.out ?? path.resolve('decrypted-tina');
  await mkdir(outDir, { recursive: true });

  const targets: Array<{ model: string; lib: string }> = [];
  const spiceLibDir = path.dirname(MODEL_MAP).replace(/tools.tina-decrypt$/, '') + 'SPICELIB-placeholder';
  void spiceLibDir;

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
  for (const { model, lib: tsc } of targets) {
    const outPath = path.join(outDir, `${model}.lib`);
    const tscAbs = path.resolve('C:\\Program Files (x86)\\DesignSoft\\Tina 9 - TI', tsc);
    if (!existsSync(tscAbs)) {
      results.push({ model, status: 'skip', note: `example missing: ${tsc}` });
      continue;
    }
    const pattern = `SUBCKT ${model}`;
    const r = await runWorker(pyExe, tinaExe, tscAbs, pattern, outPath, timeoutS);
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

void readline; // keep import list minimal
void copyFile;
void writeFile;
