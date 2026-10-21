/**
 * TSC → SPICE 网表（纯静态）。
 *
 * 输入：tsc-reader 的组件/导线/引脚 inventory + 原始字节（取值/模型名）。
 * 输出：单份 SPICE 网表文本 + 从 TSC 尾部记录解码出的分析卡（.AC/.TRAN；
 * 见 tsc.ts `readTscAnalysis`）。调用方可用 export.ts 的分析拆分。
 *
 * 当前支持：地、网络标签、V/R/C/L/I/D、子电路、type16 SIN/PULSE/PWL/方波/三角波。
 * 电流/电压表（typeId 5/6）只在其 flags2!=0 时输出 0V 源（TINA 的 ammeter 表示）；
 * 未覆盖的波形/类型进入 errors，生产 CLI 必须失败而不是静默生成错网表。
 */
import { readTscAnalysis, type TscDecodedAnalysis } from './tsc.js';
import { TSC_VALUE_FIELD_OFFSET, type TscComponentRecord, type TscInventory } from './tsc-reader.js';
import { bundledDefaultQCard, bundledModelCard, bundledQModelCard } from './model-cards.js';

interface Pt { x: number; y: number; }

export interface TscNetlistOptions {
  /** 追加的模型文本（通常来自 tina-extract 的 lines）。 */
  modelLines?: string[];
  /** 追加的原始分析/测量卡（用户显式指定，优先于 TSC 解码结果）。 */
  extraLines?: string[];
  /** 是否从 TSC 尾部记录解码分析卡（默认 true）。 */
  decodeAnalysis?: boolean;
  /** 开发期标定用：返回任意坐标的网络名解析器（默认关闭）。 */
  debugNets?: boolean;
}

export interface TscNetlistResult {
  text: string;
  warnings: string[];
  /** 会导致网表电气含义错误的问题；生产 CLI 必须拒绝输出。 */
  errors: string[];
  /** 本次写入网表的分析卡（用户显式卡 + TSC 解码卡）。 */
  analyses: string[];
  /** TSC 解码出的分析参数（可能含未成卡的 DC 数值）。 */
  decodedAnalysis: TscDecodedAnalysis;
  /** 每个组件引脚的最终节点名（调试/回归用）。 */
  componentPins: Array<{ name: string; typeId: number; nodes: string[] }>;
  /** debugNets=true 时提供：任意坐标的网名 + 已解析引脚坐标（标定用）。 */
  debug?: { netAt: (p: Pt) => string; pinMap: Map<string, Pt[]> };
}

const TWO_PIN_TYPES = new Set([5, 6, 9, 10, 11, 13, 14, 15, 16, 23, 33, 34, 37, 43, 44, 64, 67]);
const PIN_LENGTHS = [16, 24, 32, 40, 48, 56, 64, 72, 80];

/**
 * TINA 不会写进 SPICE 网表的符号（仪器/虚拟测试符号）。
 * 依据：20 个 tina-export oracle 样本里，这些 typeId 的组件均不出现在网表中
 * （示波器/信号发生器/测试探头这类符号只参与 GUI 仿真，不产生器件行）。
 */
const SKIP_TYPE_IDS = new Set([32, 35, 46, 47, 52, 59, 60, 61, 81, 83, 86, 96]);

/** 2D 正交变换（8 种：旋转 0/90/180/270 × 镜像）。 */
function orientPins(offsets: Pt[], orientation: number, mirrored: boolean): Pt[] {
  const rot: Pt[] = [
    { x: 1, y: 0 },
    { x: 0, y: 1 },
    { x: -1, y: 0 },
    { x: 0, y: -1 },
  ];
  const r = rot[((orientation / 90) % 4 + 4) % 4]!;
  return offsets.map((p) => {
    const x = mirrored ? -p.x : p.x;
    return { x: r.x * x - r.y * p.y, y: r.y * x + r.x * p.y };
  });
}

/** TSC 组件记录 flags2 编码（XML 对账：bit8=镜像，低 3 位 = 旋转象限 0/1/2/3 → 0°/90°/180°/270°）。 */
function componentOrientation(c: TscComponentRecord): { orientation: number; mirrored: boolean } {
  return { orientation: (c.flags2 & 0x7) * 90, mirrored: (c.flags2 & 0x100) !== 0 };
}

/** 已被显式处理/可安全跳过的 typeId（用于抑制“unsupported” warning）。 */
const HANDLED_TYPE_IDS = new Set([2, 3, 4, 5, 6, 9, 10, 11, 13, 14, 15, 16, 20, 23, 33, 34, 57, 58, 67, 87, 88, 89, 161]);

/**
 * typeId 36 = TINA Potmeter/LongPotmeter（宏 `PotMeter A B C`：R1=A-C=Res*Percent，
 * R2=B-C=Res*(1-Percent)）。Res = 属性块值字段（+0x34@ver0x36），Percent = 值字段后
 * 0x0e 处的 double / 100（oracle 对账：块内 1.0 → `Percent=10M`=0.01；0.25 → 2.5M）。
 * 引脚几何按 oracle 拟合，默认 fail-closed；`TSC_POT_PINS` 可覆盖（`dx,dy;dx,dy;dx,dy`，
 * 顺序 A,B,C），用于研究阶段拟合。
 */
function potmeterPins(): Pt[] {
  const env = process.env['TSC_POT_PINS'];
  if (env) {
    const pts = env.split(';').map((s) => s.trim()).filter(Boolean).map((s) => {
      const [x, y] = s.split(',').map(Number);
      return { x: Number.isFinite(x) ? x! : 0, y: Number.isFinite(y) ? y! : 0 };
    });
    if (pts.length === 3) return pts;
  }
  return [];
}

/**
 * typeId 20 = 电压控制电压源（VCVS，SPICE `E` 器件），TINA 菱形符号四个引脚。
 * 默认布局取自 oracle 对齐（THS4509：Ein1/Ein2 的引脚都落在 pos+{±40,0}/{0,±40}）。
 * `TSC_E_PINS` 环境变量（`dx,dy;dx,dy;dx,dy;dx,dy`）可在研究阶段覆盖做顺序拟合。
 */
function eSourcePins(): Pt[] {
  const env = process.env['TSC_E_PINS'];
  if (env) {
    const pts = env.split(';').map((s) => s.trim()).filter(Boolean).map((s) => {
      const [x, y] = s.split(',').map(Number);
      return { x: Number.isFinite(x) ? x! : 0, y: Number.isFinite(y) ? y! : 0 };
    });
    if (pts.length === 4) return pts;
  }
  return [{ x: -40, y: 0 }, { x: 40, y: 0 }, { x: 0, y: -40 }, { x: 0, y: 40 }];
}

function twoPinCandidates(): Pt[][] {
  const out: Pt[][] = [];
  for (const len of PIN_LENGTHS) {
    for (const axis of [{ x: 0, y: 1 }, { x: 1, y: 0 }]) {
      for (const sign of [1, -1]) {
        out.push([{ x: 0, y: 0 }, { x: axis.x * len * sign, y: axis.y * len * sign }]);
      }
    }
  }
  return out;
}

function key(p: Pt): string {
  return `${p.x},${p.y}`;
}

