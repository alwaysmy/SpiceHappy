/**
 * Netlist front-end for the native simulation backend.
 *
 * Scope (v1): R / C / L / V / I / E / G / F / H / D / Q / M with explicit
 * numeric values; `.model` parameter blocks for D/Q/M. Anything the engine
 * cannot evaluate is rejected with an actionable error instead of being
 * silently approximated — the external solvers remain the escape hatch.
 */

export type NativeElementKind = 'R' | 'C' | 'L' | 'V' | 'I' | 'E' | 'G' | 'F' | 'H' | 'D' | 'Q' | 'M';

export type NativeSourceSpec =
  | {
      kind: 'pulse';
      v1: number;
      v2: number;
      td: number;
      tr: number;
      tf: number;
      pw: number;
      per: number;
    }
  | {
      kind: 'sin';
      vo: number;
      va: number;
      freq: number;
      td: number;
      theta: number;
      phase: number;
    }
  | { kind: 'pwl'; points: Array<[number, number]> };

export interface NativeElement {
  kind: NativeElementKind;
  /** Upper-case instance name (V1, R2…). */
  name: string;
  /** Lower-case node names; ground is the empty string. */
  nodes: string[];
  /** Primary value: R/C/L ohms-farads-henries, source DC value, controlled-source gain. */
  value: number;
  ctrlNodes?: [string, string];
  ctrlSrc?: string;
  params: Record<string, number>;
  model?: string;
  acMag: number;
  acPhase: number;
  /** Time-domain waveform (transient only); DC/AC use value/acMag. */
  source?: NativeSourceSpec;
}

export interface NativeModel {
  name: string;
  type: string;
  params: Record<string, number>;
}

export interface NativeNetlist {
  elements: NativeElement[];
  models: Map<string, NativeModel>;
  warnings: string[];
  /** Raw `.meas` cards (evaluated after the analysis by native/meas.ts). */
  meas: string[];
  /** Circuit temperature from `.temp` / `.options temp` (default 27 °C). */
  temperatureC: number;
}

const SCALE: Record<string, number> = {
  t: 1e12,
  g: 1e9,
  meg: 1e6,
  k: 1e3,
  m: 1e-3,
  u: 1e-6,
  n: 1e-9,
  p: 1e-12,
  f: 1e-15,
};

const UNIT_SUFFIXES = new Set(['', 'v', 'a', 'hz', 'ohm', 's', 'h', 'w', 'f']);

/** Parse a SPICE numeric token (1k, 2.2uF, 1e-3, 10MEG). */
export function parseSpiceNumber(token: string): number {
  const t = token.trim();
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)([a-zA-Z]*)$/.exec(t);
  if (!m) throw new Error(`unsupported numeric value '${token}' (native backend only accepts explicit numbers)`);
  const base = Number.parseFloat(m[1]!);
  const suffix = m[2]!.toLowerCase();
  if (!suffix) return base;
  if (suffix.startsWith('meg')) return base * SCALE['meg']!;
  const lead = suffix[0]!;
  if (SCALE[lead] !== undefined) return base * SCALE[lead]!;
  if (UNIT_SUFFIXES.has(suffix)) return base;
  throw new Error(`unknown unit suffix in '${token}'`);
}

const GROUND = new Set(['0', 'gnd', 'ground']);

function node(name: string): string {
  const n = name.toLowerCase();
  return GROUND.has(n) ? '' : n;
}

function parseParams(tokens: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const tok of tokens) {
    if (!tok || tok === '(' || tok === ')') continue;
    const eq = tok.indexOf('=');
    if (eq < 0) continue;
    const key = tok.slice(0, eq).trim().toLowerCase();
    const value = tok.slice(eq + 1).trim().replace(/[()]/g, '');
    if (!key || !value) continue;
    out[key] = parseSpiceNumber(value);
  }
  return out;
}

function isParamToken(tok: string): boolean {
  return tok.includes('=');
}

function tokenize(line: string): string[] {
  return line.replace(/,/g, ' ').split(/\s+/).filter(Boolean);
}

