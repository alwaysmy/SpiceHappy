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

/**
 * Initial conditions parsed from `.ic` / `.nodeset` directives.
 *
 * - `.ic v(node)=x` / `.ic i(Lname)=y`：UIC 瞬态初始条件（电容初压由两端节点电压差
 *   决定，电感初流直接给出）。
 * - `.nodeset v(node)=x`：DC 工作点 Newton 的初值猜测（只影响收敛路径/多解选择）。
 *
 * 两者都按首节点→第二节点为正方向（与 MNA 支路电流约定一致）；未知节点/电感名与
 * 非法语法在解析期 fail-closed（不静默忽略）。
 */
export interface NativeInitialConditions {
  /** node（小写） → 初始电压（V） */
  nodeVoltages: Map<string, number>;
  /** 电感实例名（大写，如 L1） → 初始电流（A），正方向 = 首节点→第二节点 */
  inductorCurrents: Map<string, number>;
}

export interface NativeNetlist {
  elements: NativeElement[];
  models: Map<string, NativeModel>;
  warnings: string[];
  /** Raw `.meas` cards (evaluated after the analysis by native/meas.ts). */
  meas: string[];
  /** Raw `.four` cards (Fourier post-processing of the last transient period). */
  four: string[];
  /** Circuit temperature from `.temp` / `.options temp` (default 27 °C). */
  temperatureC: number;
  ic: NativeInitialConditions;
  nodeset: Map<string, number>;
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

interface ParsedIcEntry {
  kind: 'v' | 'i';
  target: string;
  value: number;
}

/**
 * 解析 `.ic` / `.nodeset` 的 body（允许多项、任意大小写/空格；
 * 多项之间用空白或逗号分隔，`+` 续行在扫描前已拼接）。
 */
function parseInitialConditionEntries(line: string, directive: 'ic' | 'nodeset'): ParsedIcEntry[] {
  const body = line.replace(/^\.(?:ic|nodeset)\b/i, '');
  const entries: ParsedIcEntry[] = [];
  const re = /([vi])\s*\(\s*([^()]*?)\s*\)\s*=\s*([^\s,]+)/gi;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const gap = body.slice(last, m.index);
    if (gap.trim().length > 0 && !/^[,\s]+$/.test(gap)) {
      throw new Error(`malformed .${directive} directive (unparsed '${gap.trim()}'): ${line}`);
    }
    const kind = m[1]!.toLowerCase() as 'v' | 'i';
    const targetRaw = m[2]!.trim();
    if (!targetRaw) throw new Error(`malformed .${directive} directive (empty target): ${line}`);
    if (targetRaw.includes(',')) {
      throw new Error(
        `native backend does not support differential ${kind}(${targetRaw}) in .${directive}; set both node voltages explicitly (v(a)=x v(b)=y)`,
      );
    }
    if (directive === 'nodeset' && kind === 'i') {
      throw new Error(`native .nodeset only supports v(node)=value, got i(${targetRaw}): ${line}`);
    }
    entries.push({ kind, target: targetRaw, value: parseSpiceNumber(m[3]!) });
    last = re.lastIndex;
  }
  const tail = body.slice(last).trim();
  if (tail.length > 0) throw new Error(`malformed .${directive} directive (unparsed '${tail}'): ${line}`);
  if (entries.length === 0) {
    throw new Error(`malformed .${directive} directive (expected v(node)=value${directive === 'ic' ? ' or i(Lname)=value' : ''}): ${line}`);
  }
  return entries;
}

