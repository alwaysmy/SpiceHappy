/**
 * TINA-TI .TSC schematic file mining.
 *
 * Reverse-engineering summary (TINA 9.3.150 SF-TI, verified 2026-09):
 * - .TSC = `OBSS\x1A` magic + length-prefixed record stream. Text records are
 *   [u32 zeros][u8 length][bytes] chunks, NOT compressed — embedded PSpice
 *   macro text (.SUBCKT/.MODEL/behavioral sources) is recoverable verbatim.
 * - TINA-TI itself has no automation interface (no CLI, no COM, tinaintf.dll is
 *   TINALab hardware only), but reference-design .TSC files are a model SOURCE.
 * - SPICELIB .lib files are TI-encrypted ("<Encrypted Library>"), .tld files are
 *   plain-text indexes (name, pins, category) without model bodies.
 */

import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

const TSC_MAGIC = 'OBSS\x1a';

export function isTscBuffer(buf: Buffer): boolean {
  return buf.subarray(0, 5).toString('latin1') === TSC_MAGIC;
}

/**
 * 从 .TSC 头部文本记录提取 TINA 软件版本（例如 `7.0.26.22`）。
 * 旧布局（TINA 6/7）的组件记录没有 TINA 9 的 reserved 字段，静态扫描得到 0 组件；
 * 版本号让 tsc-export 的 fail-closed 错误能说清是“旧布局”还是“记录损坏/为空”。
 */
export function readTscTinaVersion(buf: Buffer): string | null {
  const head = buf.subarray(0, 1024).toString('latin1');
  const m = /TINA\s+(\d+\.\d+(?:\.\d+)*)/i.exec(head);
  return m ? m[1]! : null;
}

/**
 * Heuristic extraction of text from a .TSC buffer: pull every run of printable
 * characters (>= 4 chars; .ENDS is only 5) out of the length-prefixed record
 * stream. Retained as a fallback for blocks whose record framing is odd.
 */
export function extractTextRecords(buf: Buffer): string[] {
  const latin = buf.toString('latin1');
  return [...latin.matchAll(/[\x20-\x7e\t]{4,}/g)].map((m) => m[0]);
}

export interface TscTextRecord {
  offset: number;
  text: string;
}

/**
 * 严格解码 TSC 文本记录：`5×NUL + u8 len(含结尾 NUL) + text + NUL`。
 * 模型文本（.SUBCKT/.MODEL/注释）就是这种记录，长度字节不会污染正文。
 */
export function parseTscTextRecords(buf: Buffer): TscTextRecord[] {
  const out: TscTextRecord[] = [];
  for (let i = 0; i + 7 <= buf.length; i++) {
    if (buf[i] !== 0 || buf[i + 1] !== 0 || buf[i + 2] !== 0 || buf[i + 3] !== 0 || buf[i + 4] !== 0) continue;
    const len = buf[i + 5]!;
    if (len < 1 || len > 250 || i + 6 + len > buf.length) continue;
    const body = buf.subarray(i + 6, i + 6 + len);
    if (body[len - 1] !== 0) continue;
    const text = body.subarray(0, len - 1).toString('latin1');
    if (!/^[\x09\x0a\x0d\x20-\x7e]*$/.test(text)) continue;
    out.push({ offset: i, text });
    // 记录的结尾 NUL 与下一条的 5×NUL 重叠：下一条起点 = i + 5 + len。
    i += 4 + len; // 循环还会 +1
  }
  return out;
}

const STANDALONE_SPICE_LINE = /^\s*[.*][A-Za-z*\\\/]/;

/**
 * The record length byte precedes each text chunk; when a chunk is 32..126
 * bytes long that byte is itself printable and contaminates the extracted run
 * (e.g. `)` glued before `.SUBCKT`). Directive keywords are unambiguous, so
 * strip exactly one junk char when it directly abuts a dot-directive.
 */
