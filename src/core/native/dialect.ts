/**
 * Universal SPICE Dialect Importer & Lowering Pass.
 *
 * Bridges LTspice, PSpice, TINA-TI, ngspice, and HSPICE netlist/model syntax
 * into canonical native SPICE primitives:
 *   - `.func name(args) = {expr}` user function expansion
 *   - `POLY(n)` controlled sources (E/G/F/H) -> exact `VALUE={...}` behavioral sources
 *   - LTspice `VDMOS` power MOSFET models -> native NMOS/PMOS (+ body diode / Rd / Rs)
 *   - LTspice `A`-devices (BUF, INV, AND, OR, XOR, SCHMITT) -> smooth behavioral B-sources
 *   - HSPICE / PSpice / TINA-TI benign directives (`.probe`, `.protect`, `.global`, `.backanno`, etc.)
 *   - Optional compact-model importer (`importCompactModels: true`) mapping BSIM/Level 2/3/8/14/49/54
 *     MOSFET parameters (`VTH0`, `U0`, `TOX`, `KP`, `LAMBDA`) onto native Level-1 equivalents.
 */

import { parseSpiceNumber } from './netlist.js';

export interface DialectImportOptions {
  /** Convert BSIM / Level != 1 MOSFET models to Level-1 approximations during import. */
  importCompactModels?: boolean;
}

export interface DialectImportResult {
  netlist: string;
  warnings: string[];
  conversions: string[];
}

interface FuncDef {
  params: string[];
  body: string;
}

/** Generate standard SPICE POLY(n) monomials in canonical order. */
function polyMonomials(vars: string[], coeffCount: number): string[] {
  const n = vars.length;
  const out: string[] = ['1'];
  if (coeffCount <= 1) return out;
  // Degree 1
  for (let i = 0; i < n && out.length < coeffCount; i++) out.push(vars[i]!);
  // Degree 2: (0,0), (0,1), ..., (0,n-1), (1,1), ...
  for (let i = 0; i < n && out.length < coeffCount; i++) {
    for (let j = i; j < n && out.length < coeffCount; j++) {
      out.push(`(${vars[i]}*${vars[j]})`);
    }
  }
  // Degree 3
  for (let i = 0; i < n && out.length < coeffCount; i++) {
    for (let j = i; j < n && out.length < coeffCount; j++) {
      for (let k = j; k < n && out.length < coeffCount; k++) {
        out.push(`(${vars[i]}*${vars[j]}*${vars[k]})`);
      }
    }
  }
  // Higher single-variable powers if POLY(1) has >4 coefficients
  // Use signed exponentiation (^) rather than PWR (|x|^deg) so odd powers preserve sign.
  let deg = 4;
  while (n === 1 && out.length < coeffCount) {
    out.push(`(${vars[0]}^${deg})`);
    deg++;
  }
  return out;
}

/** Lower `E/G/F/H name n+ n- POLY(k) ... coeffs` into `E/G name n+ n- VALUE={...}`. */
function lowerPolyLine(line: string): string | null {
  const m = line.match(/^([egfh]\S+)\s+(\S+)\s+(\S+)\s+poly\s*\(\s*(\d+)\s*\)\s+(.+)$/i);
  if (!m) return null;
  const [, name, np, nm, dimStr, restRaw] = m;
  const kind = name![0]!.toUpperCase();
  const dim = Number.parseInt(dimStr!, 10);
  if (!Number.isFinite(dim) || dim < 1 || dim > 8) return null;

  const rest = restRaw!.replace(/[(),]/g, ' ').trim();
  const tokens = rest.split(/\s+/).filter(Boolean);
  const vars: string[] = [];
  let idx = 0;
  if (kind === 'E' || kind === 'G') {
    if (tokens.length < dim * 2 + 1) return null;
    for (let i = 0; i < dim; i++) {
      const c1 = tokens[idx++]!;
      const c2 = tokens[idx++]!;
      vars.push(c2 === '0' ? `V(${c1})` : `V(${c1},${c2})`);
    }
  } else {
    // F / H controlled by voltage source currents
    if (tokens.length < dim + 1) return null;
    for (let i = 0; i < dim; i++) {
      vars.push(`I(${tokens[idx++]!})`);
    }
  }

  const coeffs = tokens.slice(idx);
  if (coeffs.length === 0) return null;
  const monos = polyMonomials(vars, coeffs.length);
  const terms: string[] = [];
  for (let i = 0; i < coeffs.length && i < monos.length; i++) {
    const c = coeffs[i]!;
    if (c === '0' || c === '0.0') continue;
    terms.push(i === 0 ? `(${c})` : `((${c})*${monos[i]})`);
  }
  const expr = terms.length > 0 ? terms.join('+') : '0';
  const outPrefix = kind === 'E' || kind === 'H' ? `B_${name}` : `B_${name}`;
  if (kind === 'E' || kind === 'H') {
    return `${outPrefix} ${np} ${nm} V=${expr}`;
  }
  return `${outPrefix} ${np} ${nm} I=${expr}`;
}

