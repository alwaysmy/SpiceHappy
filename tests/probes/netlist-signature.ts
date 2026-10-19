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

export function parseDevices(text: string): Device[] {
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
    } else if ('RCLVID'.includes(type)) {
      if (toks.length < 3) continue;
      let rawValue = toks[3] ?? '';
      if (/^(dc|ac)$/i.test(rawValue) && toks[4]) rawValue = toks[4]!;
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
