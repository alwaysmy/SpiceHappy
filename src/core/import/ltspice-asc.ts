/**
 * LTspice `.asc` 原理图 → SPICE 网表 导入器（v1.1，平面图 + 总线 + 多页 + X 子电路符号）。
 *
 * 记录：Version / SHEET / SYMBOL / SYMATTR / WIRE / FLAG / BUSTAP / TEXT（含 `!`/`.` 指令）。
 * 引脚：优先本机 LTspice `lib/sym/*.asy`（递归查找 basename，PIN + PINATTR SpiceOrder），
 * 否则内置最小 pin map（R/C/L/V/I/D/LED/NPN/PNP/NMOS/PMOS/E/G/F/H/GND）。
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
 * v1.1 新增（均用本机 LTspice `-netlist` 逐行 oracle 校准）：
 *  - **Prefix X 子电路符号**：`X<InstName> <按 SpiceOrder 的节点…> <model> <params>`。
 *    model = 实例 SpiceModel ? 实例 Value ? 符号 SpiceModel ? 符号 Value；params =
 *    SpiceLine / SpiceLine2（实例覆盖符号）；SpiceOrder 空洞按 LTspice 行为生成自动网络；
 *    `ModelFile` → 末尾 `.lib <ModelFile>`。模型名/引脚序无法确定、符号未知 → fail-closed。
 *  - **总线**：`FLAG … B[0:7]`/`B[0..7]` 标记总线（WIRE 为图形总线，不参与电连接）；
 *    `BUSTAP` 把总线接到成员线；成员线上的单比特 FLAG（`B[3]`）就是网络名（LTspice 原样输出，
 *    ngspice 也接受 `B[3]` 形式节点名）。无法确定成员（无成员标签/引脚接在总线上/越界）→ fail-closed。
 *  - **多页**：同一 `.asc` 内多个 `SHEET` 记录 = 平面多页，按页独立坐标平面化合并；
 *    跨页只通过 FLAG 网络名连接（与 LTspice `-netlist` 行为一致）。
 *
 * fail-closed：未知符号 / 层次图（IOPIN、`.asc` 子图符号）/ 无法展开的总线 /
 * 未连接引脚（默认）/ X 符号引脚序缺失或重复。
 */
import { createHash } from 'node:crypto';
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// ---------------------------------------------------------------------------
// 公共类型
// ---------------------------------------------------------------------------

export interface AscImportOptions {
  /** 额外符号目录（优先于自动探测的本机 LTspice 符号目录）。 */
  symbolDirs?: string[];
  /** 显式指定 LTspice 根目录（含 lib/sym、lib/sub、lib/cmp）；不传则自动探测。 */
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
  /** 引脚名 → 节点名（按 SpiceOrder）；X 符号的 SpiceOrder 空洞不列出。 */
  pins: Record<string, string>;
  line: number;
}

export interface AscNetReport {
  name: string;
  connections: string[];
}

/** 总线：`FLAG … NAME[from:to]` 声明的多比特集合；成员网络名 = `NAME[i]`（LTspice 原样）。 */
export interface AscBusReport {
  name: string;
  base: string;
  from: number;
  to: number;
  members: string[];
  /** 实际被成员 FLAG 使用的比特（不含未使用成员）。 */
  usedMembers: string[];
}

/** 一个层次子图实例（父图 `SYMBOL <block>` → 子 `.asc`）。 */
export interface AscHierarchyInstanceReport {
  /** 实例名（SYMATTR InstName，如 U1） */
  ref: string;
  /** 父图中引用的块符号名（如 `child`，或 `xxx.asc`） */
  symbol: string;
  /** 子图文件（相对父图目录，若在目录外则为绝对路径） */
  child: string;
  /** 生成的 `.subckt` 块名 */
  block: string;
  /** 实例所在层（顶层 = 0） */
  depth: number;
  /** 端口：块符号引脚名（pin）↔ 子图端口名/极性 */
  ports: Array<{ pin: string; port: string | null; polarity: string }>;
}

/** 一个层次块定义（`.subckt`）的摘要。 */
export interface AscHierarchyBlockReport {
  name: string;
  ports: string[];
  componentCount: number;
  depth: number;
}

export interface AscHierarchyReport {
  /** 实际最大嵌套深度（顶层 = 0） */
  maxDepth: number;
  instances: AscHierarchyInstanceReport[];
  blocks: AscHierarchyBlockReport[];
}

export interface AscModelFileReport {
  /** 符号上的 ModelFile 原值（LTspice `-netlist` 原样写作 `.lib <raw>`）。 */
  raw: string;
  /** 解析到的绝对路径（用于临时目录物化）；未找到为 null。 */
  resolved: string | null;
  symbols: string[];
}

