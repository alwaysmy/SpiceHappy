/**
 * oracle 对比器（研究/回归用）——在旧 `tests/probes/netlist-signature.ts` 基础上修正口径：
 *
 *  1. **续行**：TINA/PSpice 网表长行以 `+` 开头续行（如长 PWL/E 源行）；
 *     旧解析把 `+` 行当器件（TPS40007 中 12 条续行 → 10 个假器件）。
 *  2. **数值归一**：`parseValue` 统一 1K/1k/1000、1u/1e-6、1MEG/1meg 等；
 *     器件值口径按 SPICE：`M`=milli（10M = 0.01），`MEG`=1e6。
 *  3. **表头/仪表语义**：`V… n1 n2` 无值 = 0V 源（TINA 把 ammeter 导出为无值 V 源）；
 *     `V… n1 n2 PWL(...)` 无 DC 时 DC 分量按 0。
 *
 * 注意：这是测试/研究工具，不是产品代码；product 侧不依赖它。
 */

import { createHash } from 'node:crypto';

export interface Device {
  type: string;
  nodes: string[];
  value: string;
  model?: string;
}

export function parseValue(raw: string): string {
  const s = raw.trim().toLowerCase().replace(/[{}()]/g, '');
  const m = /^([+-]?\d*\.?\d+(?:e[+-]?\d+)?)([a-z]*)$/.exec(s);
  if (!m) return s;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return s;
  const suffix = m[2] ?? '';
  const mult: Record<string, number> = {
    '': 1, k: 1e3, meg: 1e6, g: 1e9, t: 1e12,
    m: 1e-3, u: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15,
  };
  const v = suffix in mult ? n * mult[suffix]! : n;
  return Number(v.toPrecision(10)).toString();
}

/** 合并 `+` 续行（续行正文与上一行用空格连接），返回逻辑行。 */
export function joinContinuations(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (/^\s*\+/.test(line)) {
      const body = line.replace(/^\s*\+\s?/, '');
      if (out.length > 0) out[out.length - 1] = `${out[out.length - 1]} ${body}`;
      continue;
    }
    out.push(line);
  }
  return out;
}

const WAVEFORM_ARGS = /^(pwl|sin|pulse|exp|sffm|am)\b/i;

export function parseDevices(text: string): Device[] {
  const out: Device[] = [];
  let inSubckt = false;
  for (const raw of joinContinuations(text)) {
    const line = raw.replace(/;.*$/, '').trim();
    if (!line || line.startsWith('*')) continue;
    if (/\((?:PSpice|TINA Netlist Editor) format\)/i.test(line)) continue;
    if (/^\.subckt\b/i.test(line)) { inSubckt = true; continue; }
    if (/^\.ends\b/i.test(line)) { inSubckt = false; continue; }
    if (inSubckt || line.startsWith('.')) continue;
    const toks = line.split(/\s+/);
    const name = toks[0]!;
    const type = name[0]!.toUpperCase();
    if (type === 'X') {
      const model = toks.at(-1)!;
      out.push({ type, nodes: toks.slice(1, -1), value: '', model: model.replace(/_0$/i, '') });
    } else if ('RCLVID'.includes(type)) {
      if (toks.length < 3) continue;
      let rawValue = toks[3] ?? '';
      if (/^(dc|ac)$/i.test(rawValue) && toks[4]) rawValue = toks[4]!;
      // 无显式 DC 值的 V/I 源：0V/0A（TINA ammeter 导出即此形态）；
      // 纯波形参数（无 DC 前缀）时 DC 分量同为 0。
      if (rawValue === '' || WAVEFORM_ARGS.test(rawValue)) rawValue = '0';
      out.push({ type, nodes: toks.slice(1, 3), value: parseValue(rawValue) });
    }
  }
  return out;
}

export function signature(devices: Device[]): string {
  const ids = devices.map((_, i) => `d${i}`);
  const nets = [...new Set(devices.flatMap((d) => d.nodes))];
  const netIds = new Map(nets.map((n, i) => [n, `n${i}`]));
  const adj = new Map<string, string[]>();
  for (const id of ids) adj.set(id, []);
  for (const n of nets) adj.set(netIds.get(n)!, []);
  devices.forEach((d, i) => {
    for (const n of d.nodes) {
      const nid = netIds.get(n)!;
      adj.get(`d${i}`)!.push(nid);
      adj.get(nid)!.push(`d${i}`);
    }
  });
  const color = new Map<string, string>();
  devices.forEach((d, i) => color.set(`d${i}`, `D:${d.type}:${d.value}:${d.model ?? ''}`));
  nets.forEach((n) => color.set(netIds.get(n)!, n === '0' ? 'GND' : 'NET'));

  for (let round = 0; round < 4; round++) {
    const next = new Map<string, string>();
    for (const id of [...ids, ...nets.map((n) => netIds.get(n)!)]) {
      const neigh = [...(adj.get(id) ?? [])].map((x) => color.get(x)!).sort();
      next.set(id, createHash('sha1').update(`${color.get(id)}|${neigh.join(',')}`).digest('hex').slice(0, 16));
    }
    for (const [k, v] of next) color.set(k, v);
  }
  return [...color.entries()]
    .filter(([id]) => id.startsWith('d'))
    .map(([, c]) => c)
    .sort()
    .join(';');
}

export type DeviceStatus = 'MATCH' | 'DIFF' | 'EMPTY' | 'ONE_EMPTY';

/** 与 tsc-batch-regress/recheck 相同的判定口径（非空 + 签名）。 */
export function compareNetlists(staticText: string, oracleText: string): DeviceStatus {
  const s = parseDevices(staticText);
  const o = parseDevices(oracleText);
  if (s.length === 0 && o.length === 0) return 'EMPTY';
  if (s.length === 0 || o.length === 0) return 'ONE_EMPTY';
  return signature(s) === signature(o) ? 'MATCH' : 'DIFF';
}