function baseOffsets(c: TscComponentRecord): Pt[] {
  if (c.typeId === 57) return (c.pins ?? []).map((p) => ({ x: p.dx, y: p.dy }));
  if (c.typeId === 2 || c.typeId === 3 || c.typeId === 4 || c.typeId === 58) return [{ x: 0, y: 0 }];
  // BJT（typeId 87 NPN / 88 PNP）：三引脚 C/B/E；符号局部偏移经 oracle 标定
  // （≥5 样本 + 留一验证 100%）。朝向/镜像来自 flags2（XML 对账）。
  if (c.typeId === 87 || c.typeId === 88) {
    const q = [{ x: 16, y: -24 }, { x: -16, y: 0 }, { x: 16, y: 24 }];
    const { orientation, mirrored } = componentOrientation(c);
    return orientPins(q, orientation, mirrored);
  }
  // typeId 20 = VCVS（E）：4 引脚矩形布局（40×40 角点），经 THS4509/THS4513/THS4520
  // 6 实例 oracle 结构对账（out+ out- in+ in-）；朝向由 flags2 解码。研究期仍可用 TSC_E_PINS 覆盖。
  if (c.typeId === 20) {
    if (process.env['TSC_E_PINS']) return eSourcePins();
    const e = [{ x: 40, y: 0 }, { x: 40, y: 40 }, { x: 0, y: 0 }, { x: 0, y: 40 }];
    const { orientation, mirrored } = componentOrientation(c);
    return orientPins(e, orientation, mirrored);
  }
  // Potmeter（typeId36）引脚几何尚未定案：默认 fail-closed；研究阶段用 TSC_POT_PINS 覆盖。
  if (c.typeId === 36) return potmeterPins();
  // MOSFET（typeId89）：IRFR222 符号布局经 UC28600 oracle incident 对账
  // （D=(16,-24)、G=(-16,8)、S=B=(16,24)；S/B incident R10/R11 == oracle 节点 19）。
  // 2N6756 符号锚点不同（PowerSupplyLimit/CurrentSink 同布局引脚孤立），生成分支仍 fail-closed。
  if (c.typeId === 89) return [{ x: 16, y: -24 }, { x: -16, y: 8 }, { x: 16, y: 24 }, { x: 16, y: 24 }];
  if (TWO_PIN_TYPES.has(c.typeId)) return [{ x: 0, y: 0 }, { x: 0, y: 40 }];
  return [];
}

function onSegment(p: Pt, a: Pt, b: Pt): boolean {
  if (a.x === b.x) return p.x === a.x && p.y >= Math.min(a.y, b.y) && p.y <= Math.max(a.y, b.y);
  if (a.y === b.y) return p.y === a.y && p.x >= Math.min(a.x, b.x) && p.x <= Math.max(a.x, b.x);
  return false;
}

type GeneratorWaveform =
  | { kind: 'sin'; amplitude: number; frequency: number; phase: number }
  | { kind: 'pulse'; amplitude: number; delay: number }
  | { kind: 'pwl'; points: string[] }
  | { kind: 'square'; amplitude: number; frequency: number; rise: number }
  | { kind: 'triangle'; amplitude: number; frequency: number }
  | { kind: 'segments'; levels: [number, number]; durations: number[]; delay: number }
  | { kind: 'unsupported'; code: number };

function parseSpiceNumber(raw: string): number | undefined {
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)([a-z]*)$/i.exec(raw.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return undefined;
  const mult: Record<string, number> = {
    '': 1, t: 1e12, g: 1e9, meg: 1e6, k: 1e3,
    m: 1e-3, u: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15,
  };
  return n * (mult[(m[2] ?? '').toLowerCase()] ?? 1);
}

function analysisInfo(
  extraLines: string[],
  decoded?: TscDecodedAnalysis,
): { stop?: number; hasAnalysis: boolean } {
  let stop: number | undefined;
  let hasAnalysis = false;
  let userTran = false;
  for (const line of extraLines) {
    const t = line.trim();
    if (/^\.tran\b/i.test(t)) {
      hasAnalysis = true;
      userTran = true;
      const tokens = t.split(/\s+/);
      const value = tokens[2] ? parseSpiceNumber(tokens[2]) : undefined;
      if (value !== undefined && value > 0) stop = stop === undefined ? value : Math.max(stop, value);
    } else if (/^\.(ac|noise|dc|op|tf|pz)\b/i.test(t)) {
      hasAnalysis = true;
    }
  }
  // TSC 解码出的分析：用户显式 .TRAN 优先，否则用解码 stop 展开周期波形。
  if (decoded?.ac) hasAnalysis = true;
  if (!userTran && decoded?.tran) {
    hasAnalysis = true;
    stop = decoded.tran.stop;
  }
  return { hasAnalysis, ...(stop !== undefined ? { stop } : {}) };
}

function formatNumber(v: number): string {
  return Number(v.toPrecision(12)).toString();
}

/** 组件属性块里“值”字段的绝对偏移（按记录版本；用于诊断 warning，如 PotMeter 的 Res）。 */
function componentValueOffset(buf: Buffer, c: TscComponentRecord): number | undefined {
  const baseOffset = TSC_VALUE_FIELD_OFFSET[buf[c.offset + 1]!];
  if (baseOffset === undefined) return undefined;
  const idEnd = c.endOffset + c.symbolIdLength;
  if (idEnd + 1 > buf.length) return undefined;
  const descLen = buf[idEnd]!;
  if (descLen > 200) return undefined;
  return idEnd + 1 + descLen + baseOffset;
}

/** 组件属性块起始偏移（值字段偏移 = 块起始 + 版本基准偏移）。 */
function componentBlockStart(buf: Buffer, c: TscComponentRecord): number | undefined {
  const baseOffset = TSC_VALUE_FIELD_OFFSET[buf[c.offset + 1]!];
  if (baseOffset === undefined) return undefined;
  const idEnd = c.endOffset + c.symbolIdLength;
  if (idEnd + 1 > buf.length) return undefined;
  const descLen = buf[idEnd]!;
  if (descLen > 200) return undefined;
  return idEnd + 1 + descLen;
}

/** 读属性块里 NUL 分隔的“长度前缀字符串”（如 typeId85 的模型名/描述）。 */
function blockStrings(buf: Buffer, blockStart: number, max = 6): string[] {
  const out: string[] = [];
  let p = blockStart;
  const end = Math.min(buf.length, blockStart + 0x100);
  while (p < end && out.length < max) {
    const len = buf[p]!;
    if (len < 2 || len > 48 || p + 1 + len > end) { p++; continue; }
    const bytes = buf.subarray(p + 1, p + 1 + len);
    const printable = bytes.every((b) => b >= 32 && b < 127);
    if (printable && buf[p + 1 + len] === 0) {
      out.push(bytes.toString('latin1'));
      p = p + 2 + len;
    } else p++;
  }
  return out;
}