function parseWaveform(kind: string, args: string, line: string): NativeSourceSpec {
  const nums = tokenize(args).map((t) => parseSpiceNumber(t));
  if (kind === 'pulse') {
    if (nums.length < 2) throw new Error(`PULSE needs at least v1 and v2: ${line}`);
    const [v1, v2, td = 0, tr = 0, tf = 0, pw = Number.POSITIVE_INFINITY, per = Number.POSITIVE_INFINITY] = nums;
    return { kind: 'pulse', v1: v1!, v2: v2!, td, tr, tf, pw, per };
  }
  if (kind === 'sin') {
    if (nums.length < 1) throw new Error(`SIN needs at least the offset: ${line}`);
    const [vo, va = 0, freq = 0, td = 0, theta = 0, phase = 0] = nums;
    return { kind: 'sin', vo: vo!, va, freq, td, theta, phase };
  }
  if (kind === 'pwl') {
    if (nums.length < 2 || nums.length % 2 !== 0) throw new Error(`PWL needs t/v pairs: ${line}`);
    const points: Array<[number, number]> = [];
    for (let i = 0; i < nums.length; i += 2) points.push([nums[i]!, nums[i + 1]!]);
    return { kind: 'pwl', points };
  }
  throw new Error(`unsupported waveform ${kind}: ${line}`);
}

function defaultSourceValue(source: NativeSourceSpec | undefined): number {
  if (!source) return 0;
  if (source.kind === 'pulse') return source.v1;
  if (source.kind === 'sin') return source.vo;
  return source.points[0]?.[1] ?? 0;
}

const UNSUPPORTED: Record<string, string> = {  X: 'subcircuits (.subckt / X devices)',
  B: 'behavioral sources (B devices)',
  S: 'voltage-controlled switches (S devices)',
  W: 'current-controlled switches (W devices)',
  T: 'transmission lines (T devices)',
  K: 'coupled inductors (K devices)',
  J: 'JFETs (J devices)',
  Z: 'MESFETs (Z devices)',
};

