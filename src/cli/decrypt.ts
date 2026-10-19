import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, open, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { loadConfig, resolveDecryptedDir, resolveSpiceCryptDir, type SpiceHappyConfig } from '../config.js';
import { baselineNote, compareToBaseline, loadTinaBaseline, modelKeyFromPath, type BaselineComparison } from '../core/tina/baseline.js';
import { decryptTinaLib } from '../core/tina/static-decrypt.js';
import { parseTsm, tsmNetlistText } from '../core/tina/tsm.js';
import { verifyTinaLib } from '../core/tina/verify.js';

const execFileAsync = promisify(execFile);

/**
 * spicehappy decrypt —— 统一的模型解密入口（M3）。
 *
 * 设计（用户反馈修正后）：
 *  - 模型不随工具分发；本命令只负责"把加密模型变成明文"
 *  - 输出目录可配置（decryptedDir / SPICEHAPPY_DECRYPTED_DIR，默认 ./decrypted-tina）
 *  - 按文件头自动识别格式并路由到对应解密器：
 *      `<Encrypted Library>`      → TINA 加密库 → 纯静态 Blowfish-CBC（零 TINA 运行时）
 *      `OBSS`                     → TINA .TSM 宏容器 → 提取 .SUBCKT..ENDS 网表
 *      `**$ENCRYPTED_LIB`         → PSpice 加密   → spice-crypt
 *      LTspice 加密头（.CIR/.SUB） → spice-crypt
 *  - 不做模型索引/清单（用户用 Everything 检索，性能足够）
 *
 * 逻辑拆成两层：`decryptModel()` 是纯数据层（MCP `models_decrypt` 直接复用，
 * 不打印、不设 exitCode）；`decryptCommand()` 只做 CLI 打印与退出码。
 */

export type ModelFormat = 'tina' | 'tsm' | 'pspice' | 'ltspice' | 'plain' | 'unknown';

export interface FormatDetection {
  format: ModelFormat;
  /** 人类可读的依据 */
  evidence: string;
}

/** 按文件头识别加密格式（只读前 2KB，避免大模型整文件入内存）。 */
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
  if (head.length >= 4 && head[0] === 0x4f && head[1] === 0x42 && head[2] === 0x53 && head[3] === 0x53) {
    return { format: 'tsm', evidence: 'OBSS magic (.TSM macro container — plaintext, not encrypted)' };
  }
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

export interface DecryptModelOptions {
  config?: string;
  out?: string;
  /** 覆盖格式识别（tina/tsm/pspice/ltspice/auto） */
  format?: string;
  /** TINA 解密后做结构校验（长度 + .SUBCKT/.ENDS 配平 + 文本纯度） */
  check?: boolean;
  /**
   * 可信产物基线 JSON（{model:{bytes,sha256}}，见 scripts/gen-tina-baseline.mjs）。
   * 命中的模型把 bytes/sha256 作为硬校验；未命中不影响任何现有行为。
   */
  baseline?: string;
}

