/**
 * 开发期差分工具：比较静态导出的网表与 TINA oracle 网表的拓扑/器件值。
 * 用法：npx tsx tests/probes/tsc-diff.ts <static.cir> <oracle.cir>
 *
 * 忽略：节点名、器件名、注释、.SUBCKT 内部行。
 * 比较：器件类型/值/模型 + 经过节点重命名不变的颜色细化签名。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

interface Device {
  type: string;
  nodes: string[];
  value: string;
  model?: string;
}

function parseValue(raw: string): string {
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

function parseDevices(text: string): Device[] {
  const out: Device[] = [];
  let inSubckt = false;
  for (const raw of text.split(/\r?\n/)) {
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
    } else if ('RC LVID'.replace(/ /g, '').includes(type)) {
      if (toks.length < 3) continue;
      out.push({ type, nodes: toks.slice(1, 3), value: parseValue(toks[3] ?? '') });
    }
  }
  return out;
}

function signature(devices: Device[]): string {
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
    .map(([id, c]) => `${c}`)
    .sort()
    .join(';');
}

const [staticPath, oraclePath] = process.argv.slice(2);
if (!staticPath || !oraclePath) {
  console.error('usage: tsx tests/probes/tsc-diff.ts <static.cir> <oracle.cir>');
  process.exit(2);
}
const a = parseDevices(readFileSync(staticPath, 'latin1'));
const b = parseDevices(readFileSync(oraclePath, 'latin1'));
if (process.env.TSC_DIFF_VERBOSE) {
  console.log('static devices', a);
  console.log('oracle devices', b);
}
const sa = signature(a);
const sb = signature(b);
console.log(`static: ${a.length} devices  ${sa}`);
console.log(`oracle: ${b.length} devices  ${sb}`);
console.log(sa === sb ? 'MATCH (topology + values modulo node/device names)' : 'DIFF');
process.exitCode = sa === sb ? 0 : 1;