/** 组件属性块里的 TINA 型号名/描述：`01 <len(含 NUL)> <text+NUL> <descLen> <desc+NUL>`。 */
function blockModelPart(buf: Buffer, c: TscComponentRecord): string | undefined {
  const blockStart = componentBlockStart(buf, c);
  if (blockStart === undefined) return undefined;
  const seg = buf.subarray(blockStart, Math.min(buf.length, blockStart + 0x400));
  // 型号串前缀字节有 0x01（多数）与 0x00（如 TPS40200 的 1N2810）两种。
  for (let i = 0; i + 3 < seg.length; i++) {
    if (seg[i] !== 0 && seg[i] !== 1) continue;
    const len = seg[i + 1]!;
    if (len < 3 || len > 60 || i + 2 + len > seg.length) continue;
    const raw = seg.subarray(i + 2, i + 2 + len);
    if (raw[len - 1] !== 0) continue;
    const text = raw.subarray(0, len - 1);
    if (!text.every((b) => b >= 32 && b < 127)) continue;
    const txt = text.toString('latin1');
    if (!/[A-Za-z]/.test(txt) || !/[0-9]/.test(txt)) continue;
    if (/^T_[0-9A-F]{8,}$/i.test(txt)) continue;
    // 后随描述串（长度 + 可打印 + NUL）能排除偶然匹配
    const dLen = seg[i + 2 + len] ?? 0;
    if (dLen < 2 || dLen > 60 || i + 3 + len + dLen > seg.length) continue;
    const desc = seg.subarray(i + 3 + len, i + 3 + len + dLen);
    if (desc[dLen - 1] !== 0 || !desc.subarray(0, dLen - 1).every((b) => b >= 32 && b < 127)) continue;
    return txt;
  }
  return undefined;
}

/** 有内嵌 `.MODEL` 文本的情况；没有则回退内置模型卡（model-cards.ts）。 */
function diodeModelFor(
  buf: Buffer,
  c: TscComponentRecord,
  id: string,
  errors: string[],
): { name: string; card: string } | undefined {
  const embedded = extractEmbeddedModel(buf, c);
  if (embedded) {
    return { name: `D_${embedded.base}_1`, card: `.MODEL D_${embedded.base}_1 ${embedded.type}(${embedded.params})` };
  }
  const part = blockModelPart(buf, c);
  if (!part) { errors.push(`二极管 ${id}: typeId=${c.typeId} 属性块型号不可解析——fail-closed`); return undefined; }
  const card = bundledModelCard(part);
  if (!card) {
    errors.push(`二极管 ${id}: typeId=${c.typeId} 型号 ${part} 的模型卡未内置（TINA 私有模型库 CLCF.CAT 未静态解码）——fail-closed`);
    return undefined;
  }
  return { name: `D_${part}_1`, card };
}

/** type161 等“自带符号定义”的组件块内 pin 记录前缀（与 tsc-reader 的 PIN_PREFIX 相同）。 */
const EMBEDDED_PIN_PREFIX = Buffer.from([0x03, 0x01, 0x00, 0x00, 0x2a, 0x00, 0x00, 0x00]);
const EMBEDDED_PIN_OFFSET = 0x1d;

/** 组件块结束位置：到下一个组件记录（同一文件内偏移更大者）为止。 */
function componentBlockEnd(buf: Buffer, c: TscComponentRecord, inv: TscInventory): number {
  let end = buf.length;
  for (const x of inv.components) {
    if (x.offset > c.offset && x.offset < end) end = x.offset;
  }
  return end;
}

/** typeId161 块内嵌的 pin 记录（名称 + 相对偏移），按记录出现顺序。 */
function embeddedPins(buf: Buffer, c: TscComponentRecord, inv: TscInventory): Array<{ text: string; dx: number; dy: number }> {
  const from = c.offset;
  const to = componentBlockEnd(buf, c, inv);
  const out: Array<{ text: string; dx: number; dy: number }> = [];
  let i = from - 1;
  while ((i = buf.indexOf(EMBEDDED_PIN_PREFIX, i + 1)) >= 0) {
    if (i > to) break;
    const len = buf[i + 8]!;
    if (len < 1 || len > 16) continue;
    const raw = buf.subarray(i + 9, i + 9 + len).toString('latin1').replace(/\0$/, '');
    if (!/^[\x20-\x7e]+$/.test(raw)) continue;
    const o = i + EMBEDDED_PIN_OFFSET;
    if (o + 4 > buf.length) continue;
    out.push({ text: raw, dx: buf.readInt16LE(o), dy: buf.readInt16LE(o + 2) });
  }
  return out;
}

/** type161 的表达式/别名/表数据解析。 */
function type161Model(
  buf: Buffer,
  c: TscComponentRecord,
  inv: TscInventory,
): { pins: Array<{ text: string; dx: number; dy: number }>; controls: string[]; outputs: string[]; expr: string; table?: number[] } | undefined {
  const pins = embeddedPins(buf, c, inv);
  if (pins.length === 0) return undefined;
  const from = c.offset;
  const to = componentBlockEnd(buf, c, inv);
  const seg = buf.subarray(from, Math.min(to, buf.length));
  const texts: string[] = [];
  {
    let cur = '';
    for (const b of seg) {
      if (b >= 32 && b < 127) cur += String.fromCharCode(b);
      else { if (cur.length >= 2) texts.push(cur); cur = ''; }
    }
    if (cur.length >= 2) texts.push(cur);
  }
  const controls = pins.filter((p) => /^N\d+$/.test(p.text)).map((p) => p.text);
  const outputs = pins.filter((p) => !/^N\d+$/.test(p.text)).map((p) => p.text);
  const expr = texts.find((s) => /V\s*\(/.test(s) && !/^V_/.test(s) && !/^V\([A-Za-z0-9_]+\)$/i.test(s))
    ?? texts.find((s) => /V\s*\(/.test(s) && !/^V_/.test(s));
  if (!expr) return undefined;
  // 表数据：表达式文本结束后 u16 count + count*8 doubles（BQ25504 G TABLE）
  let table: number[] | undefined;
  const exprAt = seg.indexOf(Buffer.from(expr, 'latin1'));
  if (exprAt >= 0) {
    let p = exprAt + Buffer.byteLength(expr, 'latin1');
    while (p < seg.length && seg[p] === 0) p++;
    if (p + 2 + 16 <= seg.length) {
      const count = seg.readUInt16LE(p);
      if (count >= 2 && count <= 64 && count % 2 === 0 && p + 2 + count * 8 <= seg.length) {
        const vals: number[] = [];
        let ok = true;
        for (let k = 0; k < count; k++) {
          const v = seg.readDoubleLE(p + 2 + k * 8);
          if (!Number.isFinite(v)) { ok = false; break; }
          vals.push(v);
        }
        if (ok) table = vals;
      }
    }
  }
  return { pins, controls, outputs, expr, ...(table ? { table } : {}) };
}



function extractEmbeddedModel(buf: Buffer, c: TscComponentRecord): { base: string; type: string; params: string } | undefined {
  const blockStart = componentBlockStart(buf, c);
  if (blockStart === undefined) return undefined;
  const region = buf.subarray(blockStart, Math.min(buf.length, blockStart + 0x600)).toString('latin1');
  const idx = region.search(/\.MODEL\s/i);
  if (idx < 0) return undefined;
  const frags = region.slice(idx).split(/[^\x20-\x7e]+/).filter((s) => s.length >= 2);
  let text = '';
  let depth = 0;
  let closed = false;
  for (const frag of frags) {
    if (closed) break;
    text += (text ? ' ' : '') + frag;
    for (const ch of frag) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
    }
    if (depth <= 0 && text.includes(')')) closed = true;
    if (text.length > 700) break;
  }
  text = text.replace(/\s*\+\s*/g, ' ').replace(/\s+/g, ' ').trim();
  // 记录分隔字节会在参数中间留下孤立的小整数（如 "BV=20 2 IBV=..."），剔除。
  text = text.split(' ').filter((tok) => !/^\d{1,2}$/.test(tok)).join(' ');
  const m = /^\.MODEL\s+(\S+)\s+([A-Za-z]\w*)/i.exec(text);
  if (!m) return undefined;
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 0 || close <= open) return undefined;
  return { base: m[1]!, type: m[2]!, params: text.slice(open + 1, close).trim() };
}

