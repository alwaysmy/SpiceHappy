import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { loadConfig, resolveDecryptedDir, resolveFridaPython, resolveSpiceCryptDir, resolveTinaInstallDir, type SpiceHappyConfig } from '../config.js';
import { decryptTinaLibStatic, staticDecryptAvailable } from '../core/tina/static-decrypt.js';
import { tinaDecrypt } from './tina-decrypt.js';

const execFileAsync = promisify(execFile);

/**
 * spicehappy decrypt —— 统一的模型解密入口（M3）。
 *
 * 设计（用户反馈修正后）：
 *  - 模型不随工具分发；本命令只负责"把加密模型变成明文"
 *  - 输出目录可配置（decryptedDir / SPICEHAPPY_DECRYPTED_DIR，默认 ./decrypted-tina）
 *  - 按文件头自动识别格式并路由到对应解密器：
 *      `<Encrypted Library>`      → TINA 加密库 → 纯静态 Blowfish-CBC（2026-10-17；Frida 兜底）
 *      `**$ENCRYPTED_LIB`         → PSpice 加密   → spice-crypt
 *      LTspice 加密头（.CIR/.SUB） → spice-crypt
 *  - 不做模型索引/清单（用户用 Everything 检索，性能足够）
 */

export type ModelFormat = 'tina' | 'pspice' | 'ltspice' | 'plain' | 'unknown';

export interface FormatDetection {
  format: ModelFormat;
  /** 人类可读的依据 */
  evidence: string;
}

/** 按文件头识别加密格式（只读前 2KB）。 */
export async function detectModelFormat(file: string): Promise<FormatDetection> {
  let head: Buffer;
  try {
    const fh = await open(file, 'r');
    try {
      const buf = Buffer.alloc(2048);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      head = buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  } catch (err) {
    return { format: 'unknown', evidence: `unreadable: ${(err as Error).message}` };
  }
  const text = head.toString('latin1');
  if (text.includes('<Encrypted Library>')) {
    return { format: 'tina', evidence: 'header contains <Encrypted Library>' };
  }
  if (text.includes('**$ENCRYPTED_LIB')) {
    return { format: 'pspice', evidence: 'header contains **$ENCRYPTED_LIB' };
  }
  // LTspice 加密文件：头部是 "* LTspice Encrypted File"（UTF-8/UTF-16 均可能）
  const utf16 = head.toString('utf16le');
  if (/LTspice Encrypted File/i.test(text) || /LTspice Encrypted File/i.test(utf16)) {
    return { format: 'ltspice', evidence: 'header contains "LTspice Encrypted File"' };
  }
  // 明文模型：含 .SUBCKT/.MODEL 且无明显加密标记
  if (/\.(subckt|model)\b/i.test(text)) {
    return { format: 'plain', evidence: 'contains .SUBCKT/.MODEL and no encryption marker' };
  }
  return { format: 'unknown', evidence: 'no recognized header' };
}

export interface DecryptCommandOptions {
  config?: string;
  out?: string;
  json?: boolean;
  timeout?: string;
  /** 覆盖格式识别（tina/pspice/ltspice/auto） */
  format?: string;
}

async function runSpiceCrypt(cryptDir: string, input: string, output: string): Promise<{ ok: boolean; log: string }> {
  // spice-crypt v3 CLI 名是 spice-crypt（v1 是 spice-decrypt）
  try {
    const { stdout, stderr } = await execFileAsync('uv', ['run', 'spice-crypt', input, '-o', output, '--force'], {
      cwd: cryptDir,
      timeout: 180_000,
    });
    return { ok: existsSync(output), log: (stdout + stderr).trim() };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message: string };
    return { ok: false, log: `${e.stdout ?? ''}${e.stderr ?? ''}${e.message}`.trim().slice(0, 400) };
  }
}

/** 统一解密入口：识别格式 → 路由。 */
export async function decryptCommand(file: string, opts: DecryptCommandOptions): Promise<void> {
  const config: SpiceHappyConfig = await loadConfig(opts.config);
  const outDir = resolveDecryptedDir(config);
  if (!outDir.path) throw new Error('could not resolve decrypted output dir');
  await mkdir(outDir.path, { recursive: true });

  const detection = await detectModelFormat(file);
  const format = (opts.format && opts.format !== 'auto' ? opts.format : detection.format) as ModelFormat;
  const base = path.basename(file).replace(/\.[^.]+$/, '');
  const outPath = opts.out
    ? path.resolve(opts.out)
    : path.join(outDir.path, `${base}.lib`);

  const report = {
    input: path.resolve(file),
    detected: detection,
    routed: format,
    output: outPath,
    ok: false,
    log: '',
  };

  if (format === 'plain') {
    report.ok = true;
    report.log = 'already plaintext — nothing to decrypt';
  } else if (format === 'tina') {
    // TINA 加密库：默认走纯静态解密（标准 Blowfish-CBC，无需 TINA/Frida）。
    // 静态不可用/失败时才回退到原 Frida 触发链（按"型号 → 触发电路"）。
    const abs = path.resolve(file);
    const staticRes = staticDecryptAvailable()
      ? await decryptTinaLibStatic(abs, outPath)
      : { ok: false, out: outPath, log: 'static decryptor missing (re/tina_static_decrypt.py)' };
    if (staticRes.ok) {
      report.ok = true;
      report.output = outPath;
      report.log = 'static Blowfish-CBC decrypt (no TINA/Frida required)';
    } else {
      const model = base;
      report.log = `static decrypt failed (${staticRes.log}); falling back to tina-decrypt (model: ${model})`;
      try {
        await tinaDecrypt(model, {
          out: outDir.path,
          ...(opts.config ? { config: opts.config } : {}),
          ...(opts.timeout ? { timeout: opts.timeout } : {}),
        });
        const produced = path.join(outDir.path, `${model}.lib`);
        report.ok = existsSync(produced) || existsSync(outPath);
        if (report.ok) report.output = existsSync(produced) ? produced : outPath;
      } catch (err) {
        report.log += ` | failed: ${(err as Error).message}`;
      }
    }
  } else if (format === 'pspice' || format === 'ltspice') {
    const crypt = resolveSpiceCryptDir(config);
    if (!crypt) throw new Error('spice-crypt checkout not found (run `spicehappy setup`)');
    const r = await runSpiceCrypt(crypt, path.resolve(file), outPath);
    report.ok = r.ok;
    report.log = r.log || (r.ok ? 'ok' : 'no output');
  } else {
    report.log = `unrecognized format (${detection.evidence}). Use --format tina|pspice|ltspice to force.`;
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`decrypt: ${report.input}`);
    console.log(`  detected: ${detection.format} (${detection.evidence})`);
    if (format !== detection.format) console.log(`  routed (forced): ${format}`);
    console.log(`  output:   ${report.ok ? report.output : '(none)'}`);
    if (report.log) console.log(`  log:      ${report.log.split('\n').slice(0, 4).join('\n            ')}`);
  }
  if (!report.ok) process.exitCode = 1;
}
