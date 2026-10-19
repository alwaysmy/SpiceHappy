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
}

export interface TscWireRecord {
  kind: 'wire';
  offset: number;
  x: number;
  y: number;
  w: number;
  h: number;
  f1: number;
  flags: number;
  symbolId: string;
}

export type TscRecord = TscComponentRecord | TscWireRecord;

export interface TscInventory {
  components: TscComponentRecord[];
  wires: TscWireRecord[];
}

const COMPONENT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const SYMBOL_ID_RE = /^(?:T_[0-9A-F]{8,}|[0-9A-F]{10,})$/i;

/** 允许文本末尾有一个 NUL（记录里的结尾符）。 */
function printableAscii(s: string): boolean {
  return /^[\x20-\x7e]*\0?$/.test(s);
}

function parseAt(buf: Buffer, offset: number, magicLength: number): TscRecord | null {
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
    return { kind: 'component', offset, name, x, y, w, h, f1, flags, flags2, pinCount, symbolId };
  }

  // 导线：nameLen=0，无 flags2/pinCount；直接是 idLen。
  if (o + 1 > buf.length) return null;
  const idLen = buf[o++]!;
  if (idLen === 0 || idLen > 128 || o + idLen > buf.length) return null;
  const symbolId = buf.subarray(o, o + idLen).toString('latin1').replace(/\0$/, '');
  if (!SYMBOL_ID_RE.test(symbolId)) return null;
  if (x > 50_000 || y > 50_000 || w > 50_000 || Math.abs(h) > 50_000) return null;
  return { kind: 'wire', offset, x, y, w, h, f1, flags, symbolId };
}

/** 扫描整份 .TSC，按文件偏移排序返回组件与导线。 */
export function readTscInventory(buf: Buffer): TscInventory {
  const found = new Map<number, TscRecord>();
  for (const magic of TSC_RECORD_MAGICS) {
    let i = -1;
    while ((i = buf.indexOf(magic, i + 1)) >= 0) {
      if (found.has(i)) continue;
      const rec = parseAt(buf, i, magic.length);
      if (rec) found.set(i, rec);
    }
  }
  const records = [...found.values()].sort((a, b) => a.offset - b.offset);
  return {
    components: records.filter((r): r is TscComponentRecord => r.kind === 'component'),
    wires: records.filter((r): r is TscWireRecord => r.kind === 'wire'),
  };
}

export async function readTscInventoryFile(file: string): Promise<TscInventory> {
  return readTscInventory(await readFile(file));
}
