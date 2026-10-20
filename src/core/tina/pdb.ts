/** TINA 封装 pin 名称库（TINA.PCB\*.PDB，ASCII）解析。
 *
 *  格式（实测 TINA 9.3）：`PART=PKG1 PKG2 (1@NAME 2@NAME ...);`，
 *  一个 part 可对应多个封装，每个封装后括号内是 pin 列表；pin 可为
 *  `number@name`（OP-07C）或仅名字、按顺序编号（uA741C、IRFR222）。
 */
export interface PdbPackage {
  name: string;
  pins: Array<{ number: string; name: string }>;
}
export type PdbParts = Map<string, PdbPackage[]>;

const ENTRY_RE = /([^=;\s][^=;]*?)=([^;]*);/g;
const PKG_RE = /([A-Za-z0-9_\-/.+]+)\s*\(([^)]*)\)/g;
const PIN_RE = /([^\s]+)@([^\s]+)/g;

function parsePins(body: string): Array<{ number: string; name: string }> {
  const numbered: Array<{ number: string; name: string }> = [];
  let m: RegExpExecArray | null;
  PIN_RE.lastIndex = 0;
  while ((m = PIN_RE.exec(body))) {
    numbered.push({ number: m[1]!, name: m[2]! });
  }
  if (numbered.length > 0) return numbered;
  // 无编号：按空格顺序编号
  return body
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((name, i) => ({ number: String(i + 1), name }));
}

/** 解析 PDB 文本；同名 part 保留先出现的封装表。 */
export function parseTinaPdb(text: string): PdbParts {
  const parts: PdbParts = new Map();
  ENTRY_RE.lastIndex = 0;
  let e: RegExpExecArray | null;
  while ((e = ENTRY_RE.exec(text))) {
    const part = e[1]!.trim();
    if (!part) continue;
    const body = e[2]!;
    const packages: PdbPackage[] = [];
    PKG_RE.lastIndex = 0;
    let p: RegExpExecArray | null;
    while ((p = PKG_RE.exec(body))) {
      const pins = parsePins(p[2]!);
      if (pins.length > 0) packages.push({ name: p[1]!, pins });
    }
    if (packages.length > 0 && !parts.has(part)) parts.set(part, packages);
  }
  return parts;
}