/** 真实器件但无法忠实映射时的 fail-closed 说明（不再以 warning 静默跳过）。 */
function failClosedDeviceMessage(buf: Buffer, c: TscComponentRecord, id: string): string {
  switch (c.typeId) {
    case 12:
      return `变压器/耦合符号 ${id}：typeId=12（oracle 展开为两条 L + K 耦合，TSC 未解绕组节点配对与参数）——fail-closed（不再静默跳过）`;
    case 43:
    case 44:
      return `二极管类 ${id}：typeId=${c.typeId}（oracle 为 D + TINA 模型库模型，如 D_BZV80_1/D_CQX35A_1；TSC 只存型号名，模型卡不在 TSC 且不能依赖 TINA 库离线内联）——fail-closed（不再静默跳过）`;
    case 64:
      return `二极管 ${id}：typeId=64 属性块内未找到可解析的 .MODEL 文本——fail-closed（不再静默跳过）`;
    case 87:
    case 88:
      return `BJT ${id}：typeId=${c.typeId}（TSC 内有 .MODEL 文本，但 3 引脚 C/B/E 几何/顺序未解）——fail-closed（不再静默跳过）`;
    case 89:
      return `MOSFET ${id}：typeId=89（oracle 为 M + ME_* 模型；TSC 未存模型参数文本，4 引脚 D/G/S/S 几何未解）——fail-closed（不再静默跳过）`;
    case 161:
      return `受控源 ${id}：typeId=161（oracle 为 E VALUE 表达式；TSC 表达式中的 N1/N2 别名到网名的映射未解）——fail-closed（不再静默跳过）`;
    case 20:
      return `VCVS(E) ${id}：typeId=20 已识别（4 引脚、增益已解码），但每实例引脚顺序未能可靠解码——fail-closed（不再静默跳过）`;
    case 36: {
      const resOffset = componentValueOffset(buf, c);
      const res = resOffset !== undefined && resOffset + 8 <= buf.length ? buf.readDoubleLE(resOffset) : undefined;
      const pctRaw = resOffset !== undefined && resOffset + 0xe + 8 <= buf.length ? buf.readDoubleLE(resOffset + 0xe) : undefined;
      const pct = pctRaw !== undefined && Number.isFinite(pctRaw) && pctRaw > 0 ? pctRaw / 100 : undefined;
      return `电位器宏 ${id}：typeId=36（TINA PotMeter）Res=${res !== undefined && Number.isFinite(res) ? formatNumber(res) : '?'}、` +
        `Percent=${pct !== undefined ? formatNumber(pct) : '?'} 已解码；3 引脚顺序未定——fail-closed（不再静默跳过）`;
    }
    case 85: {
      const blockStart = componentBlockStart(buf, c);
      const strings = blockStart !== undefined ? blockStrings(buf, blockStart).filter((s) => !/^(OP|IC|U)\d/i.test(s)) : [];
      const model = strings[0] ?? '?';
      return `运放宏 ${id}：typeId=85（TINA IC741，模型="${model}"）；TSC 无引脚记录、5 引脚顺序/模型子电路名不可解——fail-closed（不再静默跳过）`;
    }
    case 17: {
      const valueOffset = componentValueOffset(buf, c);
      const gain = valueOffset !== undefined && valueOffset + 8 <= buf.length ? buf.readDoubleLE(valueOffset) : undefined;
      return `CCCS ${id}：typeId=17（电流控制电流源，增益=${gain !== undefined && Number.isFinite(gain) ? formatNumber(gain) : '?'} 已解码）；缺控制电压源名——fail-closed（不再静默跳过）`;
    }
    default:
      return `unsupported component typeId=${c.typeId} (${id})——fail-closed（未支持类型不再静默跳过）`;
  }
}

function periodicPoints(
  waveform: Extract<GeneratorWaveform, { kind: 'square' | 'triangle' }>,
  stop: number | undefined,
): string[] | null {
  const period = 1 / waveform.frequency;
  if (!Number.isFinite(period) || period <= 0) return null;
  const cycles = stop === undefined ? 1 : Math.ceil(stop / period) + 1;
  if (!Number.isFinite(cycles) || cycles < 1 || cycles > 10_000) return null;
  const points: string[] = ['0 0'];
  const add = (t: number, v: number): void => { points.push(`${formatNumber(t)} ${formatNumber(v)}`); };

  if (waveform.kind === 'square') {
    if (!(waveform.rise > 0) || waveform.rise >= period / 2) return null;
    for (let k = 0; k < cycles; k++) {
      const t0 = k * period;
      add(t0 + waveform.rise, waveform.amplitude);
      add(t0 + period / 2 - waveform.rise, waveform.amplitude);
      add(t0 + period / 2 + waveform.rise, -waveform.amplitude);
      add(t0 + period - waveform.rise, -waveform.amplitude);
      add(t0 + period, 0);
    }
  } else {
    for (let k = 0; k < cycles; k++) {
      const t0 = k * period;
      add(t0 + period / 4, waveform.amplitude);
      add(t0 + (3 * period) / 4, -waveform.amplitude);
      add(t0 + period, 0);
    }
  }
  return points;
}

function segmentPoints(
  waveform: Extract<GeneratorWaveform, { kind: 'segments' }>,
  stop: number | undefined,
): string[] | null {
  const period = waveform.durations.reduce((a, b) => a + b, 0);
  if (!(period > 0) || !Number.isFinite(period)) return null;
  const cycles = stop === undefined
    ? 1
    : Math.ceil(Math.max(0, stop - waveform.delay) / period) + 1;
  if (!Number.isFinite(cycles) || cycles < 1 || cycles > 10_000) return null;
  const [a, b] = waveform.levels;
  const values = a !== 0
    ? [a, a, b, b, b, b]
    : [a, a, a, b, b, a];
  const points: string[] = ['0 0'];
  const add = (t: number, v: number): void => { points.push(`${formatNumber(t)} ${formatNumber(v)}`); };
  if (waveform.delay > 0) add(waveform.delay, 0);
  for (let k = 0; k < cycles; k++) {
    let t = waveform.delay + k * period;
    for (let i = 0; i < waveform.durations.length; i++) {
      t += waveform.durations[i]!;
      add(t, values[i]!);
    }
  }
  return points;
}

/**
 * type16 的记录属性块在 value 之后是“波形类型 + 变体 payload”。这不是猜测：
 *   type=2 PULSE:  double 高电平, double 延时, ...
 *   type=4 SIN:    double 幅度, double 频率, double 内部相位
 *   type=9 PWL:    u32 记录数，然后每条记录 u8 len + ASCII 点表 + 4B 尾字段。
 *                  点表有两种打包：早期样例每条记录恰好一个 "time value" 对；
 *                  TINA 9 的部分文件把**多个对塞进同一条记录**
 *                  （例：count=1, text="0 0 10u 5 1.00001 5 1.00002 0"），
 *                  两种都必须支持（历史 bug：只认单对 → 117 个文件报“未支持的波形类型 9”）。
 *   type=3:        d1/d2 两个电平、d3..d8 六段时长、d9 初始延时
 *   type=5 方波 / type=6 三角波：幅度/频率/上升沿
 * 其余类型（type1）的 payload 还没按字段表解析，明确报错而不是猜。
 */
