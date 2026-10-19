/**
 * TSC → SPICE 网表（纯静态，原型）。
 *
 * 输入：tsc-reader 的组件/导线/引脚 inventory + 原始字节（取值/模型名）。
 * 输出：单份 SPICE 网表文本（不含分析卡；调用方可用 export.ts 的分析拆分）。
 *
 * 当前支持：地、网络标签、电压源、电阻、电容、子电路。
 * 电流/电压表（typeId 5/6）只在其 flags2!=0 时输出 0V 源（TINA 的 ammeter 表示）；
 * 其余未知 typeId 明确 warning，不静默生成错误器件。
 */
import type { TscComponentRecord, TscInventory } from './tsc-reader.js';

interface Pt { x: number; y: number; }

export interface TscNetlistOptions {
  /** 追加的模型文本（通常来自 tina-extract 的 lines）。 */
  modelLines?: string[];
  /** 追加的原始分析/测量卡。 */
  extraLines?: string[];
}

export interface TscNetlistResult {
  text: string;
  warnings: string[];
  /** 每个组件引脚的最终节点名（调试/回归用）。 */
  componentPins: Array<{ name: string; typeId: number; nodes: string[] }>;
}

const TWO_PIN_TYPES = new Set([5, 6, 9, 10, 11, 13, 14, 15, 16, 23, 33, 34, 67]);
const PIN_LENGTHS = [16, 24, 32, 40, 48, 56, 64, 72, 80];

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
  if (TWO_PIN_TYPES.has(c.typeId)) return [{ x: 0, y: 0 }, { x: 0, y: 40 }];
  return [];
}

function onSegment(p: Pt, a: Pt, b: Pt): boolean {
  if (a.x === b.x) return p.x === a.x && p.y >= Math.min(a.y, b.y) && p.y <= Math.max(a.y, b.y);
  if (a.y === b.y) return p.y === a.y && p.x >= Math.min(a.x, b.x) && p.x <= Math.max(a.x, b.x);
  return false;
}

function scanModelName(buf: Buffer, c: TscComponentRecord): string {
  const end = Math.min(c.endOffset + 300, buf.length);
  for (let i = c.endOffset; i < end - 1; i++) {
    const len = buf[i]!;
    if (len < 3 || len > 48 || i + 1 + len > end) continue;
    const s = buf.subarray(i + 1, i + 1 + len).toString('latin1').replace(/\0$/, '');
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(s)) continue;
    return s;
  }
  return c.name;
}

function scanValue(buf: Buffer, c: TscComponentRecord): number | null {
  const start = c.offset + 0x50;
  const end = Math.min(c.offset + 0x90, buf.length - 8);
  for (let i = start; i < end; i++) {
    const v = buf.readDoubleLE(i);
    if (!Number.isFinite(v) || v === 0) continue;
    if (Math.abs(v) < 1e-15 || Math.abs(v) > 1e12) continue;
    // 跳过 1/2/4/8 附近的图形字段假阳性
    if ([1, 2, 4, 8].some((x) => Math.abs(v - x) < 1e-9)) continue;
    return v;
  }
  return null;
}

