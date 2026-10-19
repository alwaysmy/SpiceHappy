import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveFridaPython, resolveTinaExe, resolveTinaInstallDir, type SpiceHappyConfig } from '../config.js';
import { baselineNote, compareToBaseline, loadTinaBaseline, type BaselineComparison, type TinaBaseline } from '../core/tina/baseline.js';
import { decryptTinaLib, isTinaEncrypted } from '../core/tina/static-decrypt.js';
import { isKnownTinaAnomaly, verifyTinaLib } from '../core/tina/verify.js';

/**
 * spicehappy tina-decrypt: 解密 TINA 加密模型库。
 *
 * 默认走纯静态路径（标准 Blowfish-CBC + CFB8 尾，见 core/tina/static-decrypt.ts）：
 *   - `<model>` / `all`：从 SPICELIB 直接解密，不需要 TINA 运行时
 *   - `<file.lib>`：直接解密指定文件，不需要 TINA 安装
 *
 * 静态路径找不到型号时，保留原 Frida 触发链作为兜底（需要 TINA + Frida +
 * model_map.json）；文件路径目标不走 Frida（触发电路无法映射到任意文件）。
 */

export interface DecryptOptions {
  config?: string;
  out?: string;
  json?: boolean;
  timeout?: string;
  /** 解密后做结构校验（长度 + .SUBCKT/.ENDS 配平 + 文本纯度） */
  check?: boolean;
  /** 把 TINA 9.3.150 自带的已知文件本体异常降级为 warning */
  allowKnown?: boolean;
  /**
   * 可信产物基线 JSON（{model:{bytes,sha256}}，见 scripts/gen-tina-baseline.mjs）。
   * 命中的模型把 bytes/sha256 作为硬校验（即使 --allow-known 也不放行）；
   * 未命中不影响现有行为。
   */
  baseline?: string;
}

interface ModelMap {
  [model: string]: string;
}