/** 一次解密的结果（纯数据；失败时 output 为 null，不虚构路径）。 */
export interface DecryptModelResult {
  input: string;
  detected: FormatDetection;
  /** 实际路由到的解密器；与 detected 不同 = 被 format 强制覆盖 */
  routed: ModelFormat;
  /** 产物路径；ok:false 时为 null */
  output: string | null;
  ok: boolean;
  log: string;
  /** 仅当命中 --baseline 时出现（bytes/sha256 硬校验结果） */
  baseline?: BaselineComparison;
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

/** 纯解密入口：识别格式 → 路由 → 返回结果（不打印、不设 exitCode）。 */
export async function decryptModel(file: string, opts: DecryptModelOptions = {}): Promise<DecryptModelResult> {
  const config: SpiceHappyConfig = await loadConfig(opts.config);
  const outDir = resolveDecryptedDir(config);
  if (!outDir.path) throw new Error('could not resolve decrypted output dir');
  await mkdir(outDir.path, { recursive: true });

  const detection = await detectModelFormat(file);
  const format = (opts.format && opts.format !== 'auto' ? opts.format : detection.format) as ModelFormat;
  const base = path.basename(file).replace(/\.[^.]+$/, '');
  // .TSM 导出的是 SPICE 网表，默认扩展名用 .cir；其余模型产物保持 .lib。
  const outExt = format === 'tsm' ? '.cir' : '.lib';
  const outPath = opts.out
    ? path.resolve(opts.out)
    : path.join(outDir.path, `${base}${outExt}`);
  const baseline = opts.baseline ? await loadTinaBaseline(opts.baseline) : null;
  const baselineModel = modelKeyFromPath(file);

  const report: DecryptModelResult = {
    input: path.resolve(file),
    detected: detection,
    routed: format,
    output: null,
    ok: false,
    log: '',
  };

  if (format === 'plain') {
    // 审计 §6: ok:true 必须意味着产物存在——明文按约定复制到 output，不虚构路径
    try {
      await copyFile(path.resolve(file), outPath);
      report.ok = existsSync(outPath);
      report.log = report.ok ? 'already plaintext — copied to output as-is' : 'copy failed';
    } catch (err) {
      report.log = `plain copy failed: ${(err as Error).message}`;
    }
  } else if (format === 'tina') {
    // TINA 加密库：纯静态解密（Blowfish-CBC + CFB8 尾，密钥派生自镜像常量）——
    // 离线毫秒级，不再起 TINA 进程/Frida（2026-10 静态逆向成果，见
    // docs/tina-research 与 TINA-RE findings §13）。运行时路线保留在
    // `spicehappy tina-decrypt`（需要 TINA 环境时用）。
    try {
      const raw = await readFile(path.resolve(file));
      const input = new Uint8Array(raw);
      const plain = decryptTinaLib(input);
      await writeFile(outPath, plain);
      report.ok = existsSync(outPath);
      report.log = report.ok
        ? 'static Blowfish-CBC decrypt ok (offline; no TINA runtime needed)'
        : 'write failed';
      if (report.ok && opts.check) {
        const v = verifyTinaLib(input, plain);
        report.ok = v.ok;
        report.log += v.ok
          ? `; check ok (${v.subckts} subckt(s), ${v.bytes} bytes${v.warnings.length ? `; warning: ${v.warnings.join('; ')}` : ''})`
          : `; check failed: ${v.reasons.join('; ')}`;
      }
    } catch (err) {
      report.log = `static decrypt failed: ${(err as Error).message}`;
    }
  } else if (format === 'tsm') {
    // .TSM（OBSS 宏容器）：明文容器，无需解密——解析并导出 .SUBCKT..ENDS 网表；
    // 符号宏（无网表）导出全部文本记录并说明。
    try {
      const raw = await readFile(path.resolve(file));
      const parsed = parseTsm(new Uint8Array(raw));
      if (parsed.netlist.length > 0) {
        await writeFile(outPath, tsmNetlistText(parsed), 'utf8');
        report.ok = existsSync(outPath);
        report.log = `TSM macro (${parsed.meta.type ?? '?'}): netlist extracted, ${parsed.netlist.length} lines (.SUBCKT..ENDS)`;
      } else {
        const allText = `${parsed.records.map((r) => r.text).join('\n')}\n`;
        await writeFile(outPath, allText, 'utf8');
        report.ok = existsSync(outPath);
        report.log = `TSM macro (${parsed.meta.type ?? '?'}): no .SUBCKT netlist (symbol/schematic macro) — exported ${parsed.records.length} text records instead`;
      }
    } catch (err) {
      report.log = `tsm parse failed: ${(err as Error).message}`;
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

  // 可信基线：对任何已产出的明文做 bytes+sha256 硬校验（命中模型才生效）。
  // 放在所有格式分支之后，因此 TINA / TSM / PSpice / LTspice / 明文一视同仁；
  // 未命中基线的模型保持现有强信号行为，不产生失败（明文库不误杀）。
  if (baseline && existsSync(outPath)) {
    const cmp = compareToBaseline(baselineModel, await readFile(outPath), baseline);
    if (cmp.matched) {
      report.baseline = cmp;
      if (!cmp.ok) report.ok = false;
      const note = baselineNote(cmp);
      report.log += report.log ? `; ${note}` : note;
    }
  }

  report.output = report.ok ? outPath : null;
  return report;
}

export interface DecryptCommandOptions extends DecryptModelOptions {
  json?: boolean;
}

/** CLI 壳：复用 decryptModel()，只负责打印与退出码。 */
export async function decryptCommand(file: string, opts: DecryptCommandOptions): Promise<void> {
  const result = await decryptModel(file, {
    ...(opts.config !== undefined ? { config: opts.config } : {}),
    ...(opts.out !== undefined ? { out: opts.out } : {}),
    ...(opts.format !== undefined ? { format: opts.format } : {}),
    ...(opts.check !== undefined ? { check: opts.check } : {}),
    ...(opts.baseline !== undefined ? { baseline: opts.baseline } : {}),
  });

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`decrypt: ${result.input}`);
    console.log(`  detected: ${result.detected.format} (${result.detected.evidence})`);
    if (result.routed !== result.detected.format) console.log(`  routed (forced): ${result.routed}`);
    console.log(`  output:   ${result.ok ? result.output : '(none)'}`);
    if (result.log) console.log(`  log:      ${result.log.split('\n').slice(0, 4).join('\n            ')}`);
  }
  if (!result.ok) process.exitCode = 1;
}