function readGeneratorWaveform(buf: Buffer, c: TscComponentRecord): GeneratorWaveform | undefined {
  const base = TSC_VALUE_FIELD_OFFSET[buf[c.offset + 1]!];
  if (base === undefined) return undefined;
  const idEnd = c.endOffset + c.symbolIdLength;
  if (idEnd + 1 > buf.length) return undefined;
  const descLen = buf[idEnd]!;
  if (descLen < 1 || descLen > 80) return undefined;
  const valueOffset = idEnd + 1 + descLen + base;
  if (valueOffset + 10 > buf.length) return undefined;
  const code = buf[valueOffset + 9]!;

  if (code === 9) {
    if (valueOffset + 18 > buf.length) return undefined;
    const count = buf.readUInt32LE(valueOffset + 14);
    if (count === 0 || count > 10_000) return { kind: 'unsupported', code };
    const points: string[] = [];
    let p = valueOffset + 18;
    for (let i = 0; i < count; i++) {
      if (p >= buf.length) return { kind: 'unsupported', code };
      const len = buf[p]!;
      p++;
      if (len < 1 || len > 250 || p + len > buf.length) return { kind: 'unsupported', code };
      const text = buf.subarray(p, p + len).toString('latin1');
      p += len;
      if (text.charCodeAt(text.length - 1) !== 0) return { kind: 'unsupported', code };
      // 一条记录内可能有 0..N 个 "time value" 对：TINA 的打包变体有
      // 单对/多对、末尾空记录（len=1/2 的空文本）、空白/逗号分隔，
      // 以及 PSpice 风格的 "(time,value)" 括号记录。
      const body = text.slice(0, -1).trim().replace(/[()]/g, '');
      const tokens = body.split(/[\s,]+/).filter(Boolean);
      if (tokens.length === 0) { p += 4; continue; }
      if (tokens.length % 2 !== 0) return { kind: 'unsupported', code };
      for (const token of tokens) {
        if (parseSpiceNumber(token) === undefined) return { kind: 'unsupported', code };
      }
      for (let k = 0; k < tokens.length; k += 2) points.push(`${tokens[k]} ${tokens[k + 1]}`);
      p += 4;
    }
    if (points.length === 0) return { kind: 'unsupported', code };
    return { kind: 'pwl', points };
  }

  // type3：d1/d2 两个电平，d3..d8 六段时长，d9 初始延时。
  // 47 个 oracle 样例验证：初始电平非零时高电平在前两段，否则在后两段。
  if (code === 3) {
    if (valueOffset + 82 > buf.length) return undefined;
    const d: number[] = [];
    for (let i = 0; i < 9; i++) {
      const v = buf.readDoubleLE(valueOffset + 10 + i * 8);
      if (!Number.isFinite(v)) return undefined;
      d.push(v);
    }
    const durations = d.slice(2, 8);
    if (durations.some((v) => v < 0) || d[8]! < 0) return { kind: 'unsupported', code };
    return {
      kind: 'segments',
      levels: [d[0]!, d[1]!],
      durations,
      delay: d[8]!,
    };
  }

  if (valueOffset + 34 > buf.length) return undefined;
  const amplitude = buf.readDoubleLE(valueOffset + 10);
  const frequency = buf.readDoubleLE(valueOffset + 18);
  const phase = buf.readDoubleLE(valueOffset + 26);
  if (![amplitude, frequency, phase].every(Number.isFinite)) return undefined;
  if (code === 4) return { kind: 'sin', amplitude, frequency, phase: phase + 90 };
  if (code === 2) return { kind: 'pulse', amplitude, delay: frequency };
  if (code === 5 && frequency > 0 && phase > 0) {
    return { kind: 'square', amplitude, frequency, rise: phase };
  }
  if (code === 6 && frequency > 0) {
    return { kind: 'triangle', amplitude, frequency };
  }
  return { kind: 'unsupported', code };
}

function deviceName(name: string, prefix: string): string {
  return name.toUpperCase().startsWith(prefix) ? name : `${prefix}${name}`;
}

/** 只保留 .SUBCKT..ENDS 块，避免把 TSC 顶层说明/重复 .param 拼进网表。 */
function isolateSubcktBlocks(lines: string[]): string[] {
  const out: string[] = [];
  let inBlock = false;
  for (const line of lines) {
    if (/^\s*\.subckt\b/i.test(line)) inBlock = true;
    if (inBlock) out.push(line);
    if (inBlock && /^\s*\.ends\b/i.test(line)) inBlock = false;
  }
  return out;
}

