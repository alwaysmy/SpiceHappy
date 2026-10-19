/**
 * TINA 解密产物结构校验（不依赖 ngspice / TINA）。
 *
 * 目标：静态解密“解出来了”不等于“解对了”。这里用三个廉价不变量兜底：
 *   1. 长度：加密文件解密后应恰好是 raw.length - 21B 头；明文应原样等长
 *   2. 结构：`.SUBCKT` 与 `.ENDS` 数量配平（兼容无点号的顶层 `SUBCKT`）
 *   3. 文本：单行不可打印字符不超过阈值（TINA 文件本体异常会在这里暴露）
 *
 * 长度/配平不通过 = 硬错误；单行非文本 = 警告（厂商文件本身可能有异常，
 * 例如 TINA-RE 记录的 TPS40055_TRANS / UC1901 系列）。
 */
import { TINA_ENCRYPTED_HEADER, isTinaEncrypted } from './static-decrypt.js';

/** 单行允许的最大不可打印字符数（与 TINA-RE verify_decrypt.py 的阈值一致）。 */
export const TINA_MAX_BAD_CHARS_PER_LINE = 8;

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
  /** 硬错误：长度不符 / .SUBCKT-.ENDS 不配平 */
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
    if (bad > TINA_MAX_BAD_CHARS_PER_LINE) {
      badLines.push({ line: i + 1, bad, preview: line.slice(0, 80) });
    }
  }

  const reasons: string[] = [];
  if (plain.length !== expectedBytes) {
    reasons.push(`length ${plain.length} != expected ${expectedBytes}`);
  }
  if (subckts !== ends) {
    reasons.push(`.SUBCKT/.ENDS mismatch ${subckts}/${ends}`);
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
    reasons,
    warnings,
    badLines,
  };
}