/** Parse netlist text into the native engine's element list. Throws on unsupported input. */
export function parseNativeNetlist(text: string): NativeNetlist {
  const warnings: string[] = [];
  const models = new Map<string, NativeModel>();
  const elements: NativeElement[] = [];
  const meas: string[] = [];
  let temperatureC = 27;

  // Join continuation lines before scanning.
  const joined: string[] = [];
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (/^\s*\+/.test(raw) && joined.length > 0) {
      joined[joined.length - 1] += ` ${raw.replace(/^\s*\+/, '').trim()}`;
    } else {
      joined.push(raw);
    }
  }

  for (const raw of joined) {
    const line = raw.replace(/;.*$/, '').trim();
    if (!line || line.startsWith('*')) continue;
    if (/^\s*\.end\b/i.test(line)) break;

    if (/^\s*\.subckt\b/i.test(line) || /^\s*\.ends\b/i.test(line)) {
      throw new Error('native backend does not support .subckt yet — flatten the hierarchy or use an external solver');
    }
    if (/^\s*\.include\b/i.test(line) || /^\s*\.lib\b/i.test(line)) {
      throw new Error(`native backend does not load ${line.split(/\s+/)[0]} files yet — flatten the netlist or use an external solver`);
    }
    if (/^\s*\.model\b/i.test(line)) {
      const m = /^\.model\s+(\S+)\s+(\S+)\s*(?:\((.*)\))?\s*$/i.exec(line);
      if (!m) throw new Error(`malformed .model line: ${line}`);
      const name = m[1]!.toLowerCase();
      const type = m[2]!.toLowerCase();
      const params = parseParams(tokenize(m[3] ?? ''));
      models.set(name, { name, type, params });
      const supported: Record<string, Set<string>> = {
        d: new Set(['is', 'n', 'bv', 'ibv']),
        q: new Set(['is', 'bf', 'br']),
        m: new Set(['vto', 'kp', 'lambda']),
      };
      const allowed = supported[type];
      if (allowed) {
        const ignored = Object.keys(params).filter((k) => !allowed.has(k));
        if (ignored.length > 0) {
          warnings.push(`model ${name} (${type}): parameters ignored by native backend: ${ignored.join(', ')}`);
        }
      }
      continue;
    }
    if (line.startsWith('.')) {
      if (/^\.temp\b/i.test(line)) {
        const values = tokenize(line.replace(/^\.temp\b/i, ''));
        if (values.length !== 1) {
          throw new Error(`native backend supports only a single .temp value (got ${values.length}) — use an external solver for temperature sweeps`);
        }
        temperatureC = parseSpiceNumber(values[0]!);
        if (!Number.isFinite(temperatureC)) throw new Error(`invalid .temp value: ${line}`);
        continue;
      }
      if (/^\.(options|option)\b/i.test(line)) {
        const opts = tokenize(line.replace(/^\.(options|option)\b/i, ''));
        for (const opt of opts) {
          const kv = /^([^=]+)=(.+)$/.exec(opt);
          if (kv && kv[1]!.toLowerCase() === 'temp') {
            temperatureC = parseSpiceNumber(kv[2]!);
            if (!Number.isFinite(temperatureC)) throw new Error(`invalid .options temp value: ${line}`);
          } else {
            warnings.push(`directive ignored by native backend: ${line}`);
            break;
          }
        }
        continue;
      }
      if (/^\.title\b/i.test(line)) continue;
      if (/^\.meas(?:ure)?\b/i.test(line)) {
        // Kept for post-analysis evaluation (native/meas.ts); unsupported
        // constructs fail closed there instead of being silently dropped.
        meas.push(line);
        continue;
      }
      if (/^\.(ic|nodeset|param)\b/i.test(line)) {
        warnings.push(`directive ignored by native backend: ${line}`);
        continue;
      }
      // Analysis cards are handled by the caller; anything else is unsupported.
      if (/^\.(ac|tran|dc|op|noise|tf|pz)\b/i.test(line)) continue;
      throw new Error(`unsupported directive for native backend: ${line}`);
    }

    if (line.includes('{') || line.includes('}')) {
      throw new Error(`parameter expressions are not supported by native backend: ${line}`);
    }
    if (/format\)/i.test(line) && !line.includes('=')) {
      warnings.push(`ignored export title line: ${line.slice(0, 80)}`);
      continue;
    }

    const p = tokenize(line);
    const name = p[0]!;
    const kind = name[0]!.toUpperCase();
    if (UNSUPPORTED[kind]) {
      throw new Error(`native backend does not support ${UNSUPPORTED[kind]} (element ${name})`);
    }
    if (!'RVICLDQME GFH'.replace(/ /g, '').includes(kind)) {
      // A title line (e.g. `cload3 (PSpice format)`) is not an element.
      warnings.push(`ignored unrecognized line: ${line.slice(0, 80)}`);
      continue;
    }

    const el = (): NativeElement => ({
      kind: kind as NativeElementKind,
      name: name.toUpperCase(),
      nodes: [],
      value: 0,
      params: {},
      acMag: 0,
      acPhase: 0,
    });

    switch (kind) {
      case 'R':
      case 'C':
      case 'L': {
        if (p.length < 4) throw new Error(`malformed ${kind} element: ${line}`);
        const e = el();
        e.nodes = [node(p[1]!), node(p[2]!)];
        e.value = parseSpiceNumber(p[3]!);
        elements.push(e);
        break;
      }
      case 'V':
      case 'I': {
        if (p.length < 4) throw new Error(`malformed ${kind} source: ${line}`);
        const e = el();
        e.nodes = [node(p[1]!), node(p[2]!)];
        const rest = p.slice(3).join(' ');
        const wave = /\b(pulse|sin|pwl)\s*\(([^)]*)\)/i.exec(rest);
        let prefix = rest;
        if (wave) {
          e.source = parseWaveform(wave[1]!.toLowerCase(), wave[2]!, line);
          prefix = rest.slice(0, wave.index) + rest.slice(wave.index + wave[0].length);
        }
        const prefixTokens = tokenize(prefix);
        let dc: number | null = null;
        let i = 0;
        while (i < prefixTokens.length) {
          const tok = prefixTokens[i]!.toLowerCase();
          if (tok === 'dc') {
            dc = parseSpiceNumber(prefixTokens[++i] ?? '');
            i++;
          } else if (tok === 'ac') {
            e.acMag = parseSpiceNumber(prefixTokens[++i] ?? '1');
            i++;
            if (prefixTokens[i] !== undefined && !isParamToken(prefixTokens[i]!)) {
              e.acPhase = parseSpiceNumber(prefixTokens[i]!);
              i++;
            }
          } else if (/^(exp|sffm|am|trnoise|trrandom)\b/i.test(tok)) {
            throw new Error(`source waveform '${tok}' is not supported by native backend yet (${name}) — use PULSE/SIN/PWL or an external solver`);
          } else if (isParamToken(prefixTokens[i]!)) {
            i++;
          } else {
            dc = parseSpiceNumber(prefixTokens[i]!);
            i++;
          }
        }
        e.value = dc ?? defaultSourceValue(e.source);
        elements.push(e);
        break;
      }
      case 'E':
      case 'G': {
        if (p.length < 6) throw new Error(`malformed ${kind} source: ${line}`);
        const e = el();
        e.nodes = [node(p[1]!), node(p[2]!)];
        e.ctrlNodes = [node(p[3]!), node(p[4]!)];
        e.value = parseSpiceNumber(p[5]!);
        elements.push(e);
        break;
      }
      case 'F':
      case 'H': {
        if (p.length < 5) throw new Error(`malformed ${kind} source: ${line}`);
        const e = el();
        e.nodes = [node(p[1]!), node(p[2]!)];
        e.ctrlSrc = p[3]!.toUpperCase();
        e.value = parseSpiceNumber(p[4]!);
        elements.push(e);
        break;
      }
      case 'D': {
        if (p.length < 3) throw new Error(`malformed diode: ${line}`);
        const e = el();
        e.nodes = [node(p[1]!), node(p[2]!)];
        const rest = p.slice(3);
        const modelTok = rest.find((t) => !isParamToken(t));
        if (modelTok) e.model = modelTok.toLowerCase();
        e.params = parseParams(rest);
        elements.push(e);
        break;
      }
      case 'Q': {
        if (p.length < 5) throw new Error(`malformed BJT (expected C B E [S] model): ${line}`);
        const e = el();
        // Non-parameter tokens are [C, B, E, (S,) model]; 4 → 3 nodes, 5+ → 4 nodes.
        const nonParams = p.slice(1).filter((t) => !isParamToken(t));
        const nodeCount = nonParams.length >= 5 ? 4 : 3;
        e.nodes = p.slice(1, 1 + nodeCount).map(node);
        const rest = p.slice(1 + nodeCount);
        const modelTok = rest.find((t) => !isParamToken(t));
        if (modelTok) e.model = modelTok.toLowerCase();
        e.params = parseParams(rest);
        elements.push(e);
        break;
      }
      case 'M': {
        if (p.length < 6) throw new Error(`malformed MOSFET (expected D G S B model): ${line}`);
        const e = el();
        e.nodes = p.slice(1, 5).map(node);
        const rest = p.slice(5);
        const modelTok = rest.find((t) => !isParamToken(t));
        if (modelTok) e.model = modelTok.toLowerCase();
        e.params = parseParams(rest);
        elements.push(e);
        break;
      }
    }
  }

  if (elements.length === 0) throw new Error('native backend found no supported elements in the netlist');
  if (Math.abs(temperatureC - 27) > 1e-9) {
    throw new Error(
      `native backend does not model temperature dependence yet (.temp ${temperatureC} °C) — use an external solver rather than silently simulating at 27 °C`,
    );
  }
  return { elements, models, warnings, meas, temperatureC };
}
