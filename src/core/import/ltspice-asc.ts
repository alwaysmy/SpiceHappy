/**
 * LTspice `.asc` 原理图 → SPICE 网表 导入器（v1，平面图）。
 *
 * 记录：Version / SHEET / SYMBOL / SYMATTR / WIRE / FLAG / TEXT（含 `!`/`.` 指令）。
 * 引脚：优先本机 LTspice `lib/sym/*.asy`（PIN + PINATTR SpiceOrder），否则内置最小 pin map
 * （R/C/L/V/I/D/LED/NPN/PNP/NMOS/PMOS/E/G/F/H/GND）。
 *
 * 朝向变换（5934 个语料实例实测 99.6%–100% 引脚命中；锚点 + 变换后的局部坐标）：
 *   R0:(x,y) R90:(-y,x) R180:(-x,-y) R270:(y,-x)
 *   M0:(-x,y) M90:(y,x)  M180:(x,-y) M270:(-y,-x)
 *
 * 网表约定（与 LTspice `-netlist` 实测一致）：
 *  - FLAG 命名网络原样保留；`0`/GND 符号 → 节点 0；其余网络自动命名 N001…；
 *  - 器件值 = SYMATTR Value + Value2 + SpiceLine + SpiceLine2 顺序拼接
 *    （Value2 可能是 PWL 续行，也可能是 `AC 1`）；
 *  - Q/M 三引脚符号在节点后补衬底/体节点 0（四引脚符号原样）；
 *  - D/LED/Q/M 未声明模型库时自动补 `.lib <ltspice>/lib/cmp/standard.{dio,bjt,mos}`；
 *  - TEXT 指令去掉 `!`；指令体内字面 `\n` 拆成多条卡片；`!;` 视为注释。
 *
 * fail-closed：未知符号 / 层次图（IOPIN、Prefix X）/ 总线（FLAG 含 `[`）/ 多页 /
 * 未连接引脚（默认）直接抛 AscImportError，不静默生成不完整网表。
 */
import { createHash } from 'node:crypto';
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// ---------------------------------------------------------------------------
// 公共类型
// ---------------------------------------------------------------------------

export interface AscImportOptions {
  /** 额外符号目录（优先于自动探测的本机 LTspice 符号目录）。 */
  symbolDirs?: string[];
  /** 显式指定 LTspice 根目录（含 lib/sym、lib/cmp）；不传则自动探测。 */
  ltspiceDir?: string;
  /** 禁用本机 LTspice 符号目录探测（只用内置 pin map），用于 CI/测试。 */
  disableInstalledSymbols?: boolean;
  /** 允许未连接引脚（降级为 warning）；默认 false（fail-closed）。 */
  allowUnconnectedPins?: boolean;
}

export interface AscImportWarning {
  code: string;
  message: string;
  line?: number;
}

export interface AscComponentReport {
  name: string;
  symbol: string;
  device: string;
  value: string;
  /** 引脚名 → 节点名（按 SpiceOrder）。 */
  pins: Record<string, string>;
  line: number;
}

export interface AscNetReport {
  name: string;
  connections: string[];
}

export interface AscImportReport {
  source: string;
  version: string | null;
  sheet: { page: number; width: number; height: number } | null;
  componentCount: number;
  netCount: number;
  deviceCounts: Record<string, number>;
  components: AscComponentReport[];
  nets: AscNetReport[];
  directives: string[];
  libraryDirectives: string[];
  warnings: AscImportWarning[];
  symbolSources: Record<string, 'asy' | 'builtin'>;
  unconnectedPins: string[];
  netlistSha256: string;
}

export interface AscImportResult {
  netlist: string;
  report: AscImportReport;
}

export type AscImportErrorCode =
  | 'PARSE'
  | 'UNKNOWN_SYMBOL'
  | 'HIERARCHY'
  | 'BUS'
  | 'MULTI_PAGE'
  | 'UNCONNECTED_PIN'
  | 'UNSUPPORTED_DEVICE'
  | 'MISSING_ATTRIBUTE'
  | 'NO_COMPONENTS';

export class AscImportError extends Error {
  readonly code: AscImportErrorCode;
  readonly detail: Record<string, unknown>;

  constructor(code: AscImportErrorCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'AscImportError';
    this.code = code;
    this.detail = detail;
  }
}

// ---------------------------------------------------------------------------
// 符号定义 / 内置 pin map
// ---------------------------------------------------------------------------

export interface SymbolPin {
  name: string;
  x: number;
  y: number;
  order: number;
}

export interface SymbolDef {
  name: string;
  prefix: string;
  defaultValue: string | null;
  pins: SymbolPin[];
  source: 'asy' | 'builtin';
}

type BuiltinDef = Omit<SymbolDef, 'name' | 'source'>;

