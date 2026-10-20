/**
 * TINA .TSC 记录扫描器（纯静态，不依赖 TINA）。
 *
 * 这不是完整网表解析器——只负责把 GUI 文档里的
 *   - 组件实例记录（名称/位置/引脚数/符号 ID）
 *   - 导线记录（线段包围盒/符号 ID）
 * 稳定地扫出来，作为后续 netlist 重建的输入。
 *
 * 记录字段（TINA 9.3.150，RTD3 / Divider 两个样例验证）：
 *
 *   component:
 *     u32 x, u16 y, u16 w, i16 h, i16 f1,
 *     u8 flags, u8 nameLen, name[nameLen] (含 NUL),
 *     u16 flags2, u16 pinCount, u16 reserved,
 *     u8 symbolIdLen, symbolId[symbolIdLen]
 *
 *   wire:
 *     u32 x, u16 y, u16 w, i16 h, i16 f1,
 *     u8 flags, u8 nameLen=0,
 *     u8 symbolIdLen, symbolId[symbolIdLen]
 *
 * 记录头魔法在不同文件里出现 `02 36 00` / `02 42 00` 两种（版本差异），
 * 扫描时两种都尝试；用字段合法性 + 名称/符号 ID 形态过滤模型文本里的
 * 假阳性。
 */
import { readFile } from 'node:fs/promises';

export const TSC_RECORD_MAGICS: readonly Buffer[] = [
  Buffer.from([0x02, 0x36, 0x00]),
  Buffer.from([0x02, 0x42, 0x00]),
];

export interface TscComponentRecord {
  kind: 'component';
  offset: number;
  /** 记录前的 tag 字节；对组件 tag = typeId + 1（TINA 9.3.150 样例验证）。 */
  tag: number;
  typeId: number;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  f1: number;
  flags: number;
  flags2: number;
  pinCount: number;
  symbolId: string;
  /** symbolId 的字节长度。 */
  symbolIdLength: number;
  /** symbolId 起始偏移（历史字段名；不是 symbolId 结束位置）。 */
  endOffset: number;
  /** 记录属性块里的数值（R/C/L/V/I 等）；没有数值的器件为 undefined。 */
  value?: number;
  /** 二极管/子电路的模型名（按类型固定字段读取）。 */
  modelName?: string;
  /** 子电路/宏符号的引脚偏移（相对组件位置）；普通 2 引脚器件通常为空。 */
  pins?: TscPin[];
}

export interface TscPin {
  offset: number;
  text: string;
  dx: number;
  dy: number;
}

export interface TscWireRecord {
  kind: 'wire';
  offset: number;
  tag: number;
  x: number;
  y: number;
  w: number;
  h: number;
  f1: number;
  flags: number;
  symbolId: string;
}

export type TscRecord = TscComponentRecord | TscWireRecord;

/** TSC 里的导线对象（折线点，不是上面的 nameLen=0 符号记录）。 */
export interface TscPolyline {
  offset: number;
  symbolId: string;
  points: Array<{ x: number; y: number }>;
}

export interface TscInventory {
  components: TscComponentRecord[];
  /** nameLen=0 的符号记录（地/端口等），不是真正的导线折线。 */
  wires: TscWireRecord[];
  /** 真正的导线折线（点列表）。 */
  polylines: TscPolyline[];
}

const COMPONENT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const SYMBOL_ID_RE = /^(?:T_[0-9A-F]{8,}|[0-9A-F]{10,})$/i;

/** 允许文本末尾有一个 NUL（记录里的结尾符）。 */
function printableAscii(s: string): boolean {
  return /^[\x20-\x7e]*\0?$/.test(s);
}

/**
 * 带数值的组件类型。数值字段位于 symbolId 之后的属性块：
 *   u8 descLen + desc[descLen] + 固定属性块
 * 数值 double 在固定属性块内；不同记录版本差 0/2 字节。
 *
 * 字段偏移由记录版本决定，不扫描“像数字的 double”。已用 REF3312 /
 * Divider / TLV431 / TPS40007 / TPS40055 等与 TINA oracle 对账。
 */