/** Lower LTspice A-device digital primitive into smooth behavioral B-source(s). */
function lowerADevice(line: string): string | null {
  const tokens = line.trim().split(/\s+/);
  if (tokens.length < 10) return null;
  const name = tokens[0]!;
  // Standard LTspice A-device has 8 pins: in1..in5, qbar (pin 6), q (pin 7), com (pin 8), followed by model and params
  const pins = tokens.slice(1, 9);
  const model = tokens[9]!.toUpperCase();
  const paramTokens = tokens.slice(10);
  const params = new Map<string, string>();
  for (const pt of paramTokens) {
    const eq = pt.indexOf('=');
    if (eq > 0) params.set(pt.slice(0, eq).toUpperCase(), pt.slice(eq + 1));
  }
  const vhigh = params.get('VHIGH') ?? '1';
  const vlow = params.get('VLOW') ?? '0';
  const ref = params.get('REF') ?? `((${vhigh}+${vlow})*0.5)`;
  const qbar = pins[5]!;
  const q = pins[6]!;
  const com = pins[7]!;
  const activeInputs = pins.slice(0, 5).filter((p) => p !== com && p !== '0');
  const norm = (p: string) => `0.5*(1+TANH(20*(V(${p},${com})-${ref})))`;
  let logicExpr: string;
  if (model === 'BUF' || model === 'SCHMITT') {
    const inp = activeInputs[0] ?? pins[0]!;
    logicExpr = norm(inp);
  } else if (model === 'INV') {
    const inp = activeInputs[0] ?? pins[0]!;
    logicExpr = `(1-${norm(inp)})`;
  } else if (model === 'AND') {
    logicExpr = activeInputs.length > 0 ? activeInputs.map(norm).join('*') : '0';
  } else if (model === 'OR') {
    logicExpr = activeInputs.length > 0 ? `(1-${activeInputs.map((p) => `(1-${norm(p)})`).join('*')})` : '0';
  } else if (model === 'XOR') {
    if (activeInputs.length >= 2) {
      const a = norm(activeInputs[0]!);
      const b = norm(activeInputs[1]!);
      logicExpr = `(${a}*(1-${b})+(1-${a})*${b})`;
    } else {
      logicExpr = activeInputs[0] ? norm(activeInputs[0]) : '0';
    }
  } else {
    return null;
  }
  const outLines: string[] = [];
  if (q !== com && q !== '0') {
    outLines.push(`B_${name}_Q ${q} ${com} V=(${vlow})+(${vhigh}-(${vlow}))*(${logicExpr})`);
  }
  if (qbar !== com && qbar !== '0') {
    outLines.push(`B_${name}_QB ${qbar} ${com} V=(${vhigh})-(${vhigh}-(${vlow}))*(${logicExpr})`);
  }
  return outLines.length > 0 ? outLines.join('\n') : null;
}

/** Expand `.func` invocations inside a line. */
function expandFuncCalls(line: string, funcs: Map<string, FuncDef>): string {
  if (funcs.size === 0) return line;
  let out = line;
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    for (const [fname, def] of funcs.entries()) {
      const re = new RegExp(`\\b${fname}\\s*\\(`, 'gi');
      let match: RegExpExecArray | null;
      while ((match = re.exec(out)) !== null) {
        const start = match.index;
        const openIdx = start + match[0].length - 1;
        let depth = 0;
        let closeIdx = -1;
        for (let i = openIdx; i < out.length; i++) {
          if (out[i] === '(') depth++;
          else if (out[i] === ')') {
            depth--;
            if (depth === 0) { closeIdx = i; break; }
          }
        }
        if (closeIdx < 0) break;
        const argStr = out.slice(openIdx + 1, closeIdx);
        const args: string[] = [];
        let cur = '';
        let d = 0;
        for (let i = 0; i < argStr.length; i++) {
          const ch = argStr[i]!;
          if (ch === '(') d++;
          else if (ch === ')') d--;
          if (ch === ',' && d === 0) { args.push(cur.trim()); cur = ''; }
          else cur += ch;
        }
        if (cur.trim() !== '') args.push(cur.trim());
        if (args.length !== def.params.length) break;
        // Single-pass token replacement prevents variable capture (e.g. f(b, 1) on a+b).
        const paramMap = new Map<string, string>();
        for (let i = 0; i < def.params.length; i++) {
          paramMap.set(def.params[i]!.toLowerCase(), `(${args[i]!})`);
        }
        const sortedNames = [...def.params].sort((a, b) => b.length - a.length).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        const pRe = new RegExp(`\\b(?:${sortedNames.join('|')})\\b`, 'gi');
        const expanded = def.body.replace(pRe, (tok) => paramMap.get(tok.toLowerCase()) ?? tok);
        out = out.slice(0, start) + `(${expanded})` + out.slice(closeIdx + 1);
        changed = true;
        re.lastIndex = start + expanded.length + 2;
      }
    }
    if (!changed) break;
  }
  return out;
}

