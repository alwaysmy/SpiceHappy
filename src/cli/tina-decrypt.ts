import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  resolveFridaPython,
  resolveTinaExe,
  resolveTinaInstallDir,
  type SpiceHappyConfig,
} from '../config.js';
import { decryptTinaLibDirStatic, decryptTinaLibStatic, staticDecryptAvailable } from '../core/tina/static-decrypt.js';

/**
 * spicehappy tina-decrypt: 解密 TINA 加密模型库。
 *
 * 默认路径 = **纯静态解密**（标准 Blowfish-CBC + 尾块 CFB8 收尾，`re/tina_static_decrypt.py`）：
 * 不需要 TINA 运行、不需要 Frida、无窗口与触发电路（2026-10-17 起）。
 * `SPICELIB/<MODEL>.lib` 直接解密；`all` 批量处理全部加密库（明文库原样直通）。
 *
 * 兼容兜底：静态解密不可用（缺 Python/pycryptodome 或找不到 SPICELIB）时，
 * 自动回退到原 Frida 触发链（tina_worker.py + model_map.json）。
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

/** 在 SPICELIB 中按型号查找 .lib（大小写不敏感）。 */
function findLibFile(spicelib: string, model: string): string | null {
  const wanted = `${model}.lib`.toLowerCase();
  for (const name of readdirSync(spicelib)) {
    if (name.toLowerCase() === wanted) return path.join(spicelib, name);
  }
  return null;
}

interface ItemResult {
  model: string;
  status: string;
  out?: string;
  note?: string;
}

export async function tinaDecrypt(target: string, opts: DecryptOptions): Promise<void> {
  const { loadConfig } = await import('../config.js');
  const cfg: SpiceHappyConfig = await loadConfig(opts.config);

  const outDir = opts.out ?? path.resolve('decrypted-tina');
  await mkdir(outDir, { recursive: true });

  // ---------- 纯静态解密（默认） ----------
  const tinaDir = resolveTinaInstallDir(cfg);
  const spicelib = tinaDir.path ? path.join(tinaDir.path, 'SPICELIB') : null;
  const fileTarget = existsSync(target) && target.toLowerCase().endsWith('.lib') ? path.resolve(target) : null;

  if (!staticDecryptAvailable()) {
    if (fileTarget) {
      throw new Error(
        'static decryptor unavailable: ' +
          're/tina_static_decrypt.py (need Python 3.10+ and `pip install pycryptodome`). ' +
          'File-path targets cannot use the Frida fallback.',
      );
    }
  } else if (fileTarget) {
    // 单文件：不需要 TINA 安装，纯静态即可
    const outPath = path.join(outDir, path.basename(fileTarget));
    const r = await decryptTinaLibStatic(fileTarget, outPath);
    const result: ItemResult = {
      model: path.basename(fileTarget, path.extname(fileTarget)),
      status: r.ok ? 'ok' : 'fail',
      ...(r.ok ? { out: outPath } : { note: r.log }),
    };
    if (opts.json) console.log(JSON.stringify([result], null, 2));
    else console.log(`[${r.ok ? 'OK  ' : 'FAIL'}] ${result.model} -> ${r.ok ? outPath : r.log}`);
    if (!r.ok) process.exitCode = 1;
    return;
  } else {
    if (!spicelib || !existsSync(spicelib)) {
      throw new Error(
        'TINA SPICELIB not found. Pass a .lib file path instead — static decryption does not need TINA.',
      );
    }

    if (target === 'all') {
      // 批量：单次 Python 调用（逐文件 spawn 会起 485 个进程）
      const r = await decryptTinaLibDirStatic(spicelib, outDir);
      const count = readdirSync(outDir).filter((n) => n.toLowerCase().endsWith('.lib')).length;
      const result: ItemResult = {
        model: 'all',
        status: r.ok ? 'ok' : 'fail',
        out: outDir,
        note: r.log,
      };
      if (opts.json) console.log(JSON.stringify([result], null, 2));
      else console.log(`[${r.ok ? 'OK  ' : 'FAIL'}] all -> ${outDir} (${count} files)${r.ok ? '' : ` ${r.log}`}`);
      if (!r.ok) process.exitCode = 1;
      return;
    }

    const lib = findLibFile(spicelib, target);
    if (!lib) throw new Error(`no library found for ${target} in ${spicelib}`);

    const outPath = path.join(outDir, path.basename(lib));
    const r = await decryptTinaLibStatic(lib, outPath);
    const result: ItemResult = {
      model: path.basename(lib, path.extname(lib)),
      status: r.ok ? 'ok' : 'fail',
      ...(r.ok ? { out: outPath } : { note: r.log }),
    };
    if (opts.json) console.log(JSON.stringify([result], null, 2));
    else console.log(`[${r.ok ? 'OK  ' : 'FAIL'}] ${result.model} -> ${r.ok ? outPath : r.log}`);
    if (!r.ok) process.exitCode = 1;
    return;
  }

  // ---------- 兜底：原 Frida 触发链 ----------
  const frida = resolveFridaPython({ ...cfg, ...(opts.config ? {} : {}) });
  if (!frida) throw new Error(
    'Frida environment not found. Run `spicehappy setup` to create it (needs uv), ' +
    'or set decrypt.tina.fridaPython / SPICEHAPPY_FRIDA_PY. ' +
    '(Static decrypt is unavailable: check Python + `pip install pycryptodome`.)',
  );
  const tinaExe = resolveTinaExe(cfg);
  if (!tinaExe) throw new Error(
    'tina.exe not found. Install TINA-TI (https://www.ti.com/tool/TINA-TI) and/or set ' +
    'decrypt.tina.exe / decrypt.tina.installDir / SPICEHAPPY_TINA.',
  );

  const map = await loadModelMap();
  const timeoutS = opts.timeout ? Number(opts.timeout) : 60;

  const targets: Array<{ model: string; lib: string }> = [];

  if (target === 'all') {
    for (const [model, tsc] of Object.entries(map)) {
      targets.push({ model, lib: tsc });
    }
  } else {
    const tsc = map[target.toUpperCase()];
    if (!tsc) throw new Error(`no example circuit found for model ${target} (see model_map.json)`);
    targets.push({ model: target.toUpperCase(), lib: tsc });
  }

  const results: ItemResult[] = [];
  const tinaDirLegacy = resolveTinaInstallDir(cfg);
  if (!tinaDirLegacy.path) {
    throw new Error(
      'TINA install directory not found — cannot locate example circuits. ' +
      'Install TINA-TI or set decrypt.tina.installDir / decrypt.tina.exe / SPICEHAPPY_TINA.',
    );
  }
  for (const { model, lib: tsc } of targets) {
    const outPath = path.join(outDir, `${model}.lib`);
    const tscAbs = path.resolve(tinaDirLegacy.path, tsc);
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