const VALUE_TYPE_IDS = new Set([9, 10, 11, 13, 14, 15, 16, 20, 37, 67]);
/** 记录版本 → 属性块内 value double 的固定偏移。 */
export const TSC_VALUE_FIELD_OFFSET: Record<number, number> = {
  0x36: 0x34,
  0x37: 0x34,
  0x39: 0x34,
  0x42: 0x36,
};

/** 读取组件记录里的数值字段；只对确定有该字段的类型/版本生效。 */
function readComponentValue(buf: Buffer, c: TscComponentRecord): number | undefined {
  if (!VALUE_TYPE_IDS.has(c.typeId)) return undefined;
  const base = TSC_VALUE_FIELD_OFFSET[buf[c.offset + 1]!];
  if (base === undefined) return undefined;
  const idEnd = c.endOffset + c.symbolIdLength;
  if (idEnd + 1 > buf.length) return undefined;
  const descLen = buf[idEnd]!;
  if (descLen < 1 || descLen > 80 || idEnd + 1 + descLen > buf.length) return undefined;
  const desc = buf.subarray(idEnd + 1, idEnd + 1 + descLen).toString('latin1');
  if (!printableAscii(desc) || desc.charCodeAt(desc.length - 1) !== 0) return undefined;
  const valueOffset = idEnd + 1 + descLen + base;
  if (valueOffset + 8 > buf.length) return undefined;
  const value = buf.readDoubleLE(valueOffset);
  if (!Number.isFinite(value) || Math.abs(value) > 1e15) return undefined;
  return value;
}

function readModelNameAt(buf: Buffer, offset: number): string | undefined {
  if (offset < 0 || offset >= buf.length) return undefined;
  const len = buf[offset]!;
  if (len < 1 || len > 80 || offset + 1 + len > buf.length) return undefined;
  const raw = buf.subarray(offset + 1, offset + 1 + len).toString('latin1');
  if (!printableAscii(raw) || raw.charCodeAt(raw.length - 1) !== 0) return undefined;
  const name = raw.slice(0, -1).trim();
  return /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name) ? name : undefined;
}

/**
 * 模型名字段按类型固定：
 *   type=57 子电路：属性块 +0x05；
 *   type=23 二极管：属性块里 value 的同一位置，是长度前缀字符串。
 */
function readComponentModelName(buf: Buffer, c: TscComponentRecord): string | undefined {
  const idEnd = c.endOffset + c.symbolIdLength;
  if (idEnd + 1 > buf.length) return undefined;
  const descLen = buf[idEnd]!;
  if (descLen < 1 || descLen > 80 || idEnd + 1 + descLen > buf.length) return undefined;
  const blockStart = idEnd + 1 + descLen;
  if (c.typeId === 57) return readModelNameAt(buf, blockStart + 0x05);
  if (c.typeId === 23) {
    const base = TSC_VALUE_FIELD_OFFSET[buf[c.offset + 1]!];
    return base === undefined ? undefined : readModelNameAt(buf, blockStart + base);
  }
  return undefined;
}