function deviceName(c: TscComponentRecord, prefix: string): string {
  return c.name.toUpperCase().startsWith(prefix) ? c.name : `${prefix}${c.name}`;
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
    const base = baseOffsets(c);
    if (base.length === 0) {
      pinMap.set(c.name, []);
      if (![2, 3, 4, 5, 6, 9, 10, 11, 13, 14, 15, 16, 23, 33, 34, 57, 58, 67].includes(c.typeId)) {
        warnings.push(`unsupported component typeId=${c.typeId} (${c.name})`);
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
        const groundWeight = c.typeId === 9 ? 0 : 5;
        for (const g of groundPoints) if (g.x === p.x && g.y === p.y) score += groundWeight;
        hits.push({ p, poly: hitPoly });
      }
      // 2 引脚器件的两个引脚落在同一条导线上 = 短路，直接重罚。
      if (hits.length >= 2 && hits[0]!.poly !== null && hits[0]!.poly === hits[1]!.poly) score -= 100;
      // 更一般的短路：两个引脚接触的导线/地根集合有交集。
      if (c.typeId !== 57 && hits.length >= 2) {
        const r1 = rootsAt(hits[0]!.p);
        const r2 = rootsAt(hits[1]!.p);
        if ([...r1].some((r) => r2.has(r))) score -= 1000;
      }
      if (score > bestScore) { bestScore = score; best = cand; }
    }
    if (process.env.TSC_DEBUG_PINS === c.name) {
      console.log(`[tsc] ${c.name} pos=${pos.x},${pos.y} score=${bestScore} best=${JSON.stringify(best)}`);
    }
    pinMap.set(c.name, best.map((off) => ({ x: pos.x + off.x, y: pos.y + off.y })));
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
    if (c.typeId !== 4) continue;
    const p = pinMap.get(c.name)?.[0];
    if (p) labels.set(find(key(p)), c.name);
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

  // 6) 生成器件
  const lines: string[] = ['* generated by spicehappy tsc-static'];
  const componentPins: TscNetlistResult['componentPins'] = [];
  for (const c of inv.components) {
    const pts = pinMap.get(c.name) ?? [];
    const nodes = pts.map(netName);
    componentPins.push({ name: c.name, typeId: c.typeId, nodes });

    if (c.typeId === 67 || c.typeId === 14 || c.typeId === 33) {
      if (nodes.length < 2) { warnings.push(`source ${c.name} has <2 pins`); continue; }
      lines.push(`${deviceName(c, 'V')} ${nodes[0]} ${nodes[1]} ${scanValue(buf, c) ?? 0}`);
    } else if (c.typeId === 16) {
      // TINA 的电压发生器导出为 Vin(PWL) + Vin_DC(DC) 两个串联源。
      if (nodes.length < 2) { warnings.push(`generator ${c.name} has <2 pins`); continue; }
      const mid = `${c.name}_mid`;
      lines.push(`${deviceName(c, 'V')} ${nodes[0]} ${mid} 0`);
      lines.push(`${deviceName(c, 'V')}_DC ${mid} ${nodes[1]} ${scanValue(buf, c) ?? 0}`);
    } else if (c.typeId === 9) {
      if (nodes.length < 2) { warnings.push(`resistor ${c.name} has <2 pins`); continue; }
      lines.push(`${deviceName(c, 'R')} ${nodes[0]} ${nodes[1]} ${scanValue(buf, c) ?? 0}`);
    } else if (c.typeId === 10) {
      if (nodes.length < 2) { warnings.push(`capacitor ${c.name} has <2 pins`); continue; }
      lines.push(`${deviceName(c, 'C')} ${nodes[0]} ${nodes[1]} ${scanValue(buf, c) ?? 0}`);
    } else if (c.typeId === 11) {
      if (nodes.length < 2) { warnings.push(`inductor ${c.name} has <2 pins`); continue; }
      lines.push(`${deviceName(c, 'L')} ${nodes[0]} ${nodes[1]} ${scanValue(buf, c) ?? 0}`);
    } else if (c.typeId === 13 || c.typeId === 15 || c.typeId === 34) {
      if (nodes.length < 2) { warnings.push(`current source ${c.name} has <2 pins`); continue; }
      lines.push(`${deviceName(c, 'I')} ${nodes[0]} ${nodes[1]} ${scanValue(buf, c) ?? 0}`);
    } else if (c.typeId === 23) {
      if (nodes.length < 2) { warnings.push(`diode ${c.name} has <2 pins`); continue; }
      lines.push(`${deviceName(c, 'D')} ${nodes[0]} ${nodes[1]} ${scanModelName(buf, c)}`);
    } else if (c.typeId === 57) {
      if (nodes.length < c.pinCount) warnings.push(`subckt ${c.name}: ${nodes.length}/${c.pinCount} pins resolved`);
      lines.push(`${deviceName(c, 'X')} ${nodes.join(' ')} ${scanModelName(buf, c)}`);
    } else if (c.typeId === 5 || c.typeId === 6) {
      // TINA 的电流表在网表里是 0V 源；flags2=0 的测点只参与节点，不生成器件。
      if (c.flags2 !== 0 && nodes.length >= 2) {
        lines.push(`${deviceName(c, 'V')} ${nodes[0]} ${nodes[1]} 0 ; meter ${c.name}`);
      }
    } else if (c.typeId === 4 || c.typeId === 2 || c.typeId === 3 || c.typeId === 58) {
      // label / ground / power port：只参与网络命名
    } else if (pts.length === 0) {
      // warning already emitted
    }
  }

  if (opts.modelLines && opts.modelLines.length > 0) {
    lines.push(...isolateSubcktBlocks(opts.modelLines));
  }
  if (opts.extraLines && opts.extraLines.length > 0) {
    lines.push(...opts.extraLines);
  }
  lines.push('.END');

  return { text: `${lines.join('\n')}\n`, warnings, componentPins };
}
