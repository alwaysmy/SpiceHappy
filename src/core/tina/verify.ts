/**
 * TINA 解密产物结构校验（不依赖 ngspice / TINA）。
 *
 * 目标：静态解密“解出来了”不等于“解对了”。这里用一组廉价不变量兜底：
 *   1. 长度：加密文件解密后应恰好是 raw.length - 21B 头；明文应原样等长
 *   2. 结构：`.SUBCKT` 与 `.ENDS` 数量配平（兼容无点号的顶层 `SUBCKT`）
 *   3. 强信号（2026-10-20 增强，针对错误密钥/同长度乱码）：
 *      - 加密输入解出 **0 个 `.SUBCKT`** → 硬错误（TINA 模型库必然含子电路）
 *      - 整体**可打印字符比例**低于阈值 → 硬错误（错误 key/截断乱码的可打印率
 *        约 0.4~0.6，真实库最低 0.9943；TPS40055_TRANS 已知孤例为 0.777）
 *   4. 文本：单行不可打印字符过多 → 警告（厂商文件本身可能有异常）
 *
 * 长度/配平/强信号不通过 = 硬错误；单行非文本 = 警告（厂商文件本身可能有异常，
 * 例如 TINA-RE 记录的 TPS40055_TRANS / UC1901 系列）。明文输入（头不匹配）
 * 不做"0 个 SUBCKT"判定——SPICELIB 里确有纯 `.MODEL` 清单类明文文件
 * （Diodes_ON.LIB，261B、0 subckt），那是合法输入而非解密产物。
 */
import { TINA_ENCRYPTED_HEADER, isTinaEncrypted } from './static-decrypt.js';

/** 单行允许的最大不可打印字符数（与 TINA-RE verify_decrypt.py 的阈值一致）。 */
export const TINA_MAX_BAD_CHARS_PER_LINE = 8;

/**
 * 解密产物最低可打印字符比例（硬门槛）。
 *
 * 全量 388 个加密库实测（2026-10-20，TINA 9.3.150 SPICELIB）：
 *   - 全部 ≥ 0.9943（次低 UC1901_AVG 0.99435），中位数 0.99997；
 *   - 唯一例外 TPS40055_TRANS = 0.7770（厂商文件本体异常，known exception）。
 * 错误密钥/同长度随机密文解出的可打印率约 0.4~0.6，远离阈值。
 * 取 0.95 留出安全裕量，同时让 TPS40055_TRANS 仍由 known-exception 机制处理。
 */
export const TINA_MIN_PRINTABLE_RATIO = 0.95;

/**
 * TINA 9.3.150 自带的文件本体异常（不是解密器 bug）：
 * TPS40055_TRANS 缺尾部 .ENDS；其余 3 个含少量非文本行。
 * TINA-RE tests/verify_decrypt.py 把它们列为 known exceptions。
 */
export const TINA_KNOWN_FILE_ANOMALIES = new Set([
  'TPS40055_TRANS',
  'UC1901_TRANS',
  'UC1901_AVG',
  'TPS61020_AVG',
]);

export function isKnownTinaAnomaly(model: string): boolean {
  return TINA_KNOWN_FILE_ANOMALIES.has(model.toUpperCase());
}

export interface TinaLibCheck {
  ok: boolean;
  encrypted: boolean;
  bytes: number;
  expectedBytes: number;
  subckts: number;
  ends: number;
  /** 可打印字符比例（0~1；基于 latin1 逐字符，允许 tab/CR/LF）。 */
  printableRatio: number;
  /** 不可打印字符数 / 总字符数。 */
  badChars: number;
  totalChars: number;
  /** 硬错误：长度不符 / .SUBCKT-.ENDS 不配平 / 0 SUBCKT / 可打印率过低 */
  reasons: string[];
  /** 软警告：单行非文本字符过多 */
  warnings: string[];
  badLines: Array<{ line: number; bad: number; preview: string }>;
}

export function verifyTinaLib(raw: Uint8Array, plain: Uint8Array): TinaLibCheck {
  const encrypted = isTinaEncrypted(raw);
  const expectedBytes = encrypted ? raw.length - TINA_ENCRYPTED_HEADER.length : raw.length;
  const text = Buffer.from(plain).toString('latin1');
  const lines = text.split(/\r?\n/);

  let subckts = 0;
  let ends = 0;
  let totalChars = 0;
  let badChars = 0;
  const badLines: TinaLibCheck['badLines'] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*\.?subckt\b/i.test(line)) subckts++;
    if (/^\s*\.ends\b/i.test(line)) ends++;

    let bad = 0;
    for (let j = 0; j < line.length; j++) {
      const c = line.charCodeAt(j);
      if (c < 9 || c > 126) bad++;
    }
    totalChars += line.length;
    badChars += bad;
    if (bad > TINA_MAX_BAD_CHARS_PER_LINE) {
      badLines.push({ line: i + 1, bad, preview: line.slice(0, 80) });
    }
  }
  const printableRatio = totalChars > 0 ? 1 - badChars / totalChars : 1;

  const reasons: string[] = [];
  if (plain.length !== expectedBytes) {
    reasons.push(`length ${plain.length} != expected ${expectedBytes}`);
  }
  if (subckts !== ends) {
    reasons.push(`.SUBCKT/.ENDS mismatch ${subckts}/${ends}`);
  }
  // 强信号 1：加密库解出 0 个 .SUBCKT → 几乎必然是错误密钥/乱码。
  if (encrypted && subckts === 0) {
    reasons.push('no .SUBCKT blocks found — decryption likely failed (wrong key or corrupted ciphertext)');
  }
  // 强信号 2：整体可打印率过低 → 错误密钥/截断乱码（见阈值注释）。
  if (printableRatio < TINA_MIN_PRINTABLE_RATIO) {
    reasons.push(
      `printable ratio ${(printableRatio * 100).toFixed(2)}% < ${(TINA_MIN_PRINTABLE_RATIO * 100).toFixed(0)}% — decryption likely failed (wrong key or corrupted ciphertext)`,
    );
  }

  const warnings = badLines.length
    ? [`${badLines.length} line(s) with >${TINA_MAX_BAD_CHARS_PER_LINE} non-printable chars`]
    : [];

  return {
    ok: reasons.length === 0,
    encrypted,
    bytes: plain.length,
    expectedBytes,
    subckts,
    ends,
    printableRatio,
    badChars,
    totalChars,
    reasons,
    warnings,
    badLines,
  };
}