function parseAt(buf: Buffer, offset: number, magicLength: number): TscRecord | null {
  if (offset < 1) return null;
  const tag = buf[offset - 1]!;
  let o = offset + magicLength;
  if (o + 4 + 2 + 2 + 2 + 2 + 2 > buf.length) return null;

  const x = buf.readUInt32LE(o); o += 4;
  const y = buf.readUInt16LE(o); o += 2;
  const w = buf.readUInt16LE(o); o += 2;
  const h = buf.readInt16LE(o); o += 2;
  const f1 = buf.readInt16LE(o); o += 2;
  const flags = buf[o++]!;
  const nameLen = buf[o++]!;
  if (nameLen > 64 || o + nameLen + 1 > buf.length) return null;

  const nameRaw = buf.subarray(o, o + nameLen).toString('latin1');
  o += nameLen;
  if (!printableAscii(nameRaw)) return null;
  const name = nameRaw.replace(/\0$/, '');

  // 组件：nameLen > 0，后面是 flags2/pinCount/reserved/idLen。
  if (nameLen > 0) {
    if (!COMPONENT_NAME_RE.test(name)) return null;
    if (o + 2 + 2 + 2 + 1 > buf.length) return null;
    const flags2 = buf.readUInt16LE(o); o += 2;
    const pinCount = buf.readUInt16LE(o); o += 2;
    o += 2; // reserved
    const idLen = buf[o++]!;
    if (pinCount === 0 || pinCount > 64 || idLen === 0 || idLen > 128) return null;
    if (o + idLen > buf.length) return null;
    const symbolId = buf.subarray(o, o + idLen).toString('latin1').replace(/\0$/, '');
    if (!SYMBOL_ID_RE.test(symbolId)) return null;
    if (x > 50_000 || y > 50_000 || w > 50_000 || Math.abs(h) > 50_000) return null;
    const component: TscComponentRecord = {
      kind: 'component',
      offset,
      tag,
      typeId: tag - 1,
      name,
      x, y, w, h, f1, flags, flags2, pinCount, symbolId,
      symbolIdLength: idLen,
      endOffset: o,
    };
    const value = readComponentValue(buf, component);
    if (value !== undefined) component.value = value;
    const modelName = readComponentModelName(buf, component);
    if (modelName !== undefined) component.modelName = modelName;
    return component;
  }

  // 导线：nameLen=0，无 flags2/pinCount；直接是 idLen。
  if (o + 1 > buf.length) return null;
  const idLen = buf[o++]!;
  if (idLen === 0 || idLen > 128 || o + idLen > buf.length) return null;
  const symbolId = buf.subarray(o, o + idLen).toString('latin1').replace(/\0$/, '');
  if (!SYMBOL_ID_RE.test(symbolId)) return null;
  if (x > 50_000 || y > 50_000 || w > 50_000 || Math.abs(h) > 50_000) return null;
  return { kind: 'wire', offset, tag, x, y, w, h, f1, flags, symbolId };
}

const PIN_PREFIX = Buffer.from([0x03, 0x01, 0x00, 0x00, 0x2a, 0x00, 0x00, 0x00]);
const PIN_RECORD_LEN = 0x36;
export const PIN_OFFSET_IN_RECORD = 0x1d;

/** 子电路符号的 pin 记录：text + 相对偏移。 */
export function readTscPins(buf: Buffer): TscPin[] {
  const out: TscPin[] = [];
  let i = -1;
  while ((i = buf.indexOf(PIN_PREFIX, i + 1)) >= 0) {
    const textLen = buf[i + 8]!;
    if (textLen < 1 || textLen > 8) continue;
    const textRaw = buf.subarray(i + 9, i + 9 + textLen).toString('latin1');
    if (!/^[\x20-\x7e]+\0?$/.test(textRaw)) continue;
    const off = i + PIN_OFFSET_IN_RECORD;
    if (off + 4 > buf.length) continue;
    const dx = buf.readInt16LE(off);
    const dy = buf.readInt16LE(off + 2);
    if (Math.abs(dx) > 2000 || Math.abs(dy) > 2000) continue;
    out.push({ offset: i, text: textRaw.replace(/\0$/, ''), dx, dy });
    i += PIN_RECORD_LEN - 1;
  }
  return out;
}

function attachPins(components: TscComponentRecord[], pins: TscPin[]): void {
  for (const pin of pins) {
    let host: TscComponentRecord | null = null;
    for (const c of components) {
      if (c.typeId !== 57 || c.offset >= pin.offset) continue;
      if (pin.offset - c.offset > 0x1000) continue;
      if (host === null || c.offset > host.offset) host = c;
    }
    if (!host) continue;
    host.pins ??= [];
    if (host.pins.length < host.pinCount) host.pins.push(pin);
  }
}