/** 内置最小 pin map（坐标/引脚序取自 LTspice XVII lib/sym 标准符号）。 */
const BUILTIN_SYMBOLS: Record<string, BuiltinDef> = {
  res: { prefix: 'R', defaultValue: 'R', pins: [{ name: 'A', x: 16, y: 16, order: 1 }, { name: 'B', x: 16, y: 96, order: 2 }] },
  cap: { prefix: 'C', defaultValue: 'C', pins: [{ name: 'A', x: 16, y: 0, order: 1 }, { name: 'B', x: 16, y: 64, order: 2 }] },
  ind: { prefix: 'L', defaultValue: 'L', pins: [{ name: 'A', x: 16, y: 16, order: 1 }, { name: 'B', x: 16, y: 96, order: 2 }] },
  voltage: { prefix: 'V', defaultValue: 'V', pins: [{ name: '+', x: 0, y: 16, order: 1 }, { name: '-', x: 0, y: 96, order: 2 }] },
  current: { prefix: 'I', defaultValue: 'I', pins: [{ name: '+', x: 0, y: 0, order: 1 }, { name: '-', x: 0, y: 80, order: 2 }] },
  diode: { prefix: 'D', defaultValue: 'D', pins: [{ name: '+', x: 16, y: 0, order: 1 }, { name: '-', x: 16, y: 64, order: 2 }] },
  led: { prefix: 'D', defaultValue: 'D', pins: [{ name: '+', x: 16, y: 0, order: 1 }, { name: '-', x: 16, y: 64, order: 2 }] },
  npn: {
    prefix: 'Q',
    defaultValue: 'NPN',
    pins: [
      { name: 'C', x: 64, y: 0, order: 1 },
      { name: 'B', x: 0, y: 48, order: 2 },
      { name: 'E', x: 64, y: 96, order: 3 },
    ],
  },
  pnp: {
    prefix: 'Q',
    defaultValue: 'PNP',
    pins: [
      { name: 'C', x: 64, y: 0, order: 1 },
      { name: 'B', x: 0, y: 48, order: 2 },
      { name: 'E', x: 64, y: 96, order: 3 },
    ],
  },
  nmos: {
    prefix: 'M',
    defaultValue: 'NMOS',
    pins: [
      { name: 'D', x: 48, y: 0, order: 1 },
      { name: 'G', x: 0, y: 80, order: 2 },
      { name: 'S', x: 48, y: 96, order: 3 },
    ],
  },
  pmos: {
    prefix: 'M',
    defaultValue: 'PMOS',
    pins: [
      { name: 'D', x: 48, y: 0, order: 1 },
      { name: 'G', x: 0, y: 80, order: 2 },
      { name: 'S', x: 48, y: 96, order: 3 },
    ],
  },
  e: {
    prefix: 'E',
    defaultValue: 'E',
    pins: [
      { name: '+', x: 0, y: 16, order: 1 },
      { name: '-', x: 0, y: 96, order: 2 },
      { name: 'P', x: -48, y: 32, order: 3 },
      { name: 'N', x: -48, y: 80, order: 4 },
    ],
  },
  g: {
    prefix: 'G',
    defaultValue: 'G',
    pins: [
      { name: '+', x: 0, y: 96, order: 1 },
      { name: '-', x: 0, y: 16, order: 2 },
      { name: 'NC+', x: -48, y: 32, order: 3 },
      { name: 'NC-', x: -48, y: 80, order: 4 },
    ],
  },
  f: { prefix: 'F', defaultValue: 'F', pins: [{ name: '+', x: 0, y: 0, order: 1 }, { name: '-', x: 0, y: 80, order: 2 }] },
  h: { prefix: 'H', defaultValue: 'H', pins: [{ name: '+', x: 0, y: 16, order: 1 }, { name: '-', x: 0, y: 96, order: 2 }] },
};

/** 接地符号名（不是器件，引脚并入节点 0）。 */
const GROUND_SYMBOLS = new Set(['gnd', 'ground', 'agnd', 'dgnd']);

const BUILTIN_GROUND: SymbolDef = {
  name: 'gnd',
  prefix: '',
  defaultValue: null,
  pins: [{ name: '0', x: 0, y: 0, order: 1 }],
  source: 'builtin',
};

/** 器件字母 → 允许的引脚数（Q/M 允许 3 或 4）。 */
const DEVICE_PIN_COUNTS: Record<string, number[]> = {
  R: [2], C: [2], L: [2], V: [2], I: [2], D: [2],
  E: [4], G: [4], F: [2], H: [2], Q: [3, 4], M: [3, 4],
};

/** 需要标准模型库的器件字母 → LTspice lib/cmp 文件名。 */
const STANDARD_LIB: Record<string, string> = { D: 'standard.dio', Q: 'standard.bjt', M: 'standard.mos' };

const ORIENT_TRANSFORMS: Record<string, (p: { x: number; y: number }) => { x: number; y: number }> = {
  R0: (p) => ({ x: p.x, y: p.y }),
  R90: (p) => ({ x: -p.y, y: p.x }),
  R180: (p) => ({ x: -p.x, y: -p.y }),
  R270: (p) => ({ x: p.y, y: -p.x }),
  M0: (p) => ({ x: -p.x, y: p.y }),
  M90: (p) => ({ x: p.y, y: p.x }),
  M180: (p) => ({ x: p.x, y: -p.y }),
  M270: (p) => ({ x: -p.y, y: -p.x }),
};

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

class UnionFind {
  private readonly parent: number[] = [];
  private readonly rank: number[] = [];

  add(): number {
    this.parent.push(this.parent.length);
    this.rank.push(0);
    return this.parent.length - 1;
  }