function stripLengthByte(line: string): string {
  return line.replace(/^[\x20-\x7e](?=\.(?:subckt|ends|model|include|lib|param|func|step)\b)/i, '');
}

/**
 * Extract PSpice-looking text (macros, models, comments) from a .TSC file.
 * Records inside .SUBCKT/.ENDS blocks are kept verbatim (device lines do not
 * start with a directive marker); outside blocks only directive/comment lines.
 */
export async function extractSpiceFromTsc(file: string): Promise<{ file: string; lines: string[] }> {
  const buf = await readFile(file);
  if (!isTscBuffer(buf)) throw new Error(`Not a TSC file (bad magic): ${file}`);
  const strict = parseTscTextRecords(buf);
  const records = strict.length >= 3 ? strict.map((r) => r.text) : extractTextRecords(buf);
  const lines: string[] = [];
  let inBlock = false;
  for (const rec of records) {
    for (const raw of rec.split(/[\r\n]+/)) {
      const t = stripLengthByte(raw.trim());
      if (!t) continue;
      // short runs (4-5 chars) are only kept when they look like a directive
      // or comment — otherwise binary noise leaks into subcircuit bodies
      if (t.length < 6 && !/^[.*][A-Za-z]/.test(t)) continue;
      if (/^\.subckt\b/i.test(t)) {
        inBlock = true;
        lines.push(t);
        continue;
      }
      if (/^\.ends\b/i.test(t)) {
        inBlock = false;
        lines.push(t);
        continue;
      }
      if (inBlock) {
        lines.push(t);
        continue;
      }
      if (STANDALONE_SPICE_LINE.test(t)) lines.push(t);
    }
  }
  return { file, lines };
}

export interface TldEntry {
  file: string;
  vendor: string;
  name: string;
  pins: string[];
  category: string | null;
  comment: string | null;
  /** true if the matching .lib body is TI-encrypted */
  encrypted: boolean;
}

/**
 * Parse a .tld TINA library description (plain text index):
 *   line 1: vendor
 *   line 2: SUBCKT <name> <pins...>  Texas:<name>  [Category]  ; comment
 *   ...
 */
export async function parseTld(file: string): Promise<TldEntry | null> {
  const text = await readFile(file, 'utf8');
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const subckt = lines.find((l) => /^SUBCKT\b/i.test(l));
  if (!subckt) return null;
  const rest = subckt.replace(/^SUBCKT\s+/i, '');
  const tokens = rest.split(/\s+/);
  const name = tokens.shift() ?? '';
  // trailing metadata: token containing ':' is vendor:name, '[Cat]' is category, ';...' comment
  const pins: string[] = [];
  let category: string | null = null;
  let comment: string | null = null;
  for (const tok of tokens) {
    const cat = /^\[(.+)\]$/.exec(tok);
    if (cat) {
      category = cat[1]!;
      continue;
    }
    if (tok.startsWith(';')) {
      comment = tok.slice(1).trim();
      continue;
    }
    if (tok.includes(':')) continue; // vendor tag
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(tok)) pins.push(tok);
  }
  const libFile = file.replace(/\.tld$/i, '.lib');
  let encrypted = false;
  try {
    const head = await readFile(libFile).then((b) => b.subarray(0, 24).toString('latin1'));
    encrypted = head.includes('Encrypted Library');
  } catch {
    encrypted = false; // no .lib sibling
  }
  const vendorLine = lines[0] ?? '';
  return { file, vendor: vendorLine.trim(), name, pins, category, comment, encrypted };
}

/** Scan a directory (non-recursive by default) for .tld library indexes. */
export async function inventoryTldDir(dir: string): Promise<TldEntry[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const out: TldEntry[] = [];
  for (const ent of entries) {
    if (!ent.isFile() || !/\.tld$/i.test(ent.name)) continue;
    const parsed = await parseTld(path.join(dir, ent.name));
    if (parsed) out.push(parsed);
  }
  return out;
}