/** 扫描整份 .TSC，按文件偏移排序返回组件与导线。 */
export function readTscInventory(buf: Buffer): TscInventory {
  const found = new Map<number, TscRecord>();
  // 记录头第三字节不固定（02 36 / 02 42 / 02 39 ...），统一按 02 ?? 00 扫描，
  // 再靠字段合法性过滤文本里的假阳性。
  for (let i = 0; i + 3 <= buf.length; i++) {
    if (buf[i] !== 0x02 || buf[i + 2] !== 0x00) continue;
    const rec = parseAt(buf, i, 3);
    if (rec) found.set(i, rec);
  }
  const records = [...found.values()].sort((a, b) => a.offset - b.offset);
  const components = records.filter((r): r is TscComponentRecord => r.kind === 'component');
  attachPins(components, readTscPins(buf));
  return {
    components,
    wires: records.filter((r): r is TscWireRecord => r.kind === 'wire'),
    polylines: readTscPolylines(buf),
  };
}

/**
 * 导线折线：记录形如
 *   u8 25 (idLen) + 25B symbolId + 10B header + u16 flags + u32 dataLen
 *   + i16 bbox x1/y1/x2/y2 + u16 pointCount + pointCount*(i16 x,y)
 *   + ff ff 00 00 00 00 ff ff
 * 只有一个 0x19 字节不足为凭，用 ID 形态 + 点数量/坐标/trailer 联合校验。
 */
function readPolylineBody(
  buf: Buffer,
  i: number,
  pointsStart: number,
  symbolId: string,
): TscPolyline | null {
  const flags = buf.readUInt16LE(i);
  if (flags > 0x1000) return null;
  const dataLen = buf.readUInt32LE(i + 2);
  if (dataLen === 0 || dataLen > 100_000) return null;
  let o = i + 6;
  const x1 = buf.readInt16LE(o); o += 2;
  const y1 = buf.readInt16LE(o); o += 2;
  const x2 = buf.readInt16LE(o); o += 2;
  const y2 = buf.readInt16LE(o); o += 2;
  const count = buf.readUInt16LE(o); o += 2;
  if (count < 2 || count > 200) return null;
  if (o + count * 4 + 8 > buf.length) return null;
  const points: Array<{ x: number; y: number }> = [];
  for (let p = 0; p < count; p++) {
    const x = buf.readInt16LE(o); o += 2;
    const y = buf.readInt16LE(o); o += 2;
    if (x < -10_000 || x > 50_000 || y < -10_000 || y > 50_000) return null;
    points.push({ x, y });
  }
  if (buf[o] !== 0xff || buf[o + 1] !== 0xff || buf[o + 6] !== 0xff || buf[o + 7] !== 0xff) return null;
  return { offset: pointsStart, symbolId, points };
}

export function readTscPolylines(buf: Buffer): TscPolyline[] {
  const out: TscPolyline[] = [];
  const seen = new Set<number>();
  const seenPoints = new Set<string>();
  const push = (p: TscPolyline | null): void => {
    if (!p) return;
    const key = p.points.map((q) => `${q.x},${q.y}`).join(';');
    if (seenPoints.has(key)) return;
    seenPoints.add(key);
    out.push(p);
  };

  // 变体 A：idLen=25 + symbolId + 9B header
  for (let i = 0; i < buf.length - 1; i++) {
    if (buf[i] !== 25 || seen.has(i)) continue;
    const idStart = i + 1;
    const idEnd = idStart + 25;
    if (idEnd + 10 + 2 + 4 + 8 + 2 > buf.length) continue;
    const idRaw = buf.subarray(idStart, idEnd).toString('latin1');
    if (!/^T_[0-9A-F]{20,}\0$/i.test(idRaw)) continue;

    seen.add(i);
    push(readPolylineBody(buf, idEnd + 9, i, idRaw.replace(/\0$/, '')));
  }

  // 变体 B：无 symbolId，记录以 01 开头
  for (let i = 0; i < buf.length - 1; i++) {
    if (buf[i] !== 1 || seen.has(i)) continue;
    if (i + 1 + 2 + 4 + 8 + 2 > buf.length) continue;
    push(readPolylineBody(buf, i + 1, i, ''));
  }

  return out.sort((a, b) => a.offset - b.offset);
}

export async function readTscInventoryFile(file: string): Promise<TscInventory> {
  return readTscInventory(await readFile(file));
}