export function buildTscNetlist(
  inv: TscInventory,
  buf: Buffer,
  opts: TscNetlistOptions = {},
): TscNetlistResult {
  const warnings: string[] = [];
  const errors: string[] = [];
  /** 从组件属性块提取出的模型卡（typeId64 等），去重后写进网表。 */
  const extraModelLines: string[] = [];
  const decoded = opts.decodeAnalysis === false ? undefined : readTscAnalysis(buf);
  const analysis = analysisInfo(opts.extraLines ?? [], decoded);
  let debugInfo: TscNetlistResult['debug'];
  const designators = new Map<TscComponentRecord, string>();
  const nameCounts = new Map<string, number>();
  // Power/port symbols may carry names like "V+"/"V-" (TINA's internal symbol
  // name); SPICE designators cannot contain '+', so sanitize them for emitted
  // device names. Connectivity comes from the pin map, not from this label.
  const sanitizeDesignator = (name: string): string => name.replace(/[^A-Za-z0-9_.-]/g, '_');
  for (const c of inv.components) {
    const base = sanitizeDesignator(c.name);
    const n = (nameCounts.get(base) ?? 0) + 1;
    nameCounts.set(base, n);
    designators.set(c, n === 1 ? base : `${base}_${n}`);
  }
  const idOf = (c: TscComponentRecord): string => designators.get(c)!;
  const parent = new Map<string, string>();
  const find = (a: string): string => {
    let p = parent.get(a);
    if (!p) { parent.set(a, a); return a; }
    if (p !== a) { p = find(p); parent.set(a, p); }
    return p;
  };
  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  const add = (p: Pt): void => { find(key(p)); };

  // 1) 导线折线内部连通
  for (const w of inv.polylines) {
    for (const p of w.points) add(p);
    for (let i = 1; i < w.points.length; i++) union(key(w.points[i - 1]!), key(w.points[i]!));
  }

  // 2) 地符号（tag-1 === 2；nameLen=0 的记录）
  const groundPoints: Pt[] = [];
  for (const w of inv.wires) {
    if (w.tag - 1 === 2) groundPoints.push({ x: w.y, y: w.w });
  }
  for (const p of groundPoints) {
    add(p);
    for (const w of inv.polylines) {
      for (let i = 1; i < w.points.length; i++) {
        if (onSegment(p, w.points[i - 1]!, w.points[i]!)) union(key(p), key(w.points[i - 1]!));
      }
    }
  }

  // 当前导线/地网络在某个坐标上的根集合（不修改并查集；用于候选短路检测）。
  const rootsAt = (p: Pt): Set<string> => {
    const roots = new Set<string>();
    for (const w of inv.polylines) {
      for (let i = 1; i < w.points.length; i++) {
        if (onSegment(p, w.points[i - 1]!, w.points[i]!)) roots.add(find(key(w.points[i - 1]!)));
      }
    }
    for (const g of groundPoints) if (g.x === p.x && g.y === p.y) roots.add(find(key(g)));
    return roots;
  };

  // 3) 组件引脚：方向/长度候选取“接触导线/地/其它引脚”最多且不短路的一组
  const pinMap = new Map<string, Pt[]>();
  for (const c of inv.components) {
    const pos = { x: c.y, y: c.w };
    const base = c.typeId === 161
      ? embeddedPins(buf, c, inv).map((p) => ({ x: p.dx, y: p.dy }))
      : baseOffsets(c);
    const id = idOf(c);
    if (base.length === 0) {
      pinMap.set(id, []);
      if (SKIP_TYPE_IDS.has(c.typeId)) {
        warnings.push(`TINA 未导出符号（仪器/虚拟测试符号）typeId=${c.typeId} (${id}) — 与 tina-export 行为一致，跳过`);
      } else {
        // 真实器件不得静默丢失：无法忠实映射的类型一律 fail-closed（error）。
        errors.push(failClosedDeviceMessage(buf, c, id));
      }
      continue;
    }

    let best = base;
    let bestScore = -1;
    const candidates = c.typeId === 57 || base.length <= 1
      ? [base]
      : TWO_PIN_TYPES.has(c.typeId)
          ? twoPinCandidates()
          : [base];
    for (const cand of candidates) {
      let score = 0;
      const hits: Array<{ p: Pt; poly: number | null }> = [];
      for (const off of cand) {
        const p = { x: pos.x + off.x, y: pos.y + off.y };
        let hitPoly: number | null = null;
        for (let wi = 0; wi < inv.polylines.length; wi++) {
          const w = inv.polylines[wi]!;
          for (let i = 1; i < w.points.length; i++) {
            if (onSegment(p, w.points[i - 1]!, w.points[i]!)) { score++; hitPoly = wi; }
          }
        }
        // 电阻通常一端接信号、一端接另一个器件/地；地接触不应压过更近的导线连接。
        const groundWeight = c.typeId === 9 || c.typeId === 10 || c.typeId === 11 || c.typeId === 23 || c.typeId === 37 || c.typeId === 43 || c.typeId === 44 || c.typeId === 64 ? 0.5 : 5;
        for (const g of groundPoints) if (g.x === p.x && g.y === p.y) score += groundWeight;
        hits.push({ p, poly: hitPoly });
      }
      // 任意两个引脚落在同一条导线/同一网根上 = 短路，直接重罚（2/3/4 引脚通用）。
      if (c.typeId !== 57 && hits.length >= 2) {
        for (let a = 0; a < hits.length; a++) {
          for (let b = a + 1; b < hits.length; b++) {
            if (hits[a]!.poly !== null && hits[a]!.poly === hits[b]!.poly) score -= 100;
            const ra = rootsAt(hits[a]!.p);
            const rb = rootsAt(hits[b]!.p);
            if ([...ra].some((r) => rb.has(r))) score -= 1000;
          }
        }
      }
      if (score > bestScore) { bestScore = score; best = cand; }
    }
    if (process.env.TSC_DEBUG_PINS === id) {
      console.log(`[tsc] ${id} pos=${pos.x},${pos.y} score=${bestScore} best=${JSON.stringify(best)}`);
    }
    pinMap.set(id, best.map((off) => ({ x: pos.x + off.x, y: pos.y + off.y })));
  }

  // 4) 引脚落到导线上
  for (const pts of pinMap.values()) {
    for (const p of pts) {
      add(p);
      for (const w of inv.polylines) {
        for (let i = 1; i < w.points.length; i++) {
          if (onSegment(p, w.points[i - 1]!, w.points[i]!)) union(key(p), key(w.points[i - 1]!));
        }
      }
    }
  }

  // 5) 地网 → 0；标签 → 名字；其余 → n1/n2...
  const groundRoots = new Set(groundPoints.map((p) => find(key(p))));
  const labels = new Map<string, string>();
  for (const c of inv.components) {
    // 网络标签（type4）+ 电源/地端口（type3/33/58）都参与网络命名，与 TINA 导出一致。
    if (c.typeId !== 4 && c.typeId !== 3 && c.typeId !== 33 && c.typeId !== 58) continue;
    const p = pinMap.get(idOf(c))?.[0];
    if (p) labels.set(find(key(p)), c.name);
  }
  // 宏（type57）引脚名也是 TINA 的网络命名来源（如 VIN_DC/VSS/VDD）。
  for (const c of inv.components) {
    if (c.typeId !== 57 || !c.pins) continue;
    const pts = pinMap.get(idOf(c));
    if (!pts) continue;
    c.pins.forEach((pin, i) => {
      const p = pts[i];
      if (!p || !pin.text) return;
      const root = find(key(p));
      if (!labels.has(root)) labels.set(root, pin.text);
    });
  }

  const named = new Map<string, string>();
  let nextNet = 1;
  const netName = (p: Pt): string => {
    const root = find(key(p));
    const existing = named.get(root);
    if (existing) return existing;
    if (groundRoots.has(root)) { named.set(root, '0'); return '0'; }
    const label = labels.get(root);
    if (label) { named.set(root, label); return label; }
    const name = `n${nextNet++}`;
    named.set(root, name);
    return name;
  };

  if (opts.debugNets) {
    debugInfo = { netAt: netName, pinMap };
  }

  // 6) 生成器件
  const lines: string[] = ['* generated by spicehappy tsc-static'];
  const componentPins: TscNetlistResult['componentPins'] = [];
  for (const c of inv.components) {
    const id = idOf(c);
    const pts = pinMap.get(id) ?? [];
    const nodes = pts.map(netName);
    componentPins.push({ name: id, typeId: c.typeId, nodes });
    const valueOrError = (kind: string): number | undefined => {
      if (c.value === undefined) {
        errors.push(`${kind} ${id}: 未识别到数值字段`);
        return undefined;
      }
      return c.value;
    };

    if (c.typeId === 67 || c.typeId === 14) {
      if (nodes.length < 2) { warnings.push(`source ${id} has <2 pins`); continue; }
      const value = valueOrError('source');
      if (value === undefined) continue;
      lines.push(`${deviceName(id, 'V')} ${nodes[0]} ${nodes[1]} ${value}`);
    } else if (c.typeId === 16) {
      if (nodes.length < 2) { warnings.push(`generator ${id} has <2 pins`); continue; }
      const dc = valueOrError('generator');
      if (dc === undefined) continue;
      const waveform = readGeneratorWaveform(buf, c);
      if (!waveform) {
        errors.push(`generator ${id}: 无法解析波形记录`);
        continue;
      }
      if (waveform.kind === 'unsupported') {
        errors.push(`generator ${id}: 未支持的波形类型 ${waveform.code}`);
        continue;
      }
      let wave: string;
      if (waveform.kind === 'sin') {
        wave = `SIN(0 ${waveform.amplitude} ${waveform.frequency} 0 0 ${waveform.phase})`;
      } else if (waveform.kind === 'pulse') {
        wave = `PULSE(0 ${waveform.amplitude} ${waveform.delay} 0 0 1e19 1e20)`;
      } else if (waveform.kind === 'pwl') {
        wave = `PWL(${waveform.points.join(' ')})`;
      } else {
        if (!analysis.hasAnalysis) {
          errors.push(`generator ${id}: 周期波形需要 .TRAN 或其它分析卡才能展开`);
          continue;
        }
        const points = waveform.kind === 'segments'
          ? segmentPoints(waveform, analysis.stop)
          : periodicPoints(waveform, analysis.stop);
        if (!points) {
          errors.push(`generator ${id}: 周期波形参数/时长超出可展开范围`);
          continue;
        }
        wave = `PWL(${points.join(' ')})`;
      }
      const name = deviceName(id, 'V');
      if (Math.abs(dc) <= 1e-18) {
        lines.push(`${name} ${nodes[0]} ${nodes[1]} DC 0 AC 1 ${wave}`);
      } else {
        const mid = `${id}_mid`;
        lines.push(`${name} ${nodes[0]} ${mid} DC 0 AC 1 ${wave}`);
        lines.push(`${name}_DC ${mid} ${nodes[1]} DC ${dc} AC 0`);
      }
    } else if (c.typeId === 20) {
      // VCVS（E 器件）：out+ out- in+ in- gain
      if (nodes.length < 4) { warnings.push(`VCVS ${id} has <4 pins`); continue; }
      const gain = valueOrError('VCVS');
      if (gain === undefined) continue;
      lines.push(`${deviceName(id, 'E')} ${nodes[0]} ${nodes[1]} ${nodes[2]} ${nodes[3]} ${gain}`);
    } else if (c.typeId === 36) {
      // PotMeter 宏展开：R1=A-C=Res*Percent，R2=B-C=Res*(1-Percent)（与 TSPICE.LIB 定义一致）
      if (nodes.length < 3) { warnings.push(`potmeter ${id} has <3 pins`); continue; }
      const resOffset = componentValueOffset(buf, c);
      const res = resOffset !== undefined && resOffset + 8 <= buf.length ? buf.readDoubleLE(resOffset) : undefined;
      const pctRaw = resOffset !== undefined && resOffset + 0xe + 8 <= buf.length ? buf.readDoubleLE(resOffset + 0xe) : undefined;
      if (res === undefined || !Number.isFinite(res) || res <= 0) { errors.push(`potmeter ${id}: Res 字段非法`); continue; }
      if (pctRaw === undefined || !Number.isFinite(pctRaw) || pctRaw <= 0 || pctRaw > 100) { errors.push(`potmeter ${id}: Percent 字段非法`); continue; }
      const pct = pctRaw / 100;
      const base = deviceName(id, 'R');
      lines.push(`${base}_1 ${nodes[0]} ${nodes[2]} ${formatNumber(res * pct)}`);
      lines.push(`${base}_2 ${nodes[1]} ${nodes[2]} ${formatNumber(res * (1 - pct))}`);
    } else if (c.typeId === 9) {
      if (nodes.length < 2) { warnings.push(`resistor ${id} has <2 pins`); continue; }
      const value = valueOrError('resistor');
      if (value === undefined) continue;
      lines.push(`${deviceName(id, 'R')} ${nodes[0]} ${nodes[1]} ${value}`);
    } else if (c.typeId === 37) {
      // 带 TINA 内部模型名的电容（oracle: `C3 V+ 0 C_CAP_2 47U IC=0`）。
      // C_CAP_* 的模型参数是惰性 TC（≈1.4e-293，等效为 0），按纯 C + 容值导出；
      // 模型名本身由 TINA 模型库在导出时生成，TSC 未保存字符串。
      if (nodes.length < 2) { warnings.push(`capacitor(typeId37) ${id} has <2 pins`); continue; }
      const value = valueOrError('capacitor');
      if (value === undefined) continue;
      lines.push(`${deviceName(id, 'C')} ${nodes[0]} ${nodes[1]} ${value}`);
      warnings.push(`typeId37 ${id}: TINA 内部模型 C_CAP_* 的 TC 参数为惰性值（≈0），按纯电容 + 容值导出`);
    } else if (c.typeId === 10) {
      if (nodes.length < 2) { warnings.push(`capacitor ${id} has <2 pins`); continue; }
      const value = valueOrError('capacitor');
      if (value === undefined) continue;
      lines.push(`${deviceName(id, 'C')} ${nodes[0]} ${nodes[1]} ${value}`);
    } else if (c.typeId === 11) {
      if (nodes.length < 2) { warnings.push(`inductor ${id} has <2 pins`); continue; }
      const value = valueOrError('inductor');
      if (value === undefined) continue;
      lines.push(`${deviceName(id, 'L')} ${nodes[0]} ${nodes[1]} ${value}`);
    } else if (c.typeId === 13 || c.typeId === 15) {
      if (nodes.length < 2) { warnings.push(`current source ${id} has <2 pins`); continue; }
      const value = valueOrError('current source');
      if (value === undefined) continue;
      lines.push(`${deviceName(id, 'I')} ${nodes[0]} ${nodes[1]} ${value}`);
    } else if (c.typeId === 87 || c.typeId === 88) {
      // BJT：属性块内嵌 `.MODEL <part> NPN/PNP (...)`；缺内嵌文本时回退内置模型卡。
      if (nodes.length < 3) { errors.push(`BJT ${id}: 需要 3 个引脚，实际 ${nodes.length}`); continue; }
      const polarity = c.typeId === 87 ? 'N' : 'P';
      const embedded = extractEmbeddedModel(buf, c);
      let modelName: string;
      let card: string;
      if (embedded) {
        modelName = `Q_${embedded.base}_${polarity}_1`;
        card = `.MODEL ${modelName} ${embedded.type}(${embedded.params})`;
      } else {
        const part = blockModelPart(buf, c);
        const bundled = part ? bundledQModelCard(part, polarity) : undefined;
        if (bundled) {
          modelName = `Q_${part}_${polarity}_1`;
          card = bundled;
        } else {
          // TINA 未选具体型号时符号是默认 "SPICE-BJT"（块内只有 NPN/PNP、无型号名）。
          const blockStart = componentBlockStart(buf, c);
          const region = blockStart === undefined ? '' : buf.subarray(blockStart, Math.min(buf.length, blockStart + 0x300)).toString('latin1');
          if (!part && /SPICE-BJT/i.test(region)) {
            modelName = `Q__${polarity === 'N' ? 'NPN' : 'PNP'}_${polarity}_1`;
            card = bundledDefaultQCard(polarity);
          } else {
            errors.push(`BJT ${id}: typeId=${c.typeId} 型号 ${part ?? '?'} 的模型卡未内置——fail-closed`);
            continue;
          }
        }
      }
      lines.push(`${deviceName(id, 'Q')} ${nodes[0]} ${nodes[1]} ${nodes[2]} ${modelName}`);
      if (!extraModelLines.includes(card)) extraModelLines.push(card);
    } else if (c.typeId === 161) {
      // 受控源/E-G：块内自带 pin 记录（N1/N2=控制，O(...)=输出）、别名 V_Nx 与表达式；
      // 有表数据 → G TABLE，否则 E VALUE（oracle 形式：ECS1 VCM 0 VALUE = {...}）。
      const info = type161Model(buf, c, inv);
      if (!info) { errors.push(`受控源 ${id}: typeId=161 块内 pin/表达式不可解析——fail-closed`); continue; }
      const nodeOf = new Map(info.pins.map((p, i) => [p.text, nodes[i]!]));
      const subExpr = info.expr.replace(/V\s*\(\s*([A-Za-z0-9_]+)\s*\)/g, (m, name: string) => {
        const net = nodeOf.get(name);
        return net ? `V(${net},0)` : m;
      });
      const outs = info.outputs.map((n) => nodeOf.get(n)!).filter((x): x is string => x !== undefined);
      if (outs.length === 0) { errors.push(`受控源 ${id}: typeId=161 输出 pin 节点不可解析——fail-closed`); continue; }
      if (info.table && info.table.length >= 2) {
        if (outs.length < 2) { errors.push(`受控源 ${id}: typeId=161 G TABLE 需要 2 个输出 pin`); continue; }
        const pairs: string[] = [];
        for (let i = 0; i + 1 < info.table.length; i += 2) pairs.push(`(${formatNumber(info.table[i]!)},${formatNumber(info.table[i + 1]!)})`);
        lines.push(`${deviceName(id, 'G')} ${outs[0]} ${outs[1]} TABLE {${subExpr}} = ${pairs.join(' ')}`);
      } else {
        const out2 = outs.length >= 2 ? outs[1]! : '0';
        lines.push(`${deviceName(id, 'E')} ${outs[0]} ${out2} VALUE = {${subExpr}}`);
      }
    } else if (c.typeId === 43 || c.typeId === 44) {
      // ZenerDiode / RLED：属性块只存 TINA 型号名，模型卡来自内置表（model-cards.ts）。
      if (nodes.length < 2) { errors.push(`diode(typeId${c.typeId}) ${id} has <2 pins`); continue; }
      const model = diodeModelFor(buf, c, id, errors);
      if (!model) continue;
      lines.push(`${deviceName(id, 'D')} ${nodes[0]} ${nodes[1]} ${model.name}`);
      if (!extraModelLines.includes(model.card)) extraModelLines.push(model.card);
    } else if (c.typeId === 64) {
      // 二极管（typeId64）：优先用属性块内嵌 `.MODEL` 文本；缺文本时回退内置模型卡。
      if (nodes.length < 2) { errors.push(`diode(typeId64) ${id} has <2 pins`); continue; }
      const model = diodeModelFor(buf, c, id, errors);
      if (!model) continue;
      lines.push(`${deviceName(id, 'D')} ${nodes[0]} ${nodes[1]} ${model.name}`);
      if (!extraModelLines.includes(model.card)) extraModelLines.push(model.card);
    } else if (c.typeId === 23) {
      if (nodes.length < 2) { warnings.push(`diode ${id} has <2 pins`); continue; }
      if (!c.modelName) { errors.push(`diode ${id}: 未识别到模型名字段`); continue; }
      lines.push(`${deviceName(id, 'D')} ${nodes[0]} ${nodes[1]} ${c.modelName}`);
    } else if (c.typeId === 57) {
      if (nodes.length < c.pinCount) warnings.push(`subckt ${id}: ${nodes.length}/${c.pinCount} pins resolved`);
      if (!c.modelName) { errors.push(`subckt ${id}: 未识别到模型名字段`); continue; }
      lines.push(`${deviceName(id, 'X')} ${nodes.join(' ')} ${c.modelName}`);
    } else if (c.typeId === 89) {
      // MOSFET（typeId89）：4 引脚 D/G/S/B（符号上 S 与 B 同点）。仅 IRFR222 布局已验证
      // （UC28600 oracle：D=Top_Drain、G=Top_OUT、S/B=19，本网 incident R10/R11 一致）；
      // 2N6756 的符号锚点尚未标定 → 保持 fail-closed，不输出错误网表。
      const part = blockModelPart(buf, c);
      if (part !== 'IRFR222') {
        errors.push(`MOSFET ${id}: typeId=89 型号 ${part ?? '?'} 的符号布局未标定（仅 IRFR222 已验证）——fail-closed`);
        continue;
      }
      if (nodes.length < 4) { errors.push(`MOSFET ${id}: 需要 4 个引脚，实际 ${nodes.length}——fail-closed`); continue; }
      const card = bundledModelCard('IRFR222');
      if (!card) { errors.push(`MOSFET ${id}: IRFR222 模型卡未内置——fail-closed`); continue; }
      const modelName = /^\.MODEL\s+(\S+)/i.exec(card)?.[1] ?? 'ME_IRFR222_N_1';
      lines.push(`${deviceName(id, 'M')} ${nodes[0]} ${nodes[1]} ${nodes[2]} ${nodes[3]} ${modelName} NRD=0 NRS=0`);
      if (!extraModelLines.includes(card)) extraModelLines.push(card);
    } else if (c.typeId === 5 || c.typeId === 6 || c.typeId === 34) {
      // 5/6=表头，34=电流箭头；TINA 网表里都表示为 0V 源（测点）。
      if (nodes.length >= 2 && (c.typeId === 34 || c.flags2 !== 0)) {
        lines.push(`${deviceName(id, 'V')} ${nodes[0]} ${nodes[1]} 0 ; meter ${id}`);
      }
    } else if (c.typeId === 4 || c.typeId === 2 || c.typeId === 3 || c.typeId === 33 || c.typeId === 58) {
      // label / ground / power port / voltage arrow：只参与网络命名
    } else if (pts.length === 0) {
      // warning already emitted
    }
  }

  if (opts.modelLines && opts.modelLines.length > 0) {
    lines.push(...isolateSubcktBlocks(opts.modelLines));
  }
  if (extraModelLines.length > 0) lines.push(...extraModelLines);
  const userLines = opts.extraLines ?? [];
  if (userLines.length > 0) {
    lines.push(...userLines);
  }
  // 分析卡：用户显式卡优先；其余从 TSC 尾部记录解码补上（AC/TRAN）。
  const analyses: string[] = userLines.filter((l) => /^\.(ac|tran|dc|noise|op|tf|pz)\b/i.test(l.trim()));
  const hasUserCard = (re: RegExp): boolean => userLines.some((l) => re.test(l.trim()));
  if (decoded?.warnings && decoded.warnings.length > 0) warnings.push(...decoded.warnings);
  if (decoded?.ac && !hasUserCard(/^\.ac\b/i)) {
    lines.push(decoded.ac.card);
    analyses.push(decoded.ac.card);
  }
  if (decoded?.tran && !hasUserCard(/^\.tran\b/i)) {
    lines.push(decoded.tran.card);
    analyses.push(decoded.tran.card);
  }
  if (decoded?.dc) {
    warnings.push(
      `DC 扫描参数已从 TSC 解码（start=${decoded.dc.start}, stop=${decoded.dc.stop}），但扫描源/启用标志未解码，未生成 .DC 卡`,
    );
  }
  lines.push('.END');

  return {
    text: `${lines.join('\n')}\n`,
    warnings,
    errors,
    analyses,
    decodedAnalysis: decoded ?? { warnings: [] },
    componentPins,
    ...(debugInfo ? { debug: debugInfo } : {}),
  };
}



