  find(id: number): number {
    let root = id;
    while (this.parent[root] !== root) root = this.parent[root]!;
    let cur = id;
    while (this.parent[cur] !== root) {
      const next = this.parent[cur]!;
      this.parent[cur] = root;
      cur = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    let ra = this.find(a);
    let rb = this.find(b);
    if (ra === rb) return;
    if (this.rank[ra]! < this.rank[rb]!) [ra, rb] = [rb, ra];
    this.parent[rb] = ra;
    if (this.rank[ra] === this.rank[rb]) this.rank[ra]! += 1;
  }
}

const pointKey = (x: number, y: number): string => `${x},${y}`;

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** 从 .asy 文本解析引脚/前缀/默认值；无 SpiceOrder 引脚被忽略。 */
export function parseAsySymbol(text: string, name: string): SymbolDef | null {
  const pins: SymbolPin[] = [];
  let pending: { x: number; y: number; pinName: string | null } | null = null;
  let prefix = '';
  let defaultValue: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const pin = /^PIN\s+(-?\d+)\s+(-?\d+)\s+(\S+)\s+(-?\d+)$/i.exec(line);
    if (pin) {
      pending = { x: Number(pin[1]), y: Number(pin[2]), pinName: null };
      continue;
    }
    if (pending) {
      const pinName = /^PINATTR\s+PinName\s+(.+)$/i.exec(line);
      if (pinName) { pending.pinName = pinName[1]!.trim(); continue; }
      const order = /^PINATTR\s+SpiceOrder\s+(\d+)/i.exec(line);
      if (order) {
        pins.push({ name: pending.pinName ?? `pin${order[1]}`, x: pending.x, y: pending.y, order: Number(order[1]) });
        pending = null;
        continue;
      }
    }
    const pr = /^SYMATTR\s+Prefix\s+(\S+)/i.exec(line);
    if (pr) prefix = pr[1]!;
    const dv = /^SYMATTR\s+Value\s+(.+)$/i.exec(line);
    if (dv && defaultValue === null) defaultValue = dv[1]!.trim();
  }
  if (pins.length === 0) return null;
  return { name, prefix, defaultValue, pins: pins.sort((a, b) => a.order - b.order), source: 'asy' };
}

function builtinSymbol(name: string): SymbolDef | null {
  if (GROUND_SYMBOLS.has(name.toLowerCase())) return { ...BUILTIN_GROUND, name };
  const def = BUILTIN_SYMBOLS[name.toLowerCase()];
  if (!def) return null;
  return { name, prefix: def.prefix, defaultValue: def.defaultValue, pins: def.pins, source: 'builtin' };
}

function deviceLetterForPrefix(prefix: string): string | null {
  if (!prefix) return null;
  const first = prefix[0]!.toUpperCase();
  if (first === 'Q' || first === 'M') return first;
  return 'RCLVIDEGFH'.includes(first) ? first : null;
}

// ---------------------------------------------------------------------------
// 符号目录探测
// ---------------------------------------------------------------------------

function knownLtspiceRoots(): string[] {
  const roots: string[] = [];
  const add = (p: string | undefined): void => {
    if (p && !roots.includes(p)) roots.push(p);
  };
  add(process.env['SPICEHAPPY_LTSPICE_DIR']);
  if (process.env['LOCALAPPDATA']) {
    add(path.join(process.env['LOCALAPPDATA'], 'LTspice'));
    add(path.join(process.env['LOCALAPPDATA'], 'Programs', 'ADI', 'LTspice'));
  }
  if (process.env['PROGRAMFILES']) {
    add(path.join(process.env['PROGRAMFILES'], 'LTC', 'LTspiceXVII'));
    add(path.join(process.env['PROGRAMFILES'], 'ADI', 'LTspice'));
  }
  if (process.env['PROGRAMFILES(X86)']) {
    add(path.join(process.env['PROGRAMFILES(X86)'], 'LTC', 'LTspiceXVII'));
    add(path.join(process.env['PROGRAMFILES(X86)'], 'ADI', 'LTspice'));
  }
  return roots;
}

async function resolveSymbolDirs(opts: AscImportOptions, schematicDir?: string): Promise<string[]> {
  const dirs: string[] = [];
  const push = (d: string): void => {
    const resolved = path.resolve(d);
    if (!dirs.includes(resolved)) dirs.push(resolved);
  };
  for (const d of opts.symbolDirs ?? []) push(d);
  if (schematicDir) {
    for (const candidate of [path.join(schematicDir, 'sym'), schematicDir]) {
      if (await exists(candidate)) push(candidate);
    }
  }
  if (opts.disableInstalledSymbols !== true) {
    for (const d of (process.env['SPICEHAPPY_LTSPICE_SYM_DIRS'] ?? '').split(path.delimiter).map((s) => s.trim()).filter(Boolean)) push(d);
    if (opts.ltspiceDir) push(path.join(opts.ltspiceDir, 'lib', 'sym'));
    else for (const root of knownLtspiceRoots()) push(path.join(root, 'lib', 'sym'));
  }
  const existing: string[] = [];
  for (const d of dirs) if (await exists(d)) existing.push(d);
  return existing;
}