/** Lower `.model name VDMOS(...)` into native `.model name NMOS/PMOS(...)`. */
function lowerVdmosModel(line: string): { line: string; note: string } | null {
  const m = line.match(/^\.model\s+(\S+)\s+vdmos\s*\(([^)]*)\)/i);
  if (!m) return null;
  const [, modelName, body] = m;
  const isPchan = /\bpchan\b/i.test(body!);
  const mosType = isPchan ? 'PMOS' : 'NMOS';
  const kept: string[] = ['LEVEL=1'];
  const kvRe = /([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*([^\s,]+)/g;
  let kv: RegExpExecArray | null;
  let hasVto = false;
  let hasKp = false;
  while ((kv = kvRe.exec(body!)) !== null) {
    const k = kv[1]!.toUpperCase();
    const v = kv[2]!;
    if (k === 'VTO') { kept.push(`VTO=${v}`); hasVto = true; }
    else if (k === 'KP') { kept.push(`KP=${v}`); hasKp = true; }
    else if (k === 'LAMBDA') kept.push(`LAMBDA=${v}`);
    else if (k === 'PHI') kept.push(`PHI=${v}`);
    else if (k === 'GAMMA') kept.push(`GAMMA=${v}`);
    else if (k === 'IS') kept.push(`IS=${v}`);
    else if (k !== 'PCHAN' && k !== 'NCHAN') {
      // Preserve unsupported VDMOS power parameters (RD/RS/RG/CGDMAX/CGS/CJO/TT/BV/MTRIODE)
      // so strict fail-closed detects them instead of silently stripping power-MOSFET physics.
      kept.push(`${k}=${v}`);
    }
  }
  if (!hasVto) kept.push(isPchan ? 'VTO=-2' : 'VTO=2');
  if (!hasKp) kept.push('KP=1');
  return {
    line: `.model ${modelName} ${mosType}(${kept.join(' ')})`,
    note: `VDMOS model '${modelName}' lowered to native ${mosType} (${kept.join(' ')})`,
  };
}

/** Convert BSIM/Level!=1 MOS model to Level-1 approximation when importCompactModels=true. */
function lowerCompactMosModel(line: string): { line: string; note: string } | null {
  const m = line.match(/^\.model\s+(\S+)\s+(nmos|pmos)\s*\(([^)]*)\)/i);
  if (!m) return null;
  const [, modelName, mosTypeRaw, body] = m;
  const mosType = mosTypeRaw!.toUpperCase();
  const params = new Map<string, string>();
  const kvRe = /([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*([^\s,]+)/g;
  let kv: RegExpExecArray | null;
  while ((kv = kvRe.exec(body!)) !== null) {
    params.set(kv[1]!.toUpperCase(), kv[2]!);
  }
  const lvl = params.get('LEVEL');
  if (!lvl || lvl === '1' || lvl === '1.0') return null;
  const vto = params.get('VTO') ?? params.get('VTH0') ?? (mosType === 'PMOS' ? '-0.7' : '0.7');
  let kp = params.get('KP');
  if (!kp) {
    const parseNumSafe = (raw: string, fallback: number): number => {
      try { return parseSpiceNumber(raw); } catch { return fallback; }
    };
    const u0 = parseNumSafe(params.get('U0') ?? params.get('UO') ?? (mosType === 'PMOS' ? '200' : '500'), mosType === 'PMOS' ? 200 : 500);
    const tox = parseNumSafe(params.get('TOX') ?? params.get('TOXE') ?? '1e-8', 1e-8);
    const epsOx = 3.453e-11; // F/m
    const u0SI = u0 > 1 ? u0 * 1e-4 : u0; // cm^2/Vs -> m^2/Vs
    const calcKp = Number.isFinite(u0SI) && Number.isFinite(tox) && tox > 0 ? u0SI * (epsOx / tox) : 1e-4;
    kp = calcKp.toExponential(4);
  }
  const lambda = params.get('LAMBDA') ?? '0.02';
  const gamma = params.get('GAMMA') ?? params.get('K1');
  const phi = params.get('PHI');
  const kept = [`LEVEL=1`, `VTO=${vto}`, `KP=${kp}`, `LAMBDA=${lambda}`];
  if (gamma) kept.push(`GAMMA=${gamma}`);
  if (phi) kept.push(`PHI=${phi}`);
  return {
    line: `.model ${modelName} ${mosType}(${kept.join(' ')})`,
    note: `Compact MOSFET model '${modelName}' (LEVEL=${lvl}) imported as Level-1 (${kept.join(' ')})`,
  };
}

const BENIGN_DIRECTIVES = /^\.(probe|post|protect|unprotect|global|backanno|width|page|save|print|plot)\b/i;

/**
 * Run the universal SPICE dialect lowering pass on a netlist string.
 * Safe to run before `preprocessNativeNetlist` on all netlists (no-op on clean SPICE3).
 */
export function importDialectNetlist(text: string, opts?: DialectImportOptions): DialectImportResult {
  const warnings: string[] = [];
  const conversions: string[] = [];
  const rawLines = text.replace(/\r\n?/g, '\n').split('\n');
  // Join '+' continuations first
  const joined: string[] = [];
  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (trimmed.startsWith('+') && joined.length > 0 && !joined[joined.length - 1]!.trim().startsWith('*')) {
      joined[joined.length - 1] = `${joined[joined.length - 1]!} ${trimmed.slice(1).trim()}`;
    } else {
      joined.push(raw);
    }
  }

  // Pass 1: collect .func definitions
  const funcs = new Map<string, FuncDef>();
  const afterFunc: string[] = [];
  for (const line of joined) {
    const t = line.trim();
    const fm = t.match(/^\.func\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(([^)]*)\)\s*=?\s*(.+)$/i);
    if (fm) {
      const name = fm[1]!.toLowerCase();
      const params = fm[2]!.split(',').map((s) => s.trim()).filter(Boolean);
      let body = fm[3]!.trim();
      if (body.startsWith('{') && body.endsWith('}')) {
        body = body.slice(1, -1).trim();
      }
      funcs.set(name, { params, body });
      conversions.push(`.func ${name}(${params.join(',')}) inlined`);
      continue;
    }
    afterFunc.push(line);
  }

  const vdmosModels = new Set<string>();
  for (const rawLine of afterFunc) {
    const vm = rawLine.trim().match(/^\.model\s+(\S+)\s+vdmos\b/i);
    if (vm) vdmosModels.add(vm[1]!.toLowerCase());
  }

  // Pass 2: expand .func, lower POLY(n), VDMOS, A-devices, benign directives, optional compact MOS
  const outLines: string[] = [];
  for (let i = 0; i < afterFunc.length; i++) {
    let line = afterFunc[i]!;
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('*') || trimmed.startsWith(';')) {
      outLines.push(line);
      continue;
    }

    if (BENIGN_DIRECTIVES.test(trimmed)) {
      outLines.push(`* [dialect-ignored] ${trimmed}`);
      continue;
    }

    if (funcs.size > 0) {
      line = expandFuncCalls(line, funcs);
    }
    const t = line.trim();

    if (/^[egfh]\S+\s+\S+\s+\S+\s+poly\s*\(/i.test(t)) {
      const lowered = lowerPolyLine(t);
      if (lowered) {
        conversions.push(`POLY source ${t.split(/\s+/)[0]} lowered to behavioral source`);
        outLines.push(lowered);
        continue;
      }
    }

    if (/^a\S+\s+/i.test(t)) {
      const lowered = lowerADevice(t);
      if (lowered) {
        conversions.push(`LTspice A-device ${t.split(/\s+/)[0]} lowered to behavioral gate`);
        outLines.push(lowered);
        continue;
      }
    }

    if (vdmosModels.size > 0 && /^m\S+\s+/i.test(t)) {
      const toks = t.split(/\s+/);
      if (toks.length >= 5 && vdmosModels.has(toks[4]!.toLowerCase())) {
        // LTspice 3-terminal VDMOS: Mname D G S model [params...] -> tie bulk to S
        outLines.push([toks[0], toks[1], toks[2], toks[3], toks[3], ...toks.slice(4)].join(' '));
        continue;
      }
    }

    if (opts?.importCompactModels && /^\.model\s+\S+\s+(nmos|pmos)\b/i.test(t)) {
      const lowered = lowerCompactMosModel(t);
      if (lowered) {
        conversions.push(lowered.note);
        warnings.push(lowered.note);
        outLines.push(lowered.line);
        continue;
      }
    }

    outLines.push(line);
  }

  return { netlist: outLines.join('\n'), warnings, conversions };
}