interface ItemResult {
  model: string;
  status: 'ok' | 'warn' | 'fail' | 'skip';
  out?: string;
  note?: string;
  /** 基线命中的比对结果（未命中基线时不出现）。 */
  baseline?: BaselineComparison;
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

/** SPICELIB 中按型号查找 .lib（大小写不敏感，容忍调用方带 .lib 后缀）。 */
function findLibFile(spicelib: string, model: string): string | null {
  const wanted = `${model.replace(/\.lib$/i, '')}.lib`.toLowerCase();
  for (const name of readdirSync(spicelib)) {
    if (name.toLowerCase() === wanted) return path.join(spicelib, name);
  }
  return null;
}

/** 纯静态解密单个 .lib；明文输入原样复制；可选结构校验 + 可信基线校验。 */
async function decryptOneStatic(
  lib: string,
  outDir: string,
  check = false,
  allowKnown = false,
  baseline: TinaBaseline | null = null,
): Promise<ItemResult> {
  const model = path.basename(lib, path.extname(lib));
  const outPath = path.join(outDir, path.basename(lib));
  try {
    const raw = await readFile(lib);
    const input = new Uint8Array(raw);
    const encrypted = isTinaEncrypted(input);
    const plain = decryptTinaLib(input);
    await writeFile(outPath, plain);

    const notes: string[] = [];
    if (!encrypted) notes.push('plaintext (copied as-is)');
    const baselineCmp = baseline ? compareToBaseline(model, plain, baseline) : null;
    const baselineMatched = baselineCmp?.matched === true;
    // 基线是"可信产物"的硬约束：命中即比较 bytes+sha256，不允许被 --allow-known 放行。
    if (baselineCmp && baselineMatched && !baselineCmp.ok) {
      return {
        model,
        status: 'fail',
        out: outPath,
        note: `baseline check failed: ${baselineCmp.reasons.join('; ')}`,
        baseline: baselineCmp,
      };
    }
    if (check) {
      const v = verifyTinaLib(input, plain);
      if (!v.ok) {
        if (allowKnown && isKnownTinaAnomaly(model)) {
          return {
            model,
            status: 'warn',
            out: outPath,
            note: `known TINA file anomaly (allowed): ${v.reasons.join('; ')}${baselineMatched ? `; ${baselineNote(baselineCmp!)}` : ''}`,
            ...(baselineMatched ? { baseline: baselineCmp! } : {}),
          };
        }
        return {
          model,
          status: 'fail',
          out: outPath,
          note: `check failed: ${v.reasons.join('; ')}${baselineMatched ? `; ${baselineNote(baselineCmp!)}` : ''}`,
          ...(baselineMatched ? { baseline: baselineCmp! } : {}),
        };
      }
      if (v.warnings.length > 0) {
        return {
          model,
          status: 'warn',
          out: outPath,
          note: `check warning: ${v.warnings.join('; ')}${baselineMatched ? `; ${baselineNote(baselineCmp!)}` : ''}`,
          ...(baselineMatched ? { baseline: baselineCmp! } : {}),
        };
      }
      notes.push(`check ok: ${v.subckts} subckt(s), ${v.bytes} bytes`);
    }
    if (baselineMatched && baselineCmp) notes.push(baselineNote(baselineCmp));

    return {
      model,
      status: 'ok',
      out: outPath,
      ...(notes.length > 0 ? { note: notes.join('; ') } : {}),
      ...(baselineMatched ? { baseline: baselineCmp! } : {}),
    };
  } catch (err) {
    return { model, status: 'fail', note: (err as Error).message };
  }
}

function emit(results: ItemResult[], opts: DecryptOptions, summary?: string): void {
  if (opts.json) {
    console.log(JSON.stringify(results, null, 2));
  } else if (summary) {
    const failed = results.some((r) => r.status === 'fail');
    const warned = results.some((r) => r.status === 'warn');
    console.log(`[${failed ? 'FAIL' : warned ? 'WARN' : 'OK  '}] ${summary}`);
    for (const r of results.filter((x) => x.status !== 'ok')) {
      console.log(`  ${r.status.toUpperCase()} ${r.model}: ${r.note ?? ''}`);
    }
  } else {
    const tag = (s: ItemResult['status']): string =>
      s === 'ok' ? 'OK  ' : s === 'warn' ? 'WARN' : s === 'skip' ? 'SKIP' : 'FAIL';
    for (const r of results) {
      console.log(`[${tag(r.status)}] ${r.model} -> ${r.status === 'ok' || r.status === 'warn' ? r.out : r.note}`);
    }
  }
  if (results.some((r) => r.status === 'fail')) process.exitCode = 1;
}

export async function tinaDecrypt(target: string, opts: DecryptOptions): Promise<void> {
  const { loadConfig } = await import('../config.js');
  const cfg: SpiceHappyConfig = await loadConfig(opts.config);
  const outDir = opts.out ?? path.resolve('decrypted-tina');
  await mkdir(outDir, { recursive: true });
  const baseline = opts.baseline ? await loadTinaBaseline(opts.baseline) : null;

  // ---------- 1) 直接文件路径：不依赖 TINA 安装 ----------
  const targetAbs = path.resolve(target);
  if (existsSync(targetAbs) && statSync(targetAbs).isFile()) {
    const result = await decryptOneStatic(targetAbs, outDir, opts.check === true, opts.allowKnown === true, baseline);
    emit([result], opts);
    return;
  }

  // ---------- 2) 型号 / all：从 SPICELIB 纯静态解密 ----------
  const tinaDir = resolveTinaInstallDir(cfg);
  const spicelib = tinaDir.path ? path.join(tinaDir.path, 'SPICELIB') : null;
  if (spicelib && existsSync(spicelib)) {
    if (target === 'all') {
      const libs = readdirSync(spicelib)
        .filter((n) => n.toLowerCase().endsWith('.lib'))
        .map((n) => path.join(spicelib, n));
      if (libs.length === 0) throw new Error(`no .lib files found in ${spicelib}`);
      const results: ItemResult[] = [];
      for (const lib of libs) {
        results.push(await decryptOneStatic(lib, outDir, opts.check === true, opts.allowKnown === true, baseline));
      }
      const failed = results.filter((r) => r.status === 'fail').length;
      const warned = results.filter((r) => r.status === 'warn').length;
      emit(
        results,
        opts,
        `all -> ${outDir} (${results.length} libs${failed ? `, ${failed} failed` : ''}${warned ? `, ${warned} warnings` : ''})`,
      );
      return;
    }

    const lib = findLibFile(spicelib, target);
    if (lib) {
      const result = await decryptOneStatic(lib, outDir, opts.check === true, opts.allowKnown === true, baseline);
      emit([result], opts);
      return;
    }
  }

  // 路径形态但文件不存在：不要再落到 Frida/型号映射，给出明确错误。
  if (/[\\/]/.test(target)) {
    throw new Error(`file not found: ${target} (static decryption accepts an existing .lib path)`);
  }

  // ---------- 3) 兜底：原 Frida 触发链 ----------
  const frida = resolveFridaPython(cfg);
  if (!frida) throw new Error(
    'static decrypt found no library for this target, and the Frida fallback is unavailable. ' +
    'Pass a .lib file path (static decryption does not need TINA/Frida), or run `spicehappy setup` ' +
    'to create the Frida environment.',
  );
  const tinaExe = resolveTinaExe(cfg);
  if (!tinaExe) throw new Error(
    'static decrypt found no library for this target, and tina.exe is missing for the Frida fallback. ' +
    'Pass a .lib file path instead, or set decrypt.tina.exe / decrypt.tina.installDir / SPICEHAPPY_TINA.',
  );
  if (!tinaDir.path) throw new Error(
    'TINA install directory not found — cannot locate example circuits for the Frida fallback. ' +
    'Pass a .lib file path instead, or set decrypt.tina.installDir / SPICEHAPPY_TINA.',
  );

  const map = await loadModelMap();
  const timeoutS = opts.timeout ? Number(opts.timeout) : 60;

  const targets: Array<{ model: string; tsc: string }> = [];
  if (target === 'all') {
    for (const [model, tsc] of Object.entries(map)) targets.push({ model, tsc });
  } else {
    const tsc = map[target.replace(/\.lib$/i, '').toUpperCase()];
    if (!tsc) throw new Error(`no example circuit found for model ${target} (see model_map.json)`);
    targets.push({ model: target.replace(/\.lib$/i, '').toUpperCase(), tsc });
  }

  const results: ItemResult[] = [];
  for (const { model, tsc } of targets) {
    const outPath = path.join(outDir, `${model}.lib`);
    const tscAbs = path.resolve(tinaDir.path!, tsc);
    if (!existsSync(tscAbs)) {
      results.push({ model, status: 'skip', note: `example missing: ${tsc}` });
      continue;
    }
    const pattern = `SUBCKT ${model}`;
    const r = await runWorker(frida, tinaExe, tscAbs, pattern, outPath, timeoutS);
    let ok = r.code === 0 && existsSync(outPath);
    let baselineCmp: BaselineComparison | undefined;
    if (ok && baseline) {
      baselineCmp = compareToBaseline(model, await readFile(outPath), baseline);
      if (baselineCmp.matched && !baselineCmp.ok) ok = false;
    }
    results.push(
      ok
        ? { model, status: 'ok', out: outPath, ...(baselineCmp?.matched ? { baseline: baselineCmp } : {}) }
        : {
            model,
            status: 'fail',
            note: baselineCmp?.matched
              ? `baseline check failed: ${baselineCmp.reasons.join('; ')}`
              : r.output.split('\n').slice(-3).join(' | '),
            ...(baselineCmp?.matched ? { baseline: baselineCmp } : {}),
          },
    );
    if (!opts.json) {
      console.log(`[${ok ? 'OK  ' : 'FAIL'}] ${model} -> ${ok ? outPath : (results[results.length - 1]!.note ?? '')}`);
    }
  }

  if (opts.json) console.log(JSON.stringify(results, null, 2));
  if (results.some((r) => r.status === 'fail')) process.exitCode = 1;
}
