/**
 * TINA .TSM（OBSS 宏容器）解析（纯静态，离线）。
 *
 * TSM 不是加密格式——明文容器，按记录存放：
 *   b"\x00"*5 + 1 字节长度(含结尾 NUL) + ASCII 文本 + NUL
 * （第一条记录的结尾 NUL 与下一条记录的 5 个 NUL 重叠，记录链连续。）
 * 记录之外是符号图形/坐标等二进制段，不解析。
 *
 * 移植自 TINA-RE scripts/tsm_parse.py（34 个安装目录 TSM 实测覆盖，
 * 格式文档见 TINA-RE docs/tsm-format.md）。符号/引脚信息为后续
 * 符号转换用途保留原始记录列表。
 */

const MAGIC = 'OBSS';

export interface TsmRecord {
  offset: number;
  end: number;
  text: string;
}

export interface TsmMeta {
  type: string | null;
  version: string | null;
  date: string | null;
  creator: string | null;
  copyright: string | null;
}

export interface TsmParseResult {
  meta: TsmMeta;
  /** 全部文本记录（SPICE 网表行 / 注释 / VHDL 描述等） */
  records: TsmRecord[];
  /** .SUBCKT … .ENDS 网表块（记录子序列；空数组 = 无网表的符号宏） */
  netlist: TsmRecord[];
}

export function isTsmContainer(data: Uint8Array): boolean {
  return (
    data.length >= 4 &&
    String.fromCharCode(data[0]!, data[1]!, data[2]!, data[3]!) === MAGIC
  );
}

/** 头部元数据：魔数后前若干段可打印 NUL 结尾字符串（宽容扫描）。 */
function parseMeta(data: Uint8Array): TsmMeta {
  const head = data.slice(4, 0x400);
  const strings: string[] = [];
  let i = 0;
  while (i < head.length && strings.length < 12) {
    let j = i;
    while (j < head.length && head[j]! >= 32 && head[j]! < 127) j++;
    if (j - i >= 3) {
      strings.push(String.fromCharCode(...head.slice(i, j)).trim());
      i = j;
    } else {
      i++;
    }
  }
  return {
    type: strings[0] ?? null,
    version: strings[1] ?? null,
    date: strings[2] ?? null,
    creator: strings[3] ?? null,
    copyright: strings[4] ?? null,
  };
}

function printable(data: Uint8Array): boolean {
  if (data.length === 0) return false;
  for (const b of data) if (b < 32 || b >= 127) return false;
  return true;
}

/** 提取文本记录：5×NUL + len(含 NUL) + text + NUL。 */
function extractRecords(data: Uint8Array): TsmRecord[] {
  const out: TsmRecord[] = [];
  const n = data.length;
  let i = 0;
  while (i < n - 7) {
    let isSep = true;
    for (let k = 0; k < 5; k++) if (data[i + k] !== 0) { isSep = false; break; }
    if (isSep) {
      const j = i + 5;
      const len = data[j]!;
      const endOk = j + len < n && data[j + len] === 0;
      if (len >= 2 && len <= 250 && endOk) {
        const body = data.slice(j + 1, j + len);
        if (printable(body)) {
          out.push({ offset: i, end: j + len, text: String.fromCharCode(...body) });
          i = j + len; // 结尾 NUL 是下一条分隔符的第一个 NUL
          continue;
        }
      }
    }
    i++;
  }
  return out;
}

const SUBCKT_RE = /^\s*\.?subckt\b/i;
const ENDS_RE = /^\s*\.ends\b/i;

export function parseTsm(data: Uint8Array): TsmParseResult {
  if (!isTsmContainer(data)) throw new Error('not an OBSS/TSM container');
  const records = extractRecords(data);
  let start = -1;
  for (let i = 0; i < records.length; i++) {
    if (SUBCKT_RE.test(records[i]!.text)) { start = i; break; }
  }
  let netlist: TsmRecord[] = [];
  if (start >= 0) {
    let end = records.length - 1;
    for (let i = start; i < records.length; i++) {
      if (ENDS_RE.test(records[i]!.text)) { end = i; break; }
    }
    netlist = records.slice(start, end + 1);
  }
  return { meta: parseMeta(data), records, netlist };
}

/** 网表块的文本形式（行拼接；无网表返回空字符串）。 */
export function tsmNetlistText(r: TsmParseResult): string {
  return r.netlist.map((x) => x.text).join('\n') + (r.netlist.length ? '\n' : '');
}