async function resolveLtspiceLibCmpDir(opts: AscImportOptions): Promise<string | null> {
  const roots = opts.ltspiceDir ? [opts.ltspiceDir] : knownLtspiceRoots();
  for (const root of roots) {
    const cmp = path.join(root, 'lib', 'cmp');
    if (await exists(path.join(cmp, 'standard.dio'))) return cmp;
  }
  return null;
}

class SymbolResolver {
  private readonly listings = new Map<string, Map<string, string> | null>();
  private readonly cache = new Map<string, SymbolDef | null>();

  constructor(private readonly dirs: string[], private readonly predefined?: Map<string, string>) {}

  private async listing(dir: string): Promise<Map<string, string> | null> {
    if (!this.listings.has(dir)) {
      try {
        const entries = await readdir(dir, { withFileTypes: true });
        const map = new Map<string, string>();
        for (const e of entries) {
          if (!e.isFile() || !e.name.toLowerCase().endsWith('.asy')) continue;
          map.set(e.name.slice(0, -4).toLowerCase(), path.join(dir, e.name));
        }
        this.listings.set(dir, map);
      } catch {
        this.listings.set(dir, null);
      }
    }
    return this.listings.get(dir) ?? null;
  }

  async resolve(symbolName: string): Promise<SymbolDef | null> {
    const key = symbolName.toLowerCase();
    if (this.cache.has(key)) return this.cache.get(key) ?? null;
    const predefinedText = this.predefined?.get(key);
    if (predefinedText !== undefined) {
      const parsed = parseAsySymbol(predefinedText, symbolName);
      this.cache.set(key, parsed);
      return parsed;
    }
    const base = key.split(/[\\/]/).at(-1)!;
    for (const dir of this.dirs) {
      const file = (await this.listing(dir))?.get(base);
      if (!file) continue;
      const parsed = parseAsySymbol(await readFile(file, 'latin1'), symbolName);
      if (parsed) { this.cache.set(key, parsed); return parsed; }
    }
    const builtin = builtinSymbol(symbolName);
    this.cache.set(key, builtin);
    return builtin;
  }
}

// ---------------------------------------------------------------------------
// .asc 记录解析
// ---------------------------------------------------------------------------

interface RawSymbol {
  symbol: string;
  x: number;
  y: number;
  orient: string;
  line: number;
  attrs: Map<string, string>;
}

interface RawWire { a: { x: number; y: number }; b: { x: number; y: number }; line: number }
interface RawFlag { at: { x: number; y: number }; name: string; line: number }
interface RawDirective { text: string; line: number }

const TEXT_ALIGN_TOKENS = new Set(['left', 'right', 'center', 'top', 'bottom', 'vleft', 'vright', 'vtop', 'vbottom']);

interface ParsedAsc {
  version: string | null;
  sheets: Array<{ page: number; width: number; height: number }>;
  symbols: RawSymbol[];
  wires: RawWire[];
  flags: RawFlag[];
  directives: RawDirective[];
  hasIopin: boolean;
}

export function parseAscRecords(text: string): ParsedAsc {
  const version = /^\s*Version\s+(\S+)/im.exec(text)?.[1] ?? null;
  const sheets: ParsedAsc['sheets'] = [];
  const symbols: RawSymbol[] = [];
  const wires: RawWire[] = [];
  const flags: RawFlag[] = [];
  const directives: RawDirective[] = [];
  let hasIopin = false;
  let current: RawSymbol | null = null;
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const lineNo = i + 1;

    if (/^IOPIN\b/i.test(line)) { hasIopin = true; continue; }

    const sheet = /^SHEET\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)/i.exec(line);
    if (sheet) { sheets.push({ page: Number(sheet[1]), width: Number(sheet[2]), height: Number(sheet[3]) }); continue; }

    const sym = /^SYMBOL\s+(\S+)\s+(-?\d+)\s+(-?\d+)(?:\s+(\S+))?/i.exec(line);
    if (sym) {
      current = { symbol: sym[1]!, x: Number(sym[2]), y: Number(sym[3]), orient: (sym[4] ?? 'R0').toUpperCase(), line: lineNo, attrs: new Map() };
      symbols.push(current);
      continue;
    }

    const attr = /^SYMATTR\s+(\S+)(?:\s+(.*))?$/i.exec(line);
    if (attr && current) { current.attrs.set(attr[1]!.toLowerCase(), (attr[2] ?? '').trim()); continue; }

    const wire = /^WIRE\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)/i.exec(line);
    if (wire) {
      current = null;
      wires.push({ a: { x: Number(wire[1]), y: Number(wire[2]) }, b: { x: Number(wire[3]), y: Number(wire[4]) }, line: lineNo });
      continue;
    }

    const flag = /^FLAG\s+(-?\d+)\s+(-?\d+)\s+(\S+)/i.exec(line);
    if (flag) {
      current = null;
      flags.push({ at: { x: Number(flag[1]), y: Number(flag[2]) }, name: flag[3]!, line: lineNo });
      continue;
    }

    const textRec = /^TEXT\s+(-?\d+)\s+(-?\d+)\s+(.+)$/i.exec(line);
    if (textRec) {
      current = null;
      const tokens = textRec[3]!.trim().split(/\s+/).filter(Boolean);
      let k = 0;
      while (k < tokens.length && (TEXT_ALIGN_TOKENS.has(tokens[k]!.toLowerCase()) || /^\d+$/.test(tokens[k]!))) k++;
      const body = tokens.slice(k).join(' ');
      if (!body) continue;
      if (body.startsWith('!')) {
        const content = body.slice(1).trim();
        // `!;...` = 注释；`!*.ac ...` = 被注释掉的指令（LTspice 导出为 `*` 注释行）——均跳过。
        if (!content || content.startsWith(';') || content.startsWith('*')) continue;
        for (const card of splitDirectiveCards(content)) directives.push({ text: card, line: lineNo });
      } else if (body.startsWith('.')) {
        for (const card of splitDirectiveCards(body)) directives.push({ text: card, line: lineNo });
      }
      continue;
    }

    // 图形/窗口记录：WINDOW 属于前一个 SYMBOL（其后仍可能跟 SYMATTR），不能切断属性归属；
    // 其余图形记录与符号无关，清空 current。
    const window = /^WINDOW\b/i.test(line);
    if (window) continue;
    if (/^(LINE|RECTANGLE|CIRCLE|ARC|DATAFLAG)\b/i.test(line)) { current = null; continue; }
  }

  return { version, sheets, symbols, wires, flags, directives, hasIopin };
}