export interface AscImportReport {
  source: string;
  version: string | null;
  sheet: { page: number; width: number; height: number } | null;
  /** 平面化后的页数（同一 .asc 的多个 SHEET 会合并）。 */
  pages: number;
  componentCount: number;
  netCount: number;
  deviceCounts: Record<string, number>;
  components: AscComponentReport[];
  nets: AscNetReport[];
  buses: AscBusReport[];
  /** 跨文件层次信息（无层次子图时省略）。 */
  hierarchy?: AscHierarchyReport;
  modelFiles: AscModelFileReport[];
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
  | 'BUS_AMBIGUOUS'
  | 'BUS_MEMBER'
  | 'MULTI_PAGE'
  | 'X_MODEL'
  | 'X_PINS'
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
  /** X 子电路符号：SpiceModel（缺省时用 Value 作为模型名）。 */
  spiceModel?: string | null;
  /** X 子电路符号：附加参数（实例属性可覆盖）。 */
  spiceLine?: string | null;
  spiceLine2?: string | null;
  /** X 子电路符号：模型文件（LTspice `-netlist` 写作 `.lib <ModelFile>`）。 */
  modelFile?: string | null;
  /** 解析来源 .asy 路径（模型文件相对路径解析用）；内置符号为 undefined。 */
  asyPath?: string;
  /** .asy 里存在 PIN 记录但缺少 SpiceOrder（节点顺序不可确定，v1.1 fail-closed）。 */
  incompletePins?: boolean;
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

/** 从 .asy 文本解析引脚/前缀/默认值/子电路属性；无 SpiceOrder 引脚被忽略。 */
export function parseAsySymbol(text: string, name: string): SymbolDef | null {
  const pins: SymbolPin[] = [];
  let pinRecords = 0;
  let pending: { x: number; y: number; pinName: string | null } | null = null;
  let prefix = '';
  let defaultValue: string | null = null;
  let spiceModel: string | null = null;
  let spiceLine: string | null = null;
  let spiceLine2: string | null = null;
  let modelFile: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const pin = /^PIN\s+(-?\d+)\s+(-?\d+)\s+(\S+)\s+(-?\d+)$/i.exec(line);
    if (pin) {
      pinRecords += 1;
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
    const attr = /^SYMATTR\s+(\S+)(?:\s+(.*))?$/i.exec(line);
    if (attr) {
      const key = attr[1]!.toLowerCase();
      const value = (attr[2] ?? '').trim();
      if (key === 'prefix') prefix = value;
      else if (key === 'value' && defaultValue === null) defaultValue = value;
      else if (key === 'spicemodel' && spiceModel === null) spiceModel = value;
      else if (key === 'spiceline' && spiceLine === null) spiceLine = value;
      else if (key === 'spiceline2' && spiceLine2 === null) spiceLine2 = value;
      else if (key === 'modelfile' && modelFile === null) modelFile = value;
    }
  }
  if (pinRecords === 0) return null;
  return {
    name,
    prefix,
    defaultValue,
    pins: pins.sort((a, b) => a.order - b.order),
    source: 'asy',
    ...(pins.length < pinRecords ? { incompletePins: true } : {}),
    ...(spiceModel !== null ? { spiceModel } : {}),
    ...(spiceLine !== null ? { spiceLine } : {}),
    ...(spiceLine2 !== null ? { spiceLine2 } : {}),
    ...(modelFile !== null ? { modelFile } : {}),
  };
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

export async function resolveSymbolDirs(opts: AscImportOptions, schematicDir?: string): Promise<string[]> {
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

interface SymbolIndex {
  /** 小写相对路径（用 / 分隔）→ 绝对路径 */
  files: Map<string, string>;
  /** 小写 basename → 绝对路径（可能有多个子目录同名） */
  basenames: Map<string, string[]>;
}

/**
 * 进程级符号索引缓存：`lib/sym` 递归扫描（数千个 .asy）是带本机符号库导入的主要开销
 * （实测约 30–40 ms/次）。同一进程内重复导入（MCP/HTTP 多次 `schematic_import`、测试）
 * 复用索引即可降到毫秒级。不做 mtime 失效：符号库在进程生命周期内变化需重启进程。
 */
const SYMBOL_INDEX_CACHE = new Map<string, SymbolIndex | null>();
/** 进程级 .asy 解析缓存（按绝对路径；使用时只覆盖 name 字段为符号引用名）。 */
const ASY_DEF_CACHE = new Map<string, SymbolDef | null>();

export class SymbolResolver {
  private readonly listings = new Map<string, SymbolIndex | null>();
  private readonly cache = new Map<string, SymbolDef | null>();

  constructor(private readonly dirs: string[], private readonly predefined?: Map<string, string>) {}

  /**
   * 递归索引符号目录：LTspice 按 basename 在 `lib/sym` 全树查找（例如 `ADC/AD4000.asy`
   * 可以被 `SYMBOL AD4000` 引用），v1 只查顶层目录会误报 UNKNOWN_SYMBOL。
   */
  private async listing(dir: string): Promise<SymbolIndex | null> {
    if (!this.listings.has(dir) && SYMBOL_INDEX_CACHE.has(dir)) {
      this.listings.set(dir, SYMBOL_INDEX_CACHE.get(dir) ?? null);
    }
    if (!this.listings.has(dir)) {
      const index: SymbolIndex = { files: new Map(), basenames: new Map() };
      const walk = async (current: string, prefix: string): Promise<void> => {
        let entries;
        try {
          entries = await readdir(current, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          const abs = path.join(current, entry.name);
          const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            await walk(abs, rel);
          } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.asy')) {
            const lowerRel = rel.toLowerCase();
            index.files.set(lowerRel, abs);
            const base = entry.name.slice(0, -4).toLowerCase();
            const list = index.basenames.get(base);
            if (list) list.push(abs);
            else index.basenames.set(base, [abs]);
          }
        }
      };
      await walk(dir, '');
      const result = index.files.size > 0 ? index : null;
      this.listings.set(dir, result);
      SYMBOL_INDEX_CACHE.set(dir, result);
    }
    return this.listings.get(dir) ?? null;
  }

  async resolve(symbolName: string): Promise<SymbolDef | null> {
    const key = symbolName.toLowerCase().replace(/\\/g, '/');
    if (this.cache.has(key)) return this.cache.get(key) ?? null;
    const predefinedText = this.predefined?.get(key) ?? this.predefined?.get(key.split('/').at(-1)!);
    if (predefinedText !== undefined) {
      const parsed = parseAsySymbol(predefinedText, symbolName);
      this.cache.set(key, parsed);
      return parsed;
    }
    const base = key.split('/').at(-1)!;
    const withPath = key.includes('/');
    for (const dir of this.dirs) {
      const index = await this.listing(dir);
      if (!index) continue;
      let file: string | undefined;
      if (withPath) file = index.files.get(key);
      if (!file) {
        const candidates = index.basenames.get(base);
        if (candidates && candidates.length > 0) {
          // 确定性选择：优先顶层同名文件，其次按路径字典序。
          const sorted = [...candidates].sort((a, b) => {
            const aTop = path.dirname(a) === dir ? 0 : 1;
            const bTop = path.dirname(b) === dir ? 0 : 1;
            return aTop - bTop || a.localeCompare(b);
          });
          file = sorted[0];
        }
      }
      if (!file) continue;
      if (!ASY_DEF_CACHE.has(file)) {
        const cached = parseAsySymbol(await readFile(file, 'latin1'), symbolName);
        if (cached) cached.asyPath = file;
        ASY_DEF_CACHE.set(file, cached);
      }
      const cachedDef = ASY_DEF_CACHE.get(file) ?? null;
      const parsed = cachedDef ? { ...cachedDef, name: symbolName } : null;
      this.cache.set(key, parsed);
      return parsed;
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
  page: number;
  attrs: Map<string, string>;
}

interface RawWire { a: { x: number; y: number }; b: { x: number; y: number }; line: number; page: number }
interface RawFlag { at: { x: number; y: number }; name: string; line: number; page: number }
/** 总线分支：一端在总线 WIRE 上，另一端接成员线/引脚。 */
interface RawBusTap { a: { x: number; y: number }; b: { x: number; y: number }; line: number; page: number }
/** 图纸端口（层次子图）：坐标与同点 FLAG 匹配，极性 In/Out/BiDir。 */
interface RawIopin { at: { x: number; y: number }; polarity: string; line: number; page: number }
interface RawDirective { text: string; line: number }

const TEXT_ALIGN_TOKENS = new Set(['left', 'right', 'center', 'top', 'bottom', 'vleft', 'vright', 'vtop', 'vbottom']);

interface ParsedAsc {
  version: string | null;
  sheets: Array<{ page: number; width: number; height: number }>;
  symbols: RawSymbol[];
  wires: RawWire[];
  flags: RawFlag[];
  busTaps: RawBusTap[];
  directives: RawDirective[];
  iopins: RawIopin[];
  hasIopin: boolean;
  /** 子图符号（`SYMBOL xxx.asc`）——跨文件层次图，v1.1 仍 fail-closed。 */
  hasSheetSymbol: boolean;
}

export function parseAscRecords(text: string): ParsedAsc {
  const version = /^\s*Version\s+(\S+)/im.exec(text)?.[1] ?? null;
  const sheets: ParsedAsc['sheets'] = [];
  const symbols: RawSymbol[] = [];
  const wires: RawWire[] = [];
  const flags: RawFlag[] = [];
  const busTaps: RawBusTap[] = [];
  const directives: RawDirective[] = [];
  const iopins: RawIopin[] = [];
  let hasIopin = false;
  let hasSheetSymbol = false;
  let current: RawSymbol | null = null;
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const lineNo = i + 1;
    // 页号 = 已出现的 SHEET 记录数 - 1；规范文件以 SHEET 开头。
    const page = sheets.length > 0 ? sheets.length - 1 : 0;

    const iopin = /^IOPIN\s+(-?\d+)\s+(-?\d+)\s+(\S+)/i.exec(line);
    if (iopin) {
      hasIopin = true;
      current = null;
      iopins.push({ at: { x: Number(iopin[1]), y: Number(iopin[2]) }, polarity: iopin[3]!, line: lineNo, page });
      continue;
    }

    const sheet = /^SHEET\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)/i.exec(line);
    if (sheet) { sheets.push({ page: Number(sheet[1]), width: Number(sheet[2]), height: Number(sheet[3]) }); continue; }

    const sym = /^SYMBOL\s+(\S+)\s+(-?\d+)\s+(-?\d+)(?:\s+(\S+))?/i.exec(line);
    if (sym) {
      const symbolName = sym[1]!;
      if (/\.asc$/i.test(symbolName.replace(/\\/g, '/'))) hasSheetSymbol = true;
      current = { symbol: symbolName, x: Number(sym[2]), y: Number(sym[3]), orient: (sym[4] ?? 'R0').toUpperCase(), line: lineNo, page, attrs: new Map() };
      symbols.push(current);
      continue;
    }

    const attr = /^SYMATTR\s+(\S+)(?:\s+(.*))?$/i.exec(line);
    if (attr && current) { current.attrs.set(attr[1]!.toLowerCase(), (attr[2] ?? '').trim()); continue; }

    const wire = /^WIRE\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)/i.exec(line);
    if (wire) {
      current = null;
      wires.push({ a: { x: Number(wire[1]), y: Number(wire[2]) }, b: { x: Number(wire[3]), y: Number(wire[4]) }, line: lineNo, page });
      continue;
    }

    const busTap = /^BUSTAP\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)/i.exec(line);
    if (busTap) {
      current = null;
      busTaps.push({ a: { x: Number(busTap[1]), y: Number(busTap[2]) }, b: { x: Number(busTap[3]), y: Number(busTap[4]) }, line: lineNo, page });
      continue;
    }

    const flag = /^FLAG\s+(-?\d+)\s+(-?\d+)\s+(\S+)/i.exec(line);
    if (flag) {
      current = null;
      flags.push({ at: { x: Number(flag[1]), y: Number(flag[2]) }, name: flag[3]!, line: lineNo, page });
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

  return { version, sheets, symbols, wires, flags, busTaps, directives, iopins, hasIopin, hasSheetSymbol };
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
  /** 层次子图最大递归深度（默认 16；超限 fail-closed）。 */
  maxHierarchyDepth?: number;
  /** 已知子电路名（小写）——由层次递归注入，避免把内联块误判为"无定义"。 */
  knownSubcircuits?: ReadonlySet<string>;
}

interface DeviceBuild {
  raw: RawSymbol;
  def: SymbolDef;
  letter: string;
  ref: string;
  valueText: string;
  /** 标准器件：引脚（按 SpiceOrder）与绝对坐标。 */
  pins: Array<{ pin: SymbolPin; abs: { x: number; y: number } }>;
  /** X 子电路符号：节点槽（index = SpiceOrder-1；SpiceOrder 空洞为 null）。 */
  slots?: Array<{ pinName: string; abs: { x: number; y: number } } | null>;
  /** X 子电路符号：子电路名（SpiceModel ? Value）与参数（SpiceLine/SpiceLine2）。 */
  modelName?: string;
  params?: string;
  /** X 子电路符号：模型文件（LTspice `-netlist` 写作 `.lib <raw>`）。 */
  modelFile?: string | null;
}

/** 总线范围标签：`B[0:7]` / `B[0..7]`；LTspice 两种写法都接受（本机 `-netlist` 实测）。 */
const BUS_LABEL_RE = /^([^\[\]]+)\[(-?\d+)\s*(?:\.\.|:)\s*(-?\d+)\]$/;
/** 单比特成员标签：`B[3]`（同时也是合法网络名，LTspice 原样输出）。 */
const BUS_MEMBER_RE = /^([^\[\]]+)\[(-?\d+)\]$/;
const MAX_BUS_BITS = 256;

export interface ParsedBusLabel {
  base: string;
  from: number;
  to: number;
  members: string[];
}

/** 解析 `B[0:7]` 形式的总线范围标签；非范围标签返回 null。 */
export function parseBusLabel(name: string): ParsedBusLabel | null {
  const m = BUS_LABEL_RE.exec(name.trim());
  if (!m) return null;
  const base = m[1]!;
  const from = Number(m[2]);
  const to = Number(m[3]);
  if (!Number.isInteger(from) || !Number.isInteger(to)) return null;
  if (Math.abs(to - from) + 1 > MAX_BUS_BITS) {
    throw new AscImportError('BUS', `总线 ${name} 超过 ${MAX_BUS_BITS} 比特上限`, { name });
  }
  const step = to >= from ? 1 : -1;
  const members: string[] = [];
  for (let i = from; ; i += step) {
    members.push(`${base}[${i}]`);
    if (i === to) break;
  }
  return { base, from, to, members };
}

/** 解析 `B[3]` 形式的单比特成员标签。 */
export function parseBusMember(name: string): { base: string; index: number } | null {
  const m = BUS_MEMBER_RE.exec(name.trim());
  if (!m) return null;
  const index = Number(m[2]);
  return Number.isInteger(index) ? { base: m[1]!, index } : null;
}

interface BusShape {
  /** 总线图形线段：不参与电连接。 */
  busWires: Set<RawWire>;
  /** 非总线导线。 */
  signalWires: RawWire[];
  /** 总线范围标签（不是网络）。 */
  busFlags: RawFlag[];
  /** 网络标签（普通名或单比特成员名）。 */
  nameFlags: RawFlag[];
  /** base → 已声明比特集合。 */
  ranges: Map<string, Set<number>>;
}

function onSegment(seg: { a: { x: number; y: number }; b: { x: number; y: number } }, x: number, y: number): boolean {
  if (seg.a.x === seg.b.x) return x === seg.a.x && y >= Math.min(seg.a.y, seg.b.y) && y <= Math.max(seg.a.y, seg.b.y);
  if (seg.a.y === seg.b.y) return y === seg.a.y && x >= Math.min(seg.a.x, seg.b.x) && x <= Math.max(seg.a.x, seg.b.x);
  return false;
}

/**
 * 任意方向线段上的点（含对角线）。只用于**总线**判定：LTspice 的总线/分支可以是对角线，
 * 而 v1 的 T 型结点/引脚连通只按正交线段处理（保持既有行为，避免改变已验证的连接语义）。
 */
function pointOnSegment(seg: { a: { x: number; y: number }; b: { x: number; y: number } }, x: number, y: number): boolean {
  const dx = seg.b.x - seg.a.x;
  const dy = seg.b.y - seg.a.y;
  if (dx === 0 && dy === 0) return x === seg.a.x && y === seg.a.y;
  const px = x - seg.a.x;
  const py = y - seg.a.y;
  const lengthScale = Math.abs(dx) + Math.abs(dy) + 1;
  if (Math.abs(dx * py - dy * px) > 1e-9 * lengthScale) return false;
  const dot = px * dx + py * dy;
  const length2 = dx * dx + dy * dy;
  return dot >= 0 && dot <= length2;
}

/**
 * 识别总线图形（LTspice：总线就是带 `B[0:7]` 标签的 WIRE 折线；`BUSTAP` 从总线接出成员线）。
 * 总线线段彼此以端点/内部 T 形相连；成员线只在 BUSTAP 端点与总线相接，不会被吸收。
 */
function analyzeBusShape(parsed: ParsedAsc): BusShape {
  const busFlags: RawFlag[] = [];
  const nameFlags: RawFlag[] = [];
  const ranges = new Map<string, Set<number>>();
  for (const flag of parsed.flags) {
    const range = parseBusLabel(flag.name);
    if (range) {
      busFlags.push(flag);
      const set = ranges.get(range.base) ?? new Set<number>();
      for (const member of range.members) {
        const index = Number(/\[(-?\d+)\]$/.exec(member)?.[1]);
        if (Number.isInteger(index)) set.add(index);
      }
      ranges.set(range.base, set);
    } else {
      nameFlags.push(flag);
    }
  }
  const busWires = new Set<RawWire>();
  for (const flag of busFlags) {
    let touched = false;
    for (const wire of parsed.wires) {
      if (wire.page !== flag.page) continue;
      if (pointOnSegment(wire, flag.at.x, flag.at.y)) { busWires.add(wire); touched = true; }
    }
    if (!touched) {
      throw new AscImportError('BUS_AMBIGUOUS', `总线标签 ${flag.name}（第 ${flag.line} 行）不在任何 WIRE 上`, { name: flag.name, line: flag.line });
    }
  }
  // 总线折线：与已识别总线线段共享端点/内部 T 形结点的 WIRE 也属于总线。
  let changed = true;
  while (changed) {
    changed = false;
    for (const wire of parsed.wires) {
      if (busWires.has(wire)) continue;
      for (const bus of busWires) {
        if (bus.page !== wire.page) continue;
        if (pointOnSegment(bus, wire.a.x, wire.a.y) || pointOnSegment(bus, wire.b.x, wire.b.y) || pointOnSegment(wire, bus.a.x, bus.a.y) || pointOnSegment(wire, bus.b.x, bus.b.y)) {
          busWires.add(wire);
          changed = true;
          break;
        }
      }
    }
  }
  const signalWires = parsed.wires.filter((w) => !busWires.has(w));
  return { busWires, signalWires, busFlags, nameFlags, ranges };
}

/** 已知 LTspice 库目录（模型文件 `ModelFile` 的解析候选）。 */
function knownLtspiceLibDirs(opts: AscImportOptions): string[] {
  const roots = opts.ltspiceDir ? [opts.ltspiceDir] : knownLtspiceRoots();
  const dirs: string[] = [];
  for (const root of roots) {
    for (const sub of ['lib', path.join('lib', 'sub'), path.join('lib', 'cmp'), path.join('lib', 'sym')]) {
      const dir = path.join(root, sub);
      if (!dirs.includes(dir)) dirs.push(dir);
    }
  }
  return dirs;
}

interface XModelResolution {
  modelFile: string | null;
  modelFileResolved: string | null;
}

/** X 符号的模型文件解析（不改变网表写法：仍按 LTspice 原样 `.lib <ModelFile>`）。 */
async function resolveXModelFile(
  raw: string | null | undefined,
  symbolAsyDir: string | undefined,
  schematicDir: string | undefined,
  symbolDirs: string[],
  libDirs: string[],
): Promise<XModelResolution> {
  if (!raw) return { modelFile: null, modelFileResolved: null };
  const candidates = [
    ...(path.isAbsolute(raw) ? [raw] : []),
    ...(schematicDir ? [path.resolve(schematicDir, raw)] : []),
    ...(symbolAsyDir ? [path.resolve(symbolAsyDir, raw)] : []),
    ...symbolDirs.map((d) => path.resolve(d, raw)),
    ...libDirs.map((d) => path.resolve(d, raw)),
  ];
  for (const candidate of candidates) {
    if (await exists(candidate)) return { modelFile: raw, modelFileResolved: candidate };
  }
  return { modelFile: raw, modelFileResolved: null };
}

/** 从源码指令 / include 文件 / 模型文件文本里找 `.subckt <name>` 定义（只读文本；二进制视为不可验证）。 */
async function verifyModelDefinition(
  modelName: string,
  directives: readonly string[],
  schematicDir: string | undefined,
  modelFileResolved: string | null,
): Promise<{ verified: boolean; evidence: boolean }> {
  const subcktRe = new RegExp(`\\.subckt\\s+${modelName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w])`, 'i');
  let evidence = false;
  for (const directive of directives) {
    if (subcktRe.test(directive)) return { verified: true, evidence: true };
    if (/^\.(?:include|lib)\b/i.test(directive)) evidence = true;
  }
  const readCandidates: string[] = [];
  if (modelFileResolved) { evidence = true; readCandidates.push(modelFileResolved); }
  if (schematicDir) {
    for (const directive of directives) {
      const m = /^\.(?:include|lib)\s+(.+)$/i.exec(directive);
      if (!m) continue;
      const ref = m[1]!.trim().replace(/^["']|["']$/g, '');
      if (!ref || path.isAbsolute(ref)) continue;
      readCandidates.push(path.resolve(schematicDir, ref));
    }
  }
  for (const file of readCandidates) {
    try {
      const buffer = await readFile(file);
      if (buffer.includes(0)) continue; // 加密/二进制模型：无法静态验证
      if (subcktRe.test(buffer.toString('latin1'))) return { verified: true, evidence: true };
    } catch {
      /* 不可读：保持 evidence 判定 */
    }
  }
  return { verified: false, evidence };
}

/** 从 .asc 文本导入（异步：可能读取 .asy / lib 目录探测）。 */
async function importFlatSheetText(text: string, opts: ImportAscTextOptions = {}): Promise<AscImportResult> {
  const source = opts.source ?? '<inline .asc>';
  // LTspice 用本地 ANSI 编码保存 .asc：µ 是单字节 0xB5（latin1 解码为 U+00B5）；
  // 若调用方按 UTF-8 解码会得到 "Âµ"。统一规范成 SPICE 的 u。
  const normalized = text.replace(/^\uFEFF/, '').replace(/\u0000/g, '').replace(/\u00c2\u00b5/g, 'u').replace(/\u00b5/g, 'u');
  const parsed = parseAscRecords(normalized);
  const warnings: AscImportWarning[] = [];
  const pages = Math.max(1, parsed.sheets.length);

  if (parsed.hasIopin) {
    throw new AscImportError(
      'HIERARCHY',
      '检测到 IOPIN（图纸端口）——v1.1 支持同文件多页平面图，但不展开跨文件层次图；请先在 LTspice 中展平层次或用 `-netlist` 导出',
      {},
    );
  }
  if (parsed.hasSheetSymbol) {
    throw new AscImportError(
      'HIERARCHY',
      '检测到 .asc 子图符号（跨文件层次图）——v1.1 支持同文件多页平面图，但不展开层次图；请先在 LTspice 中展平层次或用 `-netlist` 导出',
      {},
    );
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

  const bus = analyzeBusShape(parsed);
  const libDirs = knownLtspiceLibDirs(opts);

  // ---- 设备构建 ----
  const devices: DeviceBuild[] = [];
  const refs = new Set<string>();
  const xModelFiles: Array<{ raw: string; resolved: string | null; symbols: Set<string> }> = [];
  for (const raw of parsed.symbols) {
    const def = defs.get(raw.symbol.toLowerCase()) ?? null;
    if (!def) {
      throw new AscImportError('UNKNOWN_SYMBOL', `未知符号 "${raw.symbol}"（本机 LTspice lib/sym 与内置 pin map 都找不到；v1.1 fail-closed）`, {
        symbol: raw.symbol,
        line: raw.line,
      });
    }
    const isGround = GROUND_SYMBOLS.has(raw.symbol.toLowerCase());
    if (isGround) continue; // 接地符号只贡献节点 0，不产生器件行
    const prefix = def.prefix;
    const isX = prefix.toUpperCase() === 'X';
    const letter = isX ? 'X' : deviceLetterForPrefix(prefix);
    if (!letter) {
      throw new AscImportError(
        'UNSUPPORTED_DEVICE',
        `符号 "${raw.symbol}" 的 Prefix "${prefix || '?'}" 不属于 v1.1 支持范围（R/C/L/V/I/D/Q/M/E/G/F/H/X）`,
        { symbol: raw.symbol, prefix, line: raw.line },
      );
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

    if (isX) {
      // ---- Prefix X 子电路符号 ----
      const ordered = def.pins;
      if (def.incompletePins) {
        throw new AscImportError('X_PINS', `X 符号 "${raw.symbol}" 的 .asy 引脚缺少 SpiceOrder，无法确定子电路节点顺序`, {
          symbol: raw.symbol,
          line: raw.line,
        });
      }
      if (ordered.length === 0) {
        throw new AscImportError('X_PINS', `X 符号 "${raw.symbol}" 的 .asy 没有 SpiceOrder 引脚`, { symbol: raw.symbol, line: raw.line });
      }
      const seenOrders = new Set<number>();
      for (const pin of ordered) {
        if (pin.order < 1) throw new AscImportError('X_PINS', `X 符号 "${raw.symbol}" 的引脚 ${pin.name} SpiceOrder=${pin.order} 非法`, { symbol: raw.symbol, line: raw.line });
        if (seenOrders.has(pin.order)) {
          throw new AscImportError('X_PINS', `X 符号 "${raw.symbol}" 的 SpiceOrder 重复（${pin.order}），无法确定子电路节点顺序`, {
            symbol: raw.symbol,
            line: raw.line,
          });
        }
        seenOrders.add(pin.order);
      }
      const slotCount = Math.max(...ordered.map((p) => p.order));
      const slots: DeviceBuild['slots'] = new Array(slotCount).fill(null);
      for (const pin of ordered) {
        const local = transform(pin);
        slots[pin.order - 1] = { pinName: pin.name, abs: { x: raw.x + local.x, y: raw.y + local.y } };
      }
      const attr = (key: string): string | null => {
        const value = raw.attrs.get(key)?.trim();
        if (value === undefined) return null;
        const unquoted = value.replace(/^"(.*)"$/s, '$1').trim();
        return unquoted.length > 0 ? unquoted : null;
      };
      const modelName = attr('spicemodel') ?? attr('value') ?? def.spiceModel ?? def.defaultValue;
      if (!modelName) {
        throw new AscImportError('X_MODEL', `X 符号 "${raw.symbol}"（${ref}）没有子电路名：缺少 SpiceModel/Value 属性且 .asy 无默认值`, {
          symbol: raw.symbol,
          ref,
          line: raw.line,
        });
      }
      const params = [attr('spiceline') ?? def.spiceLine, attr('spiceline2') ?? def.spiceLine2].filter((p): p is string => !!p && p.length > 0).join(' ');
      const modelFileAttr = attr('modelfile') ?? def.modelFile ?? null;
      const modelFile = await resolveXModelFile(modelFileAttr, def.asyPath ? path.dirname(def.asyPath) : undefined, schematicDir, dirs, libDirs);
      const valueText = [modelName, params].filter(Boolean).join(' ');
      const existingModelFile = modelFile.modelFile ? xModelFiles.find((entry) => entry.raw === modelFile.modelFile) : undefined;
      if (existingModelFile) existingModelFile.symbols.add(ref);
      else if (modelFile.modelFile) xModelFiles.push({ raw: modelFile.modelFile, resolved: modelFile.modelFileResolved, symbols: new Set([ref]) });
      devices.push({
        raw,
        def,
        letter,
        ref,
        valueText,
        pins: [],
        slots,
        modelName,
        ...(params ? { params } : {}),
        modelFile: modelFile.modelFile,
      });
      continue;
    }

    // ---- 标准器件 ----
    if (!DEVICE_PIN_COUNTS[letter]!.includes(def.pins.length)) {
      throw new AscImportError('UNSUPPORTED_DEVICE', `符号 "${raw.symbol}" 有 ${def.pins.length} 个引脚（${letter} 期望 ${DEVICE_PIN_COUNTS[letter]!.join('/')}）`, {
        symbol: raw.symbol,
        pins: def.pins.length,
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

  // ---- 总线安全校验：引脚/网络标签不允许直接落在总线图形上 ----
  const pinOnBus = (page: number, abs: { x: number; y: number }): boolean => {
    for (const wire of bus.busWires) {
      if (wire.page === page && pointOnSegment(wire, abs.x, abs.y)) return true;
    }
    return false;
  };
  for (const device of devices) {
    const positions = device.slots ? device.slots.flatMap((slot) => (slot ? [slot.abs] : [])) : device.pins.map((p) => p.abs);
    for (const abs of positions) {
      if (pinOnBus(device.raw.page, abs)) {
        throw new AscImportError('BUS_AMBIGUOUS', `${device.ref} 的引脚落在总线图形上（缺少 BUSTAP/成员标签），无法确定比特`, {
          ref: device.ref,
          line: device.raw.line,
        });
      }
    }
  }
  for (const flag of bus.nameFlags) {
    for (const wire of bus.busWires) {
      if (wire.page === flag.page && pointOnSegment(wire, flag.at.x, flag.at.y)) {
        throw new AscImportError('BUS_AMBIGUOUS', `网络标签 ${flag.name}（第 ${flag.line} 行）落在总线图形上，无法确定比特`, {
          name: flag.name,
          line: flag.line,
        });
      }
    }
  }
  // 成员标签越界校验（只对已声明的总线取名规则生效；没有总线声明时 `X[9]` 只是普通网络名）。
  for (const flag of bus.nameFlags) {
    const member = parseBusMember(flag.name);
    if (!member) continue;
    const declared = bus.ranges.get(member.base);
    if (declared && !declared.has(member.index)) {
      throw new AscImportError('BUS_MEMBER', `总线成员 ${flag.name} 不在已声明的范围（${member.base}[…]）内`, { name: flag.name, line: flag.line });
    }
  }

  // ---- 连通性（按页隔离；跨页只通过 FLAG 名连接）----
  const uf = new UnionFind();
  const pointIds = new Map<string, number>();
  const pointKeyOf = (page: number, x: number, y: number): string => `${page}:${x},${y}`;
  const getPoint = (page: number, x: number, y: number): number => {
    const key = pointKeyOf(page, x, y);
    let id = pointIds.get(key);
    if (id === undefined) {
      id = uf.add();
      pointIds.set(key, id);
    }
    return id;
  };
  const groundId = uf.add();
  const nameIds = new Map<string, number>();
  const getNameId = (name: string): number => {
    let id = nameIds.get(name);
    if (id === undefined) {
      id = uf.add();
      nameIds.set(name, id);
    }
    return id;
  };

  for (const w of bus.signalWires) uf.union(getPoint(w.page, w.a.x, w.a.y), getPoint(w.page, w.b.x, w.b.y));
  // 导线端点落在其它导线内部（T 型结点）→ 连接（只看信号线）。
  for (let i = 0; i < bus.signalWires.length; i++) {
    for (const end of [bus.signalWires[i]!.a, bus.signalWires[i]!.b]) {
      const endId = getPoint(bus.signalWires[i]!.page, end.x, end.y);
      for (let j = 0; j < bus.signalWires.length; j++) {
        if (i === j) continue;
        if (onSegment(bus.signalWires[j]!, end.x, end.y)) {
          uf.union(endId, getPoint(bus.signalWires[j]!.page, bus.signalWires[j]!.a.x, bus.signalWires[j]!.a.y));
        }
      }
    }
  }
  // 引脚点：落在信号导线（端点/内部）→ 连接；引脚重合由坐标 map 天然同点。
  const pinPoint = (device: DeviceBuild, p: { x: number; y: number }): number => {
    const id = getPoint(device.raw.page, p.x, p.y);
    for (const w of bus.signalWires) {
      if (w.page === device.raw.page && onSegment(w, p.x, p.y)) uf.union(id, getPoint(w.page, w.a.x, w.a.y));
    }
    return id;
  };
  const devicePins = devices.map((device) =>
    device.slots
      ? device.slots.flatMap((slot) => (slot ? [{ slot, pointId: pinPoint(device, slot.abs) }] : []))
      : device.pins.map((p) => ({ pin: p.pin, pointId: pinPoint(device, p.abs) })),
  );

  // FLAG：命名网络 / 地（总线范围标签不参与电连接）。
  for (const flag of bus.nameFlags) {
    const id = getPoint(flag.page, flag.at.x, flag.at.y);
    if (flag.name === '0') uf.union(id, groundId);
    else uf.union(id, getNameId(flag.name));
  }
  // 接地符号：锚点并入地。
  for (const raw of parsed.symbols) {
    if (!GROUND_SYMBOLS.has(raw.symbol.toLowerCase())) continue;
    uf.union(getPoint(raw.page, raw.x, raw.y), groundId);
  }

  // ---- 分组：根 → 引脚/FLAG 名 ----
  interface Group { pins: Array<{ deviceIndex: number; pinName: string; ref: string }>; }
  const groups = new Map<number, Group>();
  const groupOrder: number[] = [];
  const groupOf = (id: number): Group => {
    const root = uf.find(id);
    let g = groups.get(root);
    if (!g) {
      g = { pins: [] };
      groups.set(root, g);
      groupOrder.push(root);
    }
    return g;
  };
  for (let d = 0; d < devices.length; d++) {
    for (const pin of devicePins[d]!) groupOf(pin.pointId).pins.push({ deviceIndex: d, pinName: 'pin' in pin ? pin.pin.name : pin.slot.pinName, ref: devices[d]!.ref });
  }
  const rootNames = new Map<number, string[]>();
  for (const flag of bus.nameFlags) {
    if (flag.name === '0') continue;
    const root = uf.find(getPoint(flag.page, flag.at.x, flag.at.y));
    const names = rootNames.get(root) ?? [];
    if (!names.includes(flag.name)) names.push(flag.name);
    rootNames.set(root, names);
    groupOf(getPoint(flag.page, flag.at.x, flag.at.y)); // 纯标签网络也要进 groupOrder
  }
  const groundRoot = uf.find(groundId);
  if (!groups.has(groundRoot)) {
    groups.set(groundRoot, { pins: [] });
    groupOrder.push(groundRoot);
  }

  // ---- 命名 ----
  const usedNames = new Set<string>();
  for (const flag of bus.nameFlags) if (flag.name !== '0') usedNames.add(flag.name);
  let autoCounter = 0;
  const nextAutoName = (): string => {
    let name: string;
    do {
      autoCounter += 1;
      name = `N${String(autoCounter).padStart(3, '0')}`;
    } while (usedNames.has(name) || name === '0');
    usedNames.add(name);
    return name;
  };
  const netName = new Map<number, string>();
  for (const root of groupOrder) {
    if (root === groundRoot) {
      netName.set(root, '0');
      continue;
    }
    const names = rootNames.get(root) ?? [];
    if (names.length > 1) {
      warnings.push({ code: 'MULTIPLE_FLAG_NAMES', message: `同一网络有多个 FLAG 名称 ${names.join(', ')}，取第一个`, line: 0 });
    }
    netName.set(root, names[0] ?? nextAutoName());
  }

  // ---- BUSTAP 校验（成员网络必须在连通后确定名称）----
  for (const tap of parsed.busTaps) {
    const onBusA = bus.busWires.size > 0 && [...bus.busWires].some((w) => w.page === tap.page && pointOnSegment(w, tap.a.x, tap.a.y));
    const onBusB = bus.busWires.size > 0 && [...bus.busWires].some((w) => w.page === tap.page && pointOnSegment(w, tap.b.x, tap.b.y));
    if (onBusA === onBusB) {
      throw new AscImportError('BUS_AMBIGUOUS', `BUSTAP（第 ${tap.line} 行）必须一端在总线图形上、另一端接成员线`, { line: tap.line });
    }
    const memberEnd = onBusA ? tap.b : tap.a;
    const root = uf.find(getPoint(tap.page, memberEnd.x, memberEnd.y));
    const names = rootNames.get(root) ?? [];
    if (names.length === 0) {
      throw new AscImportError(
        'BUS_AMBIGUOUS',
        `BUSTAP（第 ${tap.line} 行）接出的成员线没有单比特 FLAG 标签（如 D[3]），无法确定总线比特`,
        { line: tap.line },
      );
    }
  }

  // ---- 未连接引脚 ----
  const unconnectedPins: string[] = [];
  for (const root of groupOrder) {
    if (root === groundRoot) continue;
    const g = groups.get(root)!;
    if (g.pins.length === 1 && (rootNames.get(root)?.length ?? 0) === 0) {
      unconnectedPins.push(`${g.pins[0]!.ref}.${g.pins[0]!.pinName}`);
    }
  }
  if (unconnectedPins.length > 0 && opts.allowUnconnectedPins !== true) {
    throw new AscImportError(
      'UNCONNECTED_PIN',
      `存在未连接引脚：${unconnectedPins.slice(0, 8).join(', ')}${unconnectedPins.length > 8 ? ` …（共 ${unconnectedPins.length}）` : ''}；` +
        'v1.1 对未连接引脚 fail-closed（可加 --allow-unconnected 降级为 warning）',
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
    const nodes: string[] = [];
    if (dev.slots) {
      for (const slot of dev.slots) {
        if (slot) {
          const root = uf.find(getPoint(dev.raw.page, slot.abs.x, slot.abs.y));
          nodes.push(netName.get(root)!);
        } else {
          // SpiceOrder 空洞：LTspice 为未画出的子电路引脚生成自动网络（-netlist 实测 NC_/MP_ 系列）。
          nodes.push(nextAutoName());
        }
      }
    } else {
      const rawNodes = devicePins[d]!.map((p) => netName.get(uf.find(p.pointId))!);
      const effectiveNodes = (dev.letter === 'Q' || dev.letter === 'M') && rawNodes.length === 3 ? [...rawNodes, '0'] : rawNodes;
      nodes.push(...effectiveNodes);
    }
    let line: string;
    if (dev.letter === 'X') {
      // LTspice -netlist 写作 `X§U1 …`（实例名带 § 标记）；标准 SPICE/LTspice 均可读 `XU1 …`。
      const ref = /^x/i.test(dev.ref) ? dev.ref : `X${dev.ref}`;
      line = `${ref} ${nodes.join(' ')} ${dev.modelName}${dev.params ? ` ${dev.params}` : ''}`.trim();
    } else {
      line = `${dev.ref} ${nodes.join(' ')} ${dev.valueText}`.trim();
    }
    deviceLines.push(line);
    deviceCounts[dev.letter] = (deviceCounts[dev.letter] ?? 0) + 1;
    const pins: Record<string, string> = {};
    if (dev.slots) {
      for (const slot of dev.slots) {
        if (!slot) continue;
        const root = uf.find(getPoint(dev.raw.page, slot.abs.x, slot.abs.y));
        pins[slot.pinName] = netName.get(root)!;
      }
    } else {
      for (const pin of devicePins[d] as Array<{ pin: SymbolPin; pointId: number }>) {
        pins[pin.pin.name] = netName.get(uf.find(pin.pointId))!;
      }
    }
    components.push({ name: dev.ref, symbol: dev.raw.symbol, device: dev.letter, value: dev.valueText, pins, line: dev.raw.line });
  }

  // ---- X 子电路模型校验 + 模型文件 ----
  const modelFiles: AscModelFileReport[] = [];
  for (const entry of xModelFiles) {
    modelFiles.push({ raw: entry.raw, resolved: entry.resolved, symbols: [...entry.symbols] });
    if (!entry.resolved) {
      warnings.push({ code: 'MODEL_FILE_NOT_FOUND', message: `模型文件 ${entry.raw} 未在原理图目录/符号目录/LTspice lib 目录中找到（网表仍按 LTspice 原样写 .lib ${entry.raw}）` });
    }
  }
  const resolvedModelFiles = new Set(xModelFiles.map((entry) => entry.resolved).filter((p): p is string => p !== null));
  for (const dev of devices) {
    if (dev.letter !== 'X' || !dev.modelName) continue;
    const evidenceModelFile = dev.modelFile ? modelFiles.find((m) => m.raw === dev.modelFile)?.resolved ?? null : null;
    if (opts.knownSubcircuits?.has(dev.modelName.toLowerCase())) continue;
    const check = await verifyModelDefinition(dev.modelName, parsed.directives.map((d) => d.text), schematicDir, evidenceModelFile);
    if (check.verified) continue;
    if (check.evidence) {
      warnings.push({ code: 'MODEL_NOT_VERIFIED', message: `${dev.ref}: 未能静态确认子电路 "${dev.modelName}" 的定义（加密/二进制模型或外部库），按原样输出` });
    } else {
      throw new AscImportError(
        'X_MODEL',
        `${dev.ref}: 子电路 "${dev.modelName}" 没有任何定义来源（无 .subckt 指令、无 .include/.lib、无 ModelFile）——v1.1 fail-closed`,
        { ref: dev.ref, model: dev.modelName, line: dev.raw.line },
      );
    }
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
  for (const modelFile of modelFiles) {
    if (!libraryDirectives.some((line) => line === `.lib ${modelFile.raw}`)) libraryDirectives.push(`.lib ${modelFile.raw}`);
  }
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
  for (const root of groupOrder) {
    const name = netName.get(root)!;
    const g = groups.get(root)!;
    if (name === '0' && g.pins.length === 0) continue;
    const connections = g.pins.map((p) => `${p.ref}.${p.pinName}`);
    for (const n of rootNames.get(root) ?? []) connections.push(`FLAG:${n}`);
    nets.push({ name, connections });
  }
  nets.sort((a, b) => (a.name === '0' ? -1 : b.name === '0' ? 1 : a.name.localeCompare(b.name)));

  const buses: AscBusReport[] = [];
  for (const [base, indices] of bus.ranges) {
    const sorted = [...indices].sort((a, b) => a - b);
    const members = sorted.map((index) => `${base}[${index}]`);
    const used = members.filter((member) => bus.nameFlags.some((flag) => flag.name === member));
    const sample = bus.busFlags.find((flag) => parseBusLabel(flag.name)?.base === base);
    buses.push({ name: sample?.name ?? members[0]!, base, from: sorted[0]!, to: sorted[sorted.length - 1]!, members, usedMembers: used });
  }
  buses.sort((a, b) => a.base.localeCompare(b.base));

  const report: AscImportReport = {
    source,
    version: parsed.version,
    sheet: parsed.sheets[0] ?? null,
    pages,
    componentCount: devices.length,
    netCount: nets.length,
    deviceCounts,
    components,
    nets,
    buses,
    modelFiles,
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

// ---------------------------------------------------------------------------
// 跨文件层次图（v0.9）：递归加载子 .asc，生成 `.subckt` 块 + X 实例
// ---------------------------------------------------------------------------

interface ChildPort {
  name: string;
  polarity: string;
  line: number;
}

interface BlockDefinition {
  name: string;
  ports: string[];
  bodyLines: string[];
  depth: number;
  componentCount: number;
}

interface SheetPieces {
  flat: AscImportResult;
  deviceLines: string[];
  directives: string[];
  libraryLines: string[];
  blocks: BlockDefinition[];
  ports: ChildPort[];
}

interface HierarchyContext {
  depth: number;
  stack: string[];
  maxDepth: number;
  topDir: string | undefined;
  asBlock: boolean;
  knownBlocks: Set<string>;
  instances: AscHierarchyInstanceReport[];
  blockReports: AscHierarchyBlockReport[];
  hoistedDirectives: string[];
  hoistedLibraries: string[];
  aggregatedModelFiles: AscModelFileReport[];
  warnings: AscImportWarning[];
  sheetCache: Map<string, SheetPieces>;
}

const ANALYSIS_DIRECTIVE_RE = /^\.(tran|ac|dc|op|noise|tf|pz|four|step)\b/i;

function normalizeAscText(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\u0000/g, '').replace(/\u00c2\u00b5/g, 'u').replace(/\u00b5/g, 'u');
}

/** 把平坦导入结果拆成可复用的片段（器例行 / 指令 / 库 / 块）。 */
function splitFlatNetlist(result: AscImportResult): SheetPieces {
  const deviceLines: string[] = [];
  for (const line of result.netlist.split(/\r?\n/)) {
    if (!line || line.startsWith('*') || line.startsWith('.') || line.startsWith('+')) continue;
    deviceLines.push(line);
  }
  return {
    flat: result,
    deviceLines,
    directives: [...result.report.directives],
    libraryLines: [...result.report.libraryDirectives],
    blocks: [],
    ports: [],
  };
}

/** 规范化 IOPIN 极性（In/Out/BiDir；兼容 I/O/B 缩写）。 */
function normalizePolarity(raw: string): string {
  const token = raw.trim().toLowerCase();
  if (token === 'in' || token === 'i') return 'In';
  if (token === 'out' || token === 'o') return 'Out';
  if (token === 'bidir' || token === 'b') return 'BiDir';
  return raw.trim() || 'Unknown';
}

/** 子图端口：IOPIN 坐标处的 FLAG 名（同一坐标/同页配对；LTspice 的端口命名规则）。 */
function parseChildPorts(text: string, childPath: string): ChildPort[] {
  const parsed = parseAscRecords(text);
  const ports: ChildPort[] = [];
  const seen = new Set<string>();
  for (const iopin of parsed.iopins) {
    const flag = parsed.flags.find((f) => f.page === iopin.page && f.at.x === iopin.at.x && f.at.y === iopin.at.y);
    if (!flag) {
      throw new AscImportError('HIERARCHY', `子图 ${childPath} 第 ${iopin.line} 行的 IOPIN 没有同坐标 FLAG（无法确定端口名）`, {
        kind: 'iopin-without-flag',
        child: childPath,
        line: iopin.line,
      });
    }
    const name = flag.name;
    if (name === '0') {
      throw new AscImportError('HIERARCHY', `子图 ${childPath} 第 ${iopin.line} 行的 IOPIN 匹配到地 FLAG 0（端口不能是地）`, {
        kind: 'iopin-ground',
        child: childPath,
        line: iopin.line,
      });
    }
    const key = name.toLowerCase();
    if (seen.has(key)) {
      throw new AscImportError('HIERARCHY', `子图 ${childPath} 的端口 ${name} 重复`, { kind: 'duplicate-port', child: childPath, name });
    }
    seen.add(key);
    ports.push({ name, polarity: normalizePolarity(iopin.polarity), line: iopin.line });
  }
  return ports;
}

/** 用块符号的 .asy 生成等价的 `Prefix X` 合成符号（坐标/引脚序保持不变）。 */
function syntheticBlockSymbol(def: SymbolDef, blockName: string): string {
  const lines = ['Version 4', 'SymbolType BLOCK', 'SYMATTR Prefix X', `SYMATTR SpiceModel ${blockName}`];
  for (const pin of def.pins) {
    lines.push(`PIN ${pin.x} ${pin.y} RIGHT 8`, `PINATTR PinName ${pin.name}`, `PINATTR SpiceOrder ${pin.order}`);
  }
  lines.push('');
  return lines.join('\n');
}

/** 把层次实例的 SYMBOL 换成合成符号，并去掉会覆盖块名/参数的实例属性。 */
function rewriteHierarchySymbols(
  text: string,
  edits: ReadonlyArray<{ raw: RawSymbol; syntheticName: string }>,
): string {
  const lines = text.split(/\r?\n/);
  const dropLines = new Set<number>();
  for (const edit of edits) {
    const index = edit.raw.line - 1;
    const line = lines[index];
    if (!line || !/^\s*SYMBOL\b/i.test(line)) continue;
    lines[index] = line.replace(/^(\s*SYMBOL\s+)\S+/i, `$1${edit.syntheticName}`);
    for (let j = index + 1; j < lines.length; j++) {
      const attr = lines[j]!.trim();
      if (!attr) continue;
      if (/^SYMATTR\b/i.test(attr)) {
        if (/^SYMATTR\s+(spicemodel|modelfile|value|value2|spiceline|spiceline2)\b/i.test(attr)) dropLines.add(j);
        continue;
      }
      if (/^WINDOW\b/i.test(attr)) continue;
      break;
    }
  }
  return lines.filter((_line, index) => !dropLines.has(index)).join('\n');
}

/** 子图相对 `.include/.lib` 解析为顶层目录相对路径（或绝对路径），并记录警告。 */
async function rewriteChildLibraryLine(
  line: string,
  childDir: string,
  topDir: string | undefined,
  warnings: AscImportWarning[],
): Promise<{ line: string; resolved: string | null }> {
  const match = /^(\s*\.(?:include|lib)\s+)(.+)$/i.exec(line);
  if (!match) return { line, resolved: null };
  const raw = match[2]!.trim().replace(/^["']|["']$/g, '');
  if (!raw || path.isAbsolute(raw)) return { line, resolved: raw || null };
  const absolute = path.resolve(childDir, raw);
  if (!(await exists(absolute))) {
    warnings.push({ code: 'CHILD_LIB_NOT_FOUND', message: `子图引用的 ${raw} 未在 ${childDir} 找到（按原样保留，运行时解析）` });
    return { line, resolved: null };
  }
  let emitted = absolute.replace(/\\/g, '/');
  if (topDir) {
    const relative = path.relative(topDir, absolute);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) emitted = relative.replace(/\\/g, '/');
  }
  return { line: `${match[1]}${emitted.includes(' ') ? `"${emitted}"` : emitted}`, resolved: absolute };
}

/**
 * 递归导入一张 sheet：有层次实例时用合成 X 符号走平坦导入，再把子图包装成
 * `.subckt` 块返回；无层次实例时等价于平坦导入（保持 v1.1 行为不变）。
 */
async function importSheetWithHierarchy(
  text: string,
  opts: ImportAscTextOptions,
  ctx: HierarchyContext,
): Promise<SheetPieces> {
  const normalized = normalizeAscText(text);
  const parsed = parseAscRecords(normalized);
  const schematicDir = opts.source && opts.source !== '<inline .asc>' ? path.dirname(path.resolve(opts.source)) : undefined;
  const ports = ctx.asBlock ? parseChildPorts(normalized, opts.source ?? '<inline .asc>') : [];

  // 解析本 sheet 用到的符号定义（区分层次块符号：.asy 无 Prefix）。
  const dirs = await resolveSymbolDirs(opts, schematicDir);
  const resolver = new SymbolResolver(dirs, opts.predefinedSymbols);
  const definitions = new Map<string, SymbolDef | null>();
  for (const raw of parsed.symbols) {
    const key = raw.symbol.toLowerCase();
    if (definitions.has(key)) continue;
    definitions.set(key, await resolver.resolve(raw.symbol));
  }

  const hierarchyInstances: Array<{
    raw: RawSymbol;
    def: SymbolDef;
    childPath: string;
    blockName: string;
    explicitAsc: boolean;
  }> = [];
  for (const raw of parsed.symbols) {
    const def = definitions.get(raw.symbol.toLowerCase()) ?? null;
    const isBlockSymbol = !!def && def.source === 'asy' && def.prefix === '' && def.pins.length > 0;
    const explicitModel = raw.attrs.get('spicemodel')?.trim() ?? '';
    const explicitAsc = /\.asc$/i.test(explicitModel);
    const symbolAsc = /\.asc$/i.test(raw.symbol.replace(/\\/g, '/'));
    if (!isBlockSymbol && !explicitAsc && !symbolAsc) continue;
    if (!def || def.pins.length === 0) {
      throw new AscImportError('HIERARCHY', `层次实例 "${raw.symbol}"（第 ${raw.line} 行）缺少块符号 .asy 或引脚定义`, {
        kind: 'missing-block-symbol',
        symbol: raw.symbol,
        line: raw.line,
      });
    }
    // 子图文件解析：SpiceModel=*.asc 优先，其次同名 .asc（同目录 / 顶层目录），再次符号名本身 *.asc。
    const basename = path.basename(raw.symbol.replace(/\\/g, '/'));
    const stem = basename.replace(/\.asc$/i, '');
    const candidates: string[] = [];
    if (explicitAsc) candidates.push(path.resolve(schematicDir ?? '.', explicitModel.replace(/^["']|["']$/g, '')));
    else candidates.push(path.resolve(schematicDir ?? '.', `${stem}.asc`));
    if (ctx.topDir) candidates.push(path.resolve(ctx.topDir, `${stem}.asc`));
    if (symbolAsc) candidates.push(path.resolve(schematicDir ?? '.', basename));
    let childPath: string | undefined;
    for (const candidate of candidates) {
      if (await exists(candidate)) { childPath = candidate; break; }
    }
    if (!childPath) {
      throw new AscImportError('HIERARCHY', `层次实例 "${raw.symbol}"（第 ${raw.line} 行）找不到子图 .asc（尝试：${candidates.join(', ')}）`, {
        kind: 'missing-child',
        symbol: raw.symbol,
        line: raw.line,
        tried: candidates,
      });
    }
    const canonical = path.resolve(childPath);
    if (ctx.stack.includes(canonical)) {
      throw new AscImportError('HIERARCHY', `层次图存在循环引用：${[...ctx.stack.slice(1), canonical].join(' -> ')}`, {
        kind: 'cycle',
        chain: [...ctx.stack.slice(1), canonical],
      });
    }
    if (ctx.depth + 1 > ctx.maxDepth) {
      throw new AscImportError('HIERARCHY', `层次图嵌套超过 ${ctx.maxDepth} 层（${canonical}）`, { kind: 'depth', path: canonical, maxDepth: ctx.maxDepth });
    }
    const blockName = explicitAsc ? path.basename(childPath, path.extname(childPath)) : stem;
    const existing = ctx.knownBlocks.has(blockName.toLowerCase());
    if (existing) {
      const previous = ctx.instances.find((instance) => instance.block.toLowerCase() === blockName.toLowerCase());
      if (previous && path.resolve(previous.child) !== canonical && path.resolve(previous.child) !== path.resolve(ctx.topDir ?? '.', previous.child)) {
        // 同一块名指向不同子图：不能静默合并。
        throw new AscImportError('HIERARCHY', `块名 "${blockName}" 对应多个不同的子图（${previous.child} 与 ${childPath}）`, {
          kind: 'block-name-conflict',
          block: blockName,
        });
      }
    }
    hierarchyInstances.push({ raw, def, childPath: canonical, blockName, explicitAsc });
  }

  if (hierarchyInstances.length === 0) {
    // 纯平坦 sheet（保持 v1.1 行为；子图模式需要吞掉 IOPIN——端口已单独解析）。
    const flatText = ctx.asBlock ? normalized.split(/\r?\n/).filter((line) => !/^\s*IOPIN\b/i.test(line)).join('\n') : normalized;
    const result = await importFlatSheetText(flatText, opts);
    const pieces = splitFlatNetlist(result);
    pieces.ports = ports;
    return pieces;
  }

  const syntheticSymbols = new Map<string, string>();
  const edits: Array<{ raw: RawSymbol; syntheticName: string }> = [];
  const collectedBlocks: BlockDefinition[] = [];
  const seenBlockNames = new Map<string, string>();

  for (const instance of hierarchyInstances) {
    const { raw, def, childPath, blockName } = instance;
    const ref = raw.attrs.get('instname')?.trim() ?? '(unnamed)';
    const cached = ctx.sheetCache.get(childPath);
    let childPieces: SheetPieces;
    if (cached) {
      childPieces = cached;
    } else {
      const childText = (await readFile(childPath)).toString('latin1');
      const childDir = path.dirname(childPath);
      try {
        childPieces = await importSheetWithHierarchy(childText, { ...opts, source: childPath }, {
          ...ctx,
          depth: ctx.depth + 1,
          stack: [...ctx.stack, childPath],
          asBlock: true,
          topDir: ctx.topDir,
        });
      } catch (err) {
        if (err instanceof AscImportError) {
          throw new AscImportError(err.code, `层次子图 ${childPath}: ${err.message}`, { ...err.detail, child: childPath, ref });
        }
        throw err;
      }
      ctx.sheetCache.set(childPath, childPieces);
    }

    // 端口映射校验：块符号每个引脚必须对应子图端口；子图端口也必须有引脚（否则父图无法连接）。
    const childPorts = childPieces.ports;
    const childPortByName = new Map(childPorts.map((port) => [port.name.toLowerCase(), port]));
    const pinNames = new Set(def.pins.map((pin) => pin.name.toLowerCase()));
    for (const pin of def.pins) {
      if (!childPortByName.has(pin.name.toLowerCase())) {
        throw new AscImportError('HIERARCHY', `块 ${ref}（${blockName}）的引脚 "${pin.name}" 在子图 ${childPath} 中不是 IOPIN/FLAG 端口`, {
          kind: 'port-missing',
          ref,
          block: blockName,
          pin: pin.name,
          child: childPath,
        });
      }
    }
    for (const port of childPorts) {
      if (!pinNames.has(port.name.toLowerCase())) {
        throw new AscImportError('HIERARCHY', `子图 ${childPath} 的端口 "${port.name}" 在块符号（${blockName}）中没有对应引脚，无法连接`, {
          kind: 'unused-child-port',
          ref,
          block: blockName,
          port: port.name,
          child: childPath,
        });
      }
    }

    // 子图指令：分析类上提顶层（SPICE 不允许 subckt 内出现 .tran 等）；.include/.lib 上提并改写路径；
    // 其余（.param/.model/.ic 等）留在块内（与 LTspice -netlist 一致）。
    const childDirectives: string[] = [];
    for (const directive of childPieces.directives) {
      if (ANALYSIS_DIRECTIVE_RE.test(directive)) {
        ctx.hoistedDirectives.push(directive);
        ctx.warnings.push({ code: 'CHILD_ANALYSIS_HOISTED', message: `子图 ${path.basename(childPath)} 的分析指令已上提到顶层：${directive}` });
        continue;
      }
      if (/^\.(include|lib)\b/i.test(directive)) {
        const rewritten = await rewriteChildLibraryLine(directive, path.dirname(childPath), ctx.topDir, ctx.warnings);
        ctx.hoistedLibraries.push(rewritten.line);
        continue;
      }
      childDirectives.push(directive);
    }
    // 子图块体里引用的 ModelFile `.lib` 同样上提（相对路径按子图目录改写）。
    const childLibraryLines: string[] = [];
    for (const line of childPieces.libraryLines) {
      const rewritten = await rewriteChildLibraryLine(line, path.dirname(childPath), ctx.topDir, ctx.warnings);
      if (rewritten.resolved) {
        const rawRef = /^(\s*\.(?:include|lib)\s+)(.+)$/i.exec(line)?.[2]?.trim().replace(/^["']|["']$/g, '') ?? line;
        const modelFile = childPieces.flat.report.modelFiles.find((entry) => entry.raw === rawRef);
        ctx.aggregatedModelFiles.push({ raw: rewritten.line.replace(/^\s*\.(?:include|lib)\s+/i, '').replace(/^"|"$/g, ''), resolved: rewritten.resolved, symbols: modelFile?.symbols ?? [] });
      } else {
        childLibraryLines.push(line);
      }
      ctx.hoistedLibraries.push(rewritten.line);
    }

    const blockBody = [...childPieces.deviceLines, ...childDirectives, ...childLibraryLines];
    const block: BlockDefinition = {
      name: blockName,
      ports: def.pins.map((pin) => pin.name),
      bodyLines: blockBody,
      depth: ctx.depth + 1,
      componentCount: childPieces.flat.report.componentCount,
    };
    collectedBlocks.push(block, ...childPieces.blocks);
    if (!ctx.blockReports.some((entry) => entry.name === blockName)) {
      ctx.blockReports.push({ name: blockName, ports: block.ports, componentCount: childPieces.flat.report.componentCount, depth: ctx.depth + 1 });
    }
    ctx.knownBlocks.add(blockName.toLowerCase());
    ctx.instances.push({
      ref,
      symbol: raw.symbol,
      child: ctx.topDir ? path.relative(ctx.topDir, childPath).replace(/\\/g, '/') || path.basename(childPath) : path.basename(childPath),
      block: blockName,
      depth: ctx.depth,
      ports: def.pins.map((pin) => {
        const port = childPortByName.get(pin.name.toLowerCase());
        return { pin: pin.name, port: port?.name ?? null, polarity: port?.polarity ?? 'Unknown' };
      }),
    });

    // 生成合成 X 符号（每实例唯一名，避免两个实例共用定义时属性冲突）。
    const syntheticName = `__hier_${ctx.depth}_${edits.length}`;
    syntheticSymbols.set(syntheticName.toLowerCase(), syntheticBlockSymbol(def, blockName));
    edits.push({ raw, syntheticName });
    // 同名块定义只保留一份（多层实例或同块多次实例）。
    const key = blockName.toLowerCase();
    const firstPath = seenBlockNames.get(key);
    if (firstPath === undefined) seenBlockNames.set(key, childPath);
  }

  const modifiedText = rewriteHierarchySymbols(normalized, edits);
  const mergedPredefined = new Map<string, string>(opts.predefinedSymbols ?? []);
  for (const [key, value] of syntheticSymbols) mergedPredefined.set(key, value);
  const knownSubcircuits = new Set<string>(opts.knownSubcircuits ?? []);
  for (const block of collectedBlocks) knownSubcircuits.add(block.name.toLowerCase());

  // 子图 sheet 的 IOPIN 只是端口标记（端口已单独解析）；平坦导入前去掉，避免 HIERARCHY 误报。
  const flatText = ctx.asBlock
    ? modifiedText.split(/\r?\n/).filter((line) => !/^\s*IOPIN\b/i.test(line)).join('\n')
    : modifiedText;
  const result = await importFlatSheetText(flatText, {
    ...opts,
    predefinedSymbols: mergedPredefined,
    knownSubcircuits,
  });
  const pieces = splitFlatNetlist(result);
  // 去重块定义（保持父块在前、嵌套块随后，与 LTspice -netlist 顺序一致）。
  const uniqueBlocks: BlockDefinition[] = [];
  const seen = new Set<string>();
  for (const block of collectedBlocks) {
    const key = block.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueBlocks.push(block);
  }
  return {
    flat: result,
    deviceLines: pieces.deviceLines,
    directives: [...pieces.directives, ...ctx.hoistedDirectives],
    libraryLines: [...pieces.libraryLines, ...ctx.hoistedLibraries],
    blocks: uniqueBlocks,
    ports,
  };
}

/**
 * 导入 `.asc`（含跨文件层次图，v0.9）：
 *  - 平坦原理图：与 v1.1 完全一致（直接返回平坦导入结果，零回归）；
 *  - 层次原理图：递归加载子 `.asc`，按块符号引脚/子图 IOPIN 端口映射，生成与
 *    LTspice `-netlist` 结构一致的 X 实例 + `.subckt` 块定义；
 *  - 循环 / 深度超限 / 子图缺失 / 端口不匹配 / 未映射端口 → HIERARCHY fail-closed。
 */
export async function importLtspiceAscText(text: string, opts: ImportAscTextOptions = {}): Promise<AscImportResult> {
  const source = opts.source ?? '<inline .asc>';
  const topDir = source !== '<inline .asc>' ? path.dirname(path.resolve(source)) : undefined;
  const ctx: HierarchyContext = {
    depth: 0,
    stack: topDir && source !== '<inline .asc>' ? [path.resolve(source)] : [],
    maxDepth: opts.maxHierarchyDepth ?? 16,
    topDir,
    asBlock: false,
    knownBlocks: new Set(),
    instances: [],
    blockReports: [],
    hoistedDirectives: [],
    hoistedLibraries: [],
    aggregatedModelFiles: [],
    warnings: [],
    sheetCache: new Map(),
  };
  const pieces = await importSheetWithHierarchy(text, opts, ctx);
  if (ctx.instances.length === 0) return pieces.flat;

  const header = `* LTspice .asc schematic: ${source === '<inline .asc>' ? '(inline)' : path.basename(source)}`;
  const out: string[] = [header, ...pieces.deviceLines];
  if (pieces.blocks.length > 0) {
    out.push('', '* block symbol definitions');
    for (const block of pieces.blocks) {
      out.push(`.subckt ${block.name}${block.ports.length > 0 ? ` ${block.ports.join(' ')}` : ''}`);
      out.push(...block.bodyLines);
      out.push(`.ends ${block.name}`, '');
    }
  }
  out.push(...pieces.directives, ...pieces.libraryLines, '.end', '');
  const netlist = out.join('\n');
  const warnings = [...pieces.flat.report.warnings, ...ctx.warnings];
  const modelFileMap = new Map<string, AscModelFileReport>();
  for (const entry of [...pieces.flat.report.modelFiles, ...ctx.aggregatedModelFiles]) {
    if (!modelFileMap.has(entry.raw)) modelFileMap.set(entry.raw, entry);
  }
  const report: AscImportReport = {
    ...pieces.flat.report,
    warnings,
    modelFiles: [...modelFileMap.values()],
    netlistSha256: createHash('sha256').update(netlist).digest('hex'),
    hierarchy: {
      maxDepth: ctx.instances.reduce((max, instance) => Math.max(max, instance.depth), 0),
      // 父图实例先于子图实例（按深度稳定排序：报告确定性、层级可读）
      instances: [...ctx.instances].sort((a, b) => a.depth - b.depth),
      blocks: [...ctx.blockReports].sort((a, b) => a.depth - b.depth),
    },
  };
  return { netlist, report };
}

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
  // X 子电路符号的 ModelFile（例如 `<ltspice>/lib/sub/AD4000.sub`）也复制进临时目录：
  // 网表按 LTspice 原样写 `.lib <ModelFile 原值>`，临时目录里能解析才能跨目录运行。
  for (const modelFile of result.report.modelFiles) {
    if (!modelFile.resolved || path.isAbsolute(modelFile.raw)) continue;
    const dest = path.join(dir, modelFile.raw);
    try {
      await mkdir(path.dirname(dest), { recursive: true });
      await copyFile(modelFile.resolved, dest);
    } catch {
      /* 复制失败不阻断：原机运行仍可由 LTspice 库路径解析 */
    }
  }
  return {
    netlistPath,
    report: result.report,
    cleanup: async () => { try { await rm(dir, { recursive: true, force: true }); } catch { /* ignore */ } },
  };
}
