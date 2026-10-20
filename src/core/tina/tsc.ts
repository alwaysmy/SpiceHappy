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

// ---------------------------------------------------------------------------
// 分析参数解码（2026-10-20，task-24）
//
// TSC 尾部有一组 `u8 tag(0x80..) | 0xf2 | u16 n | u32 len | payload` 记录，
// 存的是分析/仿真设置。用 tina-export oracle 对 20 个真实样例做字段拟合得到：
//   0x82f2 +8  : AC 起始频率（double），+40 : AC 终止频率（double），
//                +0 : AC 总点数（u16，TINA 默认 100）
//   0x83f2 +14 : TRAN 终止时间（double）；+6 : tstart（double）；
//                +3 : UIC 标志字节（1=关，0/2=开）；TINA 导出步长 = stop/500
//   0x8cf2 +176: TRAN 最大步长 tmax（double；1e10 为“未设置”哨兵）
//   0x81f2 +4  : DC 扫描起点（double），+20 : DC 扫描终点（double）
// AC 的 DEC 点数由“总点数 / 十倍频程数”反推（100 点 / 5 个十倍频程 = 20 等）。
//
// 尚未解码：DC 扫描源名与“分析是否启用”标志（20 个 oracle 样本中源名没有稳定
// 承载字段、启用位也无可分字段）——因此 DC 只解出 start/stop，不自动生成 .DC 卡。
// ---------------------------------------------------------------------------

export interface TscDecodedAnalysis {
  ac?: { points: number; start: number; stop: number; card: string };
  tran?: {
    step: number;
    stop: number;
    /** 起始输出时间（oracle 未给出时为 0）。 */
    tstart: number;
    /** 最大步长；oracle 未给出时 undefined（TSC 里 1e10 表示未设置）。 */
    tmax?: number;
    /** 使用初始条件（UIC）。 */
    uic: boolean;
    /** 旧版本 TSC 的 0x83f2 布局（stop 在 +12 而非 +14）；仅解码成功时置位。 */
    legacyLayout?: true;
    card: string;
  };
  /** 只解出数值，未确认扫描源/启用状态；不生成卡片。 */
  dc?: { start: number; stop: number };
  warnings: string[];
}

/** 收集 TSC 尾部分析记录（tag 0x80..0xbf + 0xf2 标记）。 */
function collectAnalysisRecords(buf: Buffer): Map<number, { count: number; payload: Buffer }> {
  const out = new Map<number, { count: number; payload: Buffer }>();
  for (let i = 0; i + 9 <= buf.length; i++) {
    const tag = buf[i]!;
    if (tag < 0x80 || tag > 0xbf) continue;
    if (buf[i + 1] !== 0xf2) continue;
    const count = buf.readUInt16LE(i + 2);
    const len = buf.readUInt32LE(i + 4);
    if (count === 0 || count > 512 || len < 2 || len > 4096 || i + 8 + len > buf.length) continue;
    const next = i + 8 + len;
    const nextOk = next + 2 > buf.length || (buf[next]! >= 0x80 && buf[next]! <= 0xbf && buf[next + 1] === 0xf2);
    if (!nextOk) continue;
    if (!out.has(tag)) out.set(tag, { count, payload: buf.subarray(i + 8, i + 8 + len) });
  }
  return out;
}

function spiceNumber(v: number): string {
  const rounded = Number(v.toPrecision(12));
  if (Math.abs(rounded) >= 1e3 || (Math.abs(rounded) < 1e-3 && rounded !== 0)) return rounded.toExponential().replace('e+', 'e');
  return String(rounded);
}

export function readTscAnalysis(buf: Buffer): TscDecodedAnalysis {
  const records = collectAnalysisRecords(buf);
  const warnings: string[] = [];
  const decoded: TscDecodedAnalysis = { warnings };

  const ac = records.get(0x82);
  if (ac && ac.payload.length >= 48) {
    const start = ac.payload.readDoubleLE(8);
    const stop = ac.payload.readDoubleLE(40);
    const totalPoints = ac.payload.readUInt16LE(0);
    const decades = Math.log10(stop / start);
    if (
      Number.isFinite(start) && Number.isFinite(stop) && start > 0 && stop > start &&
      totalPoints > 0 && Number.isFinite(decades) && decades > 0 && decades <= 12
    ) {
      const points = Math.max(1, Math.min(10_000, Math.floor(totalPoints / decades + 1e-9)));
      decoded.ac = { points, start, stop, card: `.AC DEC ${points} ${spiceNumber(start)} ${spiceNumber(stop)}` };
    } else {
      warnings.push('AC 分析记录存在但字段非法，未生成 .AC 卡');
    }
  }

  const tran = records.get(0x83);
  if (tran && tran.payload.length >= 22) {
    // 两种已知布局：常规 +14，旧版本（921fd9…样本）整体前移 2 字节 → +12。
    // 依次尝试，取第一个落在合法范围内的 stop（避免把 flags 字节误读成时间）。
    let stop = Number.NaN;
    let stopOffset = 14;
    for (const offset of [14, 12]) {
      if (tran.payload.length < offset + 8) continue;
      const v = tran.payload.readDoubleLE(offset);
      // 排除 +14 落在旧布局时读出的次正规垃圾（~1e-310）；真实时间 >= 1e-15。
      if (Number.isFinite(v) && v >= 1e-15 && v < 1e6) { stop = v; stopOffset = offset; break; }
    }
    const tstartOffset = stopOffset === 14 ? 6 : 4;
    const rawTstart = tran.payload.length >= tstartOffset + 8 ? tran.payload.readDoubleLE(tstartOffset) : 0;
    const tstart = Number.isFinite(rawTstart) && rawTstart >= 1e-15 && rawTstart < stop ? rawTstart : 0;
    const uic = tran.payload.length >= 4 && tran.payload[3] !== 1;
    const tmaxRecord = records.get(0x8c);
    let tmax: number | undefined;
    if (tmaxRecord && tmaxRecord.payload.length >= 184) {
      const raw = tmaxRecord.payload.readDoubleLE(176);
      // TSC 用 1e10 表示“最大步长未设置”（oracle 不导出 tmax）。
      if (Number.isFinite(raw) && raw > 0 && raw < 1e9 && raw < stop) tmax = raw;
    }
    if (Number.isFinite(stop) && stop > 0) {
      const step = stop / 500;
      const parts = [spiceNumber(step), spiceNumber(stop)];
      if (tstart > 0 || tmax !== undefined) parts.push(spiceNumber(tstart));
      if (tmax !== undefined) parts.push(spiceNumber(tmax));
      if (uic) parts.push('UIC');
      decoded.tran = {
        step, stop, tstart, uic,
        ...(tmax !== undefined ? { tmax } : {}),
        ...(stopOffset !== 14 ? { legacyLayout: true as const } : {}),
        card: `.TRAN ${parts.join(' ')}`,
      };
    } else {
      warnings.push('TRAN 分析记录布局未识别（不同 TSC 版本），未生成 .TRAN 卡');
    }
  }

  const dc = records.get(0x81);
  if (dc && dc.payload.length >= 28) {
    const start = dc.payload.readDoubleLE(4);
    const stop = dc.payload.readDoubleLE(20);
    if (Number.isFinite(start) && Number.isFinite(stop) && stop > start) decoded.dc = { start, stop };
  }

  return decoded;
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