/** 指令体内字面 `\n`（LTspice 多卡片 TEXT）拆成多条卡片。 */
export function splitDirectiveCards(body: string): string[] {
  return body.split(/\\n/).flatMap((p) => p.split(/\r?\n/)).map((s) => s.trim()).filter(Boolean);
}

// ---------------------------------------------------------------------------
// 主导入
// ---------------------------------------------------------------------------

export interface ImportAscTextOptions extends AscImportOptions {
  /** 来源路径（报告/符号目录定位用）。 */
  source?: string;
  /** 预置 .asy 文本（key 为小写符号名），用于测试/无文件系统场景。 */
  predefinedSymbols?: Map<string, string>;
}

interface DeviceBuild {
  raw: RawSymbol;
  def: SymbolDef;
  letter: string;
  ref: string;
  valueText: string;
  /** 引脚（按 SpiceOrder）与绝对坐标。 */
  pins: Array<{ pin: SymbolPin; abs: { x: number; y: number } }>;
}

/** 从 .asc 文本导入（异步：可能读取 .asy / lib 目录探测）。 */
export async function importLtspiceAscText(text: string, opts: ImportAscTextOptions = {}): Promise<AscImportResult> {
  const source = opts.source ?? '<inline .asc>';
  // LTspice 用本地 ANSI 编码保存 .asc：µ 是单字节 0xB5（latin1 解码为 U+00B5）；
  // 若调用方按 UTF-8 解码会得到 "Âµ"。统一规范成 SPICE 的 u。
  const normalized = text.replace(/^\uFEFF/, '').replace(/\u0000/g, '').replace(/\u00c2\u00b5/g, 'u').replace(/\u00b5/g, 'u');
  const parsed = parseAscRecords(normalized);
  const warnings: AscImportWarning[] = [];

  if (parsed.hasIopin) {
    throw new AscImportError('HIERARCHY', '检测到 IOPIN（层次图/图纸端口）——v1 不支持层次原理图', {});
  }
  if (parsed.sheets.length > 1) {
    throw new AscImportError('MULTI_PAGE', `检测到 ${parsed.sheets.length} 个 SHEET（多页原理图）——v1 只支持单页`, { sheets: parsed.sheets.length });
  }
  for (const flag of parsed.flags) {
    if (/[\[\]]/.test(flag.name)) {
      throw new AscImportError('BUS', `总线网络名不支持：${flag.name}（FLAG 含 [ ]）`, { name: flag.name, line: flag.line });
    }
  }
  if (parsed.symbols.length === 0) {
    throw new AscImportError('NO_COMPONENTS', '原理图中没有 SYMBOL 记录（不是有效的 LTspice .asc？）', {});
  }

  const schematicDir = source !== '<inline .asc>' ? path.dirname(path.resolve(source)) : undefined;
  const dirs = await resolveSymbolDirs(opts, schematicDir);
  const resolver = new SymbolResolver(dirs, opts.predefinedSymbols);
  const defs = new Map<string, SymbolDef | null>();
  const symbolSources: Record<string, 'asy' | 'builtin'> = {};
  for (const raw of parsed.symbols) {
    const key = raw.symbol.toLowerCase();
    if (defs.has(key)) continue;
    const def = await resolver.resolve(raw.symbol);
    defs.set(key, def);
    if (def) symbolSources[raw.symbol] = def.source;
  }

  // ---- 设备构建 ----
  const devices: DeviceBuild[] = [];
  const refs = new Set<string>();
  for (const raw of parsed.symbols) {
    const def = defs.get(raw.symbol.toLowerCase()) ?? null;
    if (!def) {
      throw new AscImportError('UNKNOWN_SYMBOL', `未知符号 "${raw.symbol}"（本机 LTspice lib/sym 与内置 pin map 都找不到；v1 fail-closed）`, {
        symbol: raw.symbol,
        line: raw.line,
      });
    }
    const isGround = GROUND_SYMBOLS.has(raw.symbol.toLowerCase());
    if (isGround) continue; // 接地符号只贡献节点 0，不产生器件行
    const letter = deviceLetterForPrefix(def.prefix);
    if (!letter) {
      const hier = /^x/i.test(def.prefix) || /[\\/]/.test(raw.symbol);
      throw new AscImportError(
        hier ? 'HIERARCHY' : 'UNSUPPORTED_DEVICE',
        hier
          ? `层次/子电路符号 "${raw.symbol}"（Prefix ${def.prefix || '?'}）——v1 不支持层次图`
          : `符号 "${raw.symbol}" 的 Prefix "${def.prefix}" 不属于 v1 支持范围（R/C/L/V/I/D/Q/M/E/G/F/H）`,
        { symbol: raw.symbol, prefix: def.prefix, line: raw.line },
      );
    }
    if (!DEVICE_PIN_COUNTS[letter]!.includes(def.pins.length)) {
      throw new AscImportError('UNSUPPORTED_DEVICE', `符号 "${raw.symbol}" 有 ${def.pins.length} 个引脚（${letter} 期望 ${DEVICE_PIN_COUNTS[letter]!.join('/')}）`, {
        symbol: raw.symbol,
        pins: def.pins.length,
        line: raw.line,
      });
    }
    const ref = raw.attrs.get('instname')?.trim();
    if (!ref) {
      throw new AscImportError('MISSING_ATTRIBUTE', `符号 "${raw.symbol}"（第 ${raw.line} 行）缺少 SYMATTR InstName`, { symbol: raw.symbol, line: raw.line });
    }
    if (refs.has(ref)) warnings.push({ code: 'DUPLICATE_REF', message: `重复器件名 ${ref}（第 ${raw.line} 行）`, line: raw.line });
    refs.add(ref);

    const transform = ORIENT_TRANSFORMS[raw.orient];
    if (!transform) {
      throw new AscImportError('UNSUPPORTED_DEVICE', `符号 "${raw.symbol}" 的朝向 "${raw.orient}" 不支持（R0/R90/R180/R270/M0/M90/M180/M270）`, {
        symbol: raw.symbol,
        orient: raw.orient,
        line: raw.line,
      });
    }

    // 属性值可能被引号包裹（空值写作 `""`），统一去掉引号后丢弃空串。
    const valueParts = ['value', 'value2', 'spiceline', 'spiceline2']
      .map((k) => raw.attrs.get(k)?.trim())
      .map((v) => (v === undefined ? v : v.replace(/^"(.*)"$/s, '$1').trim()))
      .filter((v): v is string => v !== undefined && v.length > 0);
    let valueText = valueParts.join(' ');
    if (!valueText) {
      if (letter === 'V' || letter === 'I') {
        valueText = '0';
        warnings.push({ code: 'DEFAULT_VALUE', message: `${ref}: 源缺少 Value，按 DC 0 处理`, line: raw.line });
      } else if (def.defaultValue) {
        valueText = def.defaultValue;
        warnings.push({ code: 'DEFAULT_VALUE', message: `${ref}: 缺少 Value，使用符号默认值 "${def.defaultValue}"`, line: raw.line });
      } else {
        throw new AscImportError('MISSING_ATTRIBUTE', `${ref}: 缺少 SYMATTR Value 且符号无默认值`, { ref, line: raw.line });
      }
    }

    devices.push({
      raw,
      def,
      letter,
      ref,
      valueText,
      pins: def.pins.map((pin) => {
        const local = transform(pin);
        return { pin, abs: { x: raw.x + local.x, y: raw.y + local.y } };
      }),
    });
  }

  // ---- 连通性 ----
  const uf = new UnionFind();
  const pointIds = new Map<string, number>();
  const getPoint = (x: number, y: number): number => {
    const key = pointKey(x, y);
    let id = pointIds.get(key);
    if (id === undefined) { id = uf.add(); pointIds.set(key, id); }
    return id;
  };
  const groundId = uf.add();

  for (const w of parsed.wires) uf.union(getPoint(w.a.x, w.a.y), getPoint(w.b.x, w.b.y));

  const onSegment = (x: number, y: number, seg: RawWire): boolean => {
    if (seg.a.x === seg.b.x) return x === seg.a.x && y >= Math.min(seg.a.y, seg.b.y) && y <= Math.max(seg.a.y, seg.b.y);
    if (seg.a.y === seg.b.y) return y === seg.a.y && x >= Math.min(seg.a.x, seg.b.x) && x <= Math.max(seg.a.x, seg.b.x);
    return false;
  };

  // 导线端点落在其它导线内部（T 型结点）→ 连接。
  for (let i = 0; i < parsed.wires.length; i++) {
    for (const end of [parsed.wires[i]!.a, parsed.wires[i]!.b]) {
      const endId = getPoint(end.x, end.y);
      for (let j = 0; j < parsed.wires.length; j++) {
        if (i === j) continue;
        if (onSegment(end.x, end.y, parsed.wires[j]!)) uf.union(endId, getPoint(parsed.wires[j]!.a.x, parsed.wires[j]!.a.y));
      }
    }
  }

  // 引脚点：落在导线（端点/内部）→ 连接；引脚重合由坐标 map 天然同点。
  const pinPoint = (d: DeviceBuild, p: { x: number; y: number }): number => {
    const id = getPoint(p.x, p.y);
    for (const w of parsed.wires) {
      if (onSegment(p.x, p.y, w)) uf.union(id, getPoint(w.a.x, w.a.y));
    }
    return id;
  };
  const devicePins = devices.map((d) => d.pins.map((p) => ({ pin: p.pin, pointId: pinPoint(d, p.abs) })));

  // FLAG：命名网络 / 地。
  for (const flag of parsed.flags) {
    const id = getPoint(flag.at.x, flag.at.y);
    if (flag.name === '0') uf.union(id, groundId);
    else for (const w of parsed.wires) if (onSegment(flag.at.x, flag.at.y, w)) uf.union(id, getPoint(w.a.x, w.a.y));
  }
  // 接地符号：引脚点并入地。
  for (let i = 0; i < parsed.symbols.length; i++) {
    const raw = parsed.symbols[i]!;
    if (!GROUND_SYMBOLS.has(raw.symbol.toLowerCase())) continue;
    // 接地符号的定位点即其唯一引脚坐标（内置 pin map 为 0,0）。
    uf.union(getPoint(raw.x, raw.y), groundId);
  }

  // ---- 分组：根 → 引脚/FLAG ----
  interface Group { pins: Array<{ deviceIndex: number; pinName: string; ref: string }>; flags: string[] }
  const groups = new Map<number, Group>();
  const groupOf = (id: number): Group => {
    const root = uf.find(id);
    let g = groups.get(root);
    if (!g) { g = { pins: [], flags: [] }; groups.set(root, g); }
    return g;
  };
  for (let d = 0; d < devices.length; d++) {
    for (const p of devicePins[d]!) groupOf(p.pointId).pins.push({ deviceIndex: d, pinName: p.pin.name, ref: devices[d]!.ref });
  }
  for (const flag of parsed.flags) {
    const root = uf.find(getPoint(flag.at.x, flag.at.y));
    if (flag.name === '0') continue;
    const g = groups.get(root) ?? groupOf(getPoint(flag.at.x, flag.at.y));
    if (!g.flags.includes(flag.name)) g.flags.push(flag.name);
  }
  const groundRoot = uf.find(groundId);
  if (!groups.has(groundRoot)) groups.set(groundRoot, { pins: [], flags: [] });

  // ---- 命名 ----
  const usedNames = new Set<string>();
  for (const g of groups.values()) for (const f of g.flags) usedNames.add(f);
  let autoCounter = 0;
  const nextAutoName = (): string => {
    let name: string;
    do { autoCounter += 1; name = `N${String(autoCounter).padStart(3, '0')}`; } while (usedNames.has(name) || name === '0');
    usedNames.add(name);
    return name;
  };
  const netName = new Map<number, string>();
  for (const [root, g] of groups) {
    if (root === groundRoot) { netName.set(root, '0'); continue; }
    if (g.flags.length > 1) {
      warnings.push({ code: 'MULTIPLE_FLAG_NAMES', message: `同一网络有多个 FLAG 名称 ${g.flags.join(', ')}，取第一个`, line: 0 });
    }
    netName.set(root, g.flags[0] ?? nextAutoName());
  }

  // ---- 未连接引脚 ----
  const unconnectedPins: string[] = [];
  for (const [root, g] of groups) {
    if (root === groundRoot) continue;
    if (g.pins.length === 1 && g.flags.length === 0) unconnectedPins.push(`${g.pins[0]!.ref}.${g.pins[0]!.pinName}`);
  }
  if (unconnectedPins.length > 0 && opts.allowUnconnectedPins !== true) {
    throw new AscImportError(
      'UNCONNECTED_PIN',
      `存在未连接引脚：${unconnectedPins.slice(0, 8).join(', ')}${unconnectedPins.length > 8 ? ` …（共 ${unconnectedPins.length}）` : ''}；` +
        'v1 对未连接引脚 fail-closed（可加 --allow-unconnected 降级为 warning）',
      { pins: unconnectedPins },
    );
  }
  if (unconnectedPins.length > 0) {
    for (const p of unconnectedPins) warnings.push({ code: 'UNCONNECTED_PIN', message: `未连接引脚 ${p}（按独立网络输出）` });
  }

  // ---- 器件行 ----
  const deviceLines: string[] = [];
  const components: AscComponentReport[] = []; 
  const deviceCounts: Record<string, number> = {};
  for (let d = 0; d < devices.length; d++) {
    const dev = devices[d]!;
    const nodes = devicePins[d]!.map((p) => netName.get(uf.find(p.pointId))!);
    const effectiveNodes = (dev.letter === 'Q' || dev.letter === 'M') && nodes.length === 3 ? [...nodes, '0'] : nodes;
    const line = `${dev.ref} ${effectiveNodes.join(' ')} ${dev.valueText}`.trim();
    deviceLines.push(line);
    deviceCounts[dev.letter] = (deviceCounts[dev.letter] ?? 0) + 1;
    const pins: Record<string, string> = {};
    devicePins[d]!.forEach((p) => { pins[p.pin.name] = netName.get(uf.find(p.pointId))!; });
    components.push({ name: dev.ref, symbol: dev.raw.symbol, device: dev.letter, value: dev.valueText, pins, line: dev.raw.line });
  }

  // ---- 指令 + 标准模型库 ----
  const directives: string[] = [];
  for (const d of parsed.directives) {
    if (!/^\.\s*[a-z]/i.test(d.text)) {
      warnings.push({ code: 'IGNORED_TEXT', message: `忽略非 SPICE 指令文本：${d.text.slice(0, 80)}`, line: d.line });
      continue;
    }
    directives.push(d.text);
  }
  const libraryDirectives: string[] = [];
  const hasUserLib = directives.some((d) => /^\.(lib|include)\b/i.test(d));
  const lettersInUse = new Set(Object.keys(deviceCounts));
  if (!hasUserLib) {
    const libCmp = await resolveLtspiceLibCmpDir(opts);
    for (const letter of ['D', 'Q', 'M'] as const) {
      if (!lettersInUse.has(letter)) continue;
      const file = STANDARD_LIB[letter]!;
      if (libCmp) {
        const abs = path.join(libCmp, file);
        libraryDirectives.push(`.lib ${abs.includes(' ') ? `"${abs}"` : abs}`);
      } else {
        libraryDirectives.push(`.lib ${file}`);
        warnings.push({ code: 'LIB_NOT_FOUND', message: `未找到本机 LTspice lib/cmp，写相对 .lib ${file}（运行环境需能解析 LTspice 标准库）` });
      }
    }
  } else if (lettersInUse.has('D') || lettersInUse.has('Q') || lettersInUse.has('M')) {
    warnings.push({ code: 'USER_LIB', message: '原理图含用户 .lib/.include，未自动补 standard.* 库（模型由原理图负责）' });
  }

  const header = `* LTspice .asc schematic: ${source === '<inline .asc>' ? '(inline)' : path.basename(source)}`;
  const netlist = [header, ...deviceLines, ...directives, ...libraryDirectives, '.end', ''].join('\n');
  const netlistSha256 = createHash('sha256').update(netlist).digest('hex');

  // ---- 报告 ----
  const nets: AscNetReport[] = [];
  for (const [root, g] of groups) {
    const name = netName.get(root)!;
    if (name === '0' && g.pins.length === 0) continue;
    const connections = g.pins.map((p) => `${p.ref}.${p.pinName}`);
    for (const f of g.flags) connections.push(`FLAG:${f}`);
    nets.push({ name, connections });
  }
  nets.sort((a, b) => (a.name === '0' ? -1 : b.name === '0' ? 1 : a.name.localeCompare(b.name)));

  const report: AscImportReport = {
    source,
    version: parsed.version,
    sheet: parsed.sheets[0] ?? null,
    componentCount: devices.length,
    netCount: nets.length,
    deviceCounts,
    components,
    nets,
    directives,
    libraryDirectives,
    warnings,
    symbolSources,
    unconnectedPins,
    netlistSha256,
  };
  return { netlist, report };
}