/** Parse netlist text into the native engine's element list. Throws on unsupported input. */
export function parseNativeNetlist(text: string): NativeNetlist {
  const warnings: string[] = [];
  const models = new Map<string, NativeModel>();
  const elements: NativeElement[] = [];
  const meas: string[] = [];
  const four: string[] = [];
  let temperatureC = 27;
  const ic: NativeInitialConditions = { nodeVoltages: new Map(), inductorCurrents: new Map() };
  const nodeset = new Map<string, number>();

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
      if (type === 'pnp' || type === 'pmos') {
        throw new Error(
          `native backend does not support ${type.toUpperCase()} polarity yet (model ${name}) — use an external solver rather than silently simulating it as ${type === 'pnp' ? 'NPN' : 'NMOS'}`,
        );
      }
      const supported: Record<string, Set<string>> = {
        d: new Set(['is', 'n', 'bv', 'ibv']),
        npn: new Set(['is', 'bf', 'br']),
        q: new Set(['is', 'bf', 'br']),
        nmos: new Set(['vto', 'kp', 'lambda']),
        m: new Set(['vto', 'kp', 'lambda']),
      };
      const allowed = supported[type];
      if (allowed) {
        const ignored = Object.keys(params).filter((k) => !allowed.has(k));
        if (ignored.length > 0) {
          warnings.push(`model ${name} (${type}): parameters ignored by native backend: ${ignored.join(', ')}`);
        }
      } else if (type !== 'd') {
        warnings.push(`model ${name}: unsupported model type '${type}' is not evaluated by native backend`);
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
      if (/^\.four\b/i.test(line)) {
        // Fourier post-processing of the last transient period (native/analyze.ts).
        four.push(line);
        continue;
      }
      if (/^\.(param)\b/i.test(line)) {
        warnings.push(`directive ignored by native backend: ${line}`);
        continue;
      }
      if (/^\.ic\b/i.test(line)) {
        for (const entry of parseInitialConditionEntries(line, 'ic')) {
          if (entry.kind === 'v') {
            const n = node(entry.target);
            if (n === '') throw new Error(`.ic cannot set the ground node voltage: ${line}`);
            ic.nodeVoltages.set(n, entry.value);
          } else {
            const name = entry.target.toUpperCase();
            ic.inductorCurrents.set(name, entry.value);
          }
        }
        continue;
      }
      if (/^\.nodeset\b/i.test(line)) {
        for (const entry of parseInitialConditionEntries(line, 'nodeset')) {
          const n = node(entry.target);
          if (n === '') throw new Error(`.nodeset cannot set the ground node voltage: ${line}`);
          nodeset.set(n, entry.value);
        }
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

  // Instance-level parameters that native does not model must not be silent.
  for (const e of elements) {
    const ignoredInstance = Object.keys(e.params).filter((k) => k === 'temp' || k === 'm' || k === 'area');
    if (ignoredInstance.length > 0) {
      warnings.push(`element ${e.name}: instance parameters ignored by native backend: ${ignoredInstance.join(', ')}`);
    }
    if (e.model !== undefined && !models.has(e.model)) {
      // Legacy/compact decks sometimes put model parameters directly on the
      // device line. Do not silently accept a typo'd model name: warn when
      // instance parameters exist, fail closed otherwise.
      if (Object.keys(e.params).length > 0) {
        warnings.push(`element ${e.name} references undefined model '${e.model}' — using instance parameters only`);
      } else {
        throw new Error(`element ${e.name} references unknown model '${e.model}' — define it or use an external solver`);
      }
    }
  }

  // `.ic` / `.nodeset` 的目标必须在电路里真实存在（fail-closed，不静默忽略）。
  // 注意 `+` 续行已在扫描前拼接，多行 `.ic` 的每个条目都会在这里校验。
  const knownNodes = new Set<string>();
  for (const e of elements) {
    for (const n of e.nodes) if (n !== '') knownNodes.add(n);
    for (const n of e.ctrlNodes ?? []) if (n !== '') knownNodes.add(n);
  }
  const capNodes = new Set<string>();
  for (const e of elements) {
    if (e.kind !== 'C') continue;
    for (const n of e.nodes) if (n !== '') capNodes.add(n);
  }
  const inductors = new Set(elements.filter((e) => e.kind === 'L').map((e) => e.name));
  for (const n of ic.nodeVoltages.keys()) {
    if (!knownNodes.has(n)) throw new Error(`.ic references unknown node '${n}' (not used by any element)`);
    if (!capNodes.has(n)) {
      warnings.push(`.ic v(${n}) has no effect: node '${n}' is not connected to a capacitor (native .ic pins capacitor voltages)`);
    }
  }
  for (const name of ic.inductorCurrents.keys()) {
    if (!inductors.has(name)) {
      throw new Error(`.ic references unknown inductor '${name}' (expected one of: ${[...inductors].join(', ') || '(no inductors in circuit)'})`);
    }
  }
  for (const n of nodeset.keys()) {
    if (!knownNodes.has(n)) throw new Error(`.nodeset references unknown node '${n}' (not used by any element)`);
  }

  if (elements.length === 0) throw new Error('native backend found no supported elements in the netlist');
  if (Math.abs(temperatureC - 27) > 1e-9) {
    throw new Error(
      `native backend does not model temperature dependence yet (.temp ${temperatureC} °C) — use an external solver rather than silently simulating at 27 °C`,
    );
  }
  return { elements, models, warnings, meas, four, temperatureC, ic, nodeset };
}