// ---------------------------------------------------------------------------
// 文件级 API
// ---------------------------------------------------------------------------

export function isAscFile(file: string): boolean {
  return path.extname(file).toLowerCase() === '.asc';
}

/** 读取 .asc（LTspice 用本地 ANSI 编码：按 latin1 解码，µ=0xB5 → u）并导入。 */
export async function importLtspiceAscFile(file: string, opts: AscImportOptions = {}): Promise<AscImportResult> {
  const text = (await readFile(file)).toString('latin1');
  return importLtspiceAscText(text, { ...opts, source: path.resolve(file) });
}

/**
 * 把 `.asc` 输入物化成临时网表（供 sim/run/compare/sweep 直接吃 .asc）。
 * 相对 `.include/.lib` 依赖会从原理图目录复制到临时目录（保持相对路径）。
 */
export async function materializeAscInput(
  input: string,
  opts: AscImportOptions = {},
): Promise<{ netlistPath: string; report: AscImportReport; cleanup: () => Promise<void> } | null> {
  if (!isAscFile(input)) return null;
  const resolvedInput = path.resolve(input);
  const result = await importLtspiceAscFile(resolvedInput, opts);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'spicehappy-asc-'));
  const netlistPath = path.join(dir, `${path.basename(input, path.extname(input))}.cir`);
  await writeFile(netlistPath, result.netlist, 'utf8');
  // 复制相对 include/lib 依赖（保持相对路径），避免临时目录断链。
  const schematicDir = path.dirname(resolvedInput);
  for (const line of result.netlist.split(/\r?\n/)) {
    const m = /^\s*\.(?:include|lib)\s+(.+)$/i.exec(line);
    if (!m) continue;
    const ref = m[1]!.trim().replace(/^["']|["']$/g, '');
    if (!ref || path.isAbsolute(ref)) continue;
    const source = path.resolve(schematicDir, ref);
    if (!(await exists(source))) continue;
    const dest = path.join(dir, ref);
    await mkdir(path.dirname(dest), { recursive: true });
    await copyFile(source, dest);
  }
  return {
    netlistPath,
    report: result.report,
    cleanup: async () => { try { await rm(dir, { recursive: true, force: true }); } catch { /* ignore */ } },
  };
}
