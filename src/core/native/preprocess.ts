/**
 * Netlist preprocessor for the native SPICE engine:
 *  - Continuation line (`+`) joining and comment stripping (`*`, `;`, `$`)
 *  - `.param` definition and safe recursive-descent `{expr}` evaluation
 *  - Recursive `.subckt ... .ends` & `X` subcircuit flattening (with scoped
 *    nodes, element names, `F`/`H` controlling-source rewriting, local `.model`
 *    scoping, and `PARAMS:` overrides)
 *  - Exact affine `E ... VALUE={a*V(n1,n2) + b}` lowering into `E` + `V`
 *
 * Fast-path: netlists with no `.subckt`, `.param`, `X`, `{`, or `VALUE=` bypass
 * flattening with near-zero overhead.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { importDialectNetlist } from './dialect.js';
import { parseSpiceNumber } from './netlist.js';

const GROUND_NODES = new Set(['0', 'gnd', 'ground']);

function isGround(n: string): boolean {
  return GROUND_NODES.has(n.toLowerCase());
}

function createMulberry32(seed: number): () => number {
  let a = (seed >>> 0) || 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Safe recursive-descent arithmetic evaluator for SPICE `{expr}` & `.param`. */
export function evaluateSpiceExpr(
  expr: string,
  params: ReadonlyMap<string, number>,
  rng: () => number = createMulberry32(1),
): number {
  const s = expr.trim();
  let pos = 0;

  const skipWs = (): void => {
    while (pos < s.length && /\s/.test(s[pos]!)) pos++;
  };

  const peek = (): string => {
    skipWs();
    return s[pos] ?? '';
  };

  const parseExpr = (): number => parseTernary();

  const parseTernary = (): number => {
    let val = parseCmp();
    if (peek() === '?') {
      pos++;
      const tVal = parseExpr();
      skipWs();
      if (s[pos] !== ':') throw new Error(`expected ':' in ternary expression '${expr}'`);
      pos++;
      const fVal = parseExpr();
      return val !== 0 ? tVal : fVal;
    }
    return val;
  };

  const parseCmp = (): number => {
    let left = parseAdd();
    while (true) {
      skipWs();
      if (s.startsWith('>=', pos)) { pos += 2; left = left >= parseAdd() ? 1 : 0; }
      else if (s.startsWith('<=', pos)) { pos += 2; left = left <= parseAdd() ? 1 : 0; }
      else if (s.startsWith('==', pos)) { pos += 2; left = left === parseAdd() ? 1 : 0; }
      else if (s.startsWith('!=', pos)) { pos += 2; left = left !== parseAdd() ? 1 : 0; }
      else if (s[pos] === '>' && s[pos + 1] !== '=') { pos++; left = left > parseAdd() ? 1 : 0; }
      else if (s[pos] === '<' && s[pos + 1] !== '=') { pos++; left = left < parseAdd() ? 1 : 0; }
      else break;
    }
    return left;
  };

  const parseAdd = (): number => {
    let left = parseMul();
    while (true) {
      const ch = peek();
      if (ch === '+') { pos++; left += parseMul(); }
      else if (ch === '-') { pos++; left -= parseMul(); }
      else break;
    }
    return left;
  };

  const parseMul = (): number => {
    let left = parseUnary();
    while (true) {
      const ch = peek();
      if (ch === '*' && s[pos + 1] !== '*') { pos++; left *= parseUnary(); }
      else if (ch === '/') { pos++; left /= parseUnary(); }
      else break;
    }
    return left;
  };

  const parseUnary = (): number => {
    const ch = peek();
    if (ch === '+') { pos++; return parseUnary(); }
    if (ch === '-') { pos++; return -parseUnary(); }
    return parsePow();
  };

  const parsePow = (): number => {
    const base = parsePrimary();
    skipWs();
    if (s.startsWith('**', pos)) {
      pos += 2;
      return Math.pow(base, parseUnary());
    }
    if (s[pos] === '^') {
      pos++;
      return Math.pow(base, parseUnary());
    }
    return base;
  };

  const parsePrimary = (): number => {
    skipWs();
    if (s[pos] === '(') {
      pos++;
      const val = parseExpr();
      skipWs();
      if (s[pos] !== ')') throw new Error(`missing ')' in expression '${expr}'`);
      pos++;
      return val;
    }
    // Number with optional SPICE scale suffix
    const numMatch = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[a-zA-Z]*/.exec(s.slice(pos));
    if (numMatch && numMatch[0].length > 0) {
      pos += numMatch[0].length;
      return parseSpiceNumber(numMatch[0]);
    }
    // Identifier or function call
    const idMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(pos));
    if (idMatch) {
      const name = idMatch[0].toLowerCase();
      pos += idMatch[0].length;
      skipWs();
      if (s[pos] === '(') {
        pos++;
        const args: number[] = [];
        if (peek() !== ')') {
          args.push(parseExpr());
          while (peek() === ',') {
            pos++;
            args.push(parseExpr());
          }
        }
        skipWs();
        if (s[pos] !== ')') throw new Error(`missing ')' after function '${name}' in '${expr}'`);
        pos++;
        return evalBuiltin(name, args, expr, rng);
      }
      if (name === 'pi') return Math.PI;
      if (name === 'temp') return params.get('temp') ?? 27;
      const pv = params.get(name);
      if (pv !== undefined) return pv;
      throw new Error(`unknown parameter '${idMatch[0]}' in expression '${expr}'`);
    }
    throw new Error(`unexpected token at '${s.slice(pos)}' in expression '${expr}'`);
  };

  const result = parseExpr();
  skipWs();
  if (pos < s.length) {
    throw new Error(`unexpected trailing text '${s.slice(pos)}' in expression '${expr}'`);
  }
  if (!Number.isFinite(result)) {
    throw new Error(`expression '${expr}' evaluated to non-finite value`);
  }
  return result;
}

function evalBuiltin(name: string, args: number[], expr: string, rng: () => number): number {
  switch (name) {
    case 'abs': return Math.abs(args[0]!);
    case 'sqrt': return Math.sqrt(args[0]!);
    case 'exp': return Math.exp(args[0]!);
    case 'ln':
    case 'log': return Math.log(args[0]!);
    case 'log10': return Math.log10(args[0]!);
    case 'sin': return Math.sin(args[0]!);
    case 'cos': return Math.cos(args[0]!);
    case 'tan': return Math.tan(args[0]!);
    case 'atan': return Math.atan(args[0]!);
    case 'min': return Math.min(...args);
    case 'max': return Math.max(...args);
    case 'pwr': return Math.pow(Math.abs(args[0]!), args[1]!);
    case 'pow': return Math.pow(args[0]!, args[1]!);
    case 'limit': return Math.min(Math.max(args[0]!, Math.min(args[1]!, args[2]!)), Math.max(args[1]!, args[2]!));
    case 'if': return args[0]! > 0.5 ? args[1]! : args[2]!;
    case 'mc': return args[0]! * (1 + args[1]! * (2 * rng() - 1));
    case 'flat': return args[0]! * (2 * rng() - 1);
    case 'gauss': {
      const u1 = Math.max(1e-15, rng());
      const u2 = rng();
      return args[0]! * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    }
    default:
      throw new Error(`unsupported function '${name}' in expression '${expr}'`);
  }
}

function formatNum(v: number): string {
  if (v === 0) return '0';
  return Number(v.toPrecision(12)).toString();
}

function substituteBraceExprs(
  line: string,
  params: ReadonlyMap<string, number>,
  rng: () => number,
): string {
  if (!line.includes('{')) return line;
  // Do not evaluate runtime V(...)/I(...) expressions on E/G/B VALUE={...} lines here.
  if (/\b(?:value|table)\s*=/i.test(line) || /^\s*b\S+\s+/i.test(line)) {
    return line;
  }
  return line.replace(/\{([^{}]+)\}/g, (_m, inner: string) => formatNum(evaluateSpiceExpr(inner, params, rng)));
}

function extractParamEntries(body: string): Array<[string, string]> {
  const trimmed = body.trim();
  if (!trimmed) return [];
  if (!trimmed.includes('=')) {
    // LTspice space-separated `.param name expr`
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s+(?:\{([^}]+)\}|(.+))$/.exec(trimmed);
    if (m) {
      const raw = (m[2] ?? m[3] ?? '').trim();
      if (raw) return [[m[1]!.toLowerCase(), raw]];
    }
    return [];
  }
  const entries: Array<[string, string]> = [];
  const re = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:\{([^}]+)\}|([^\s,]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(trimmed)) !== null) {
    const k = m[1]!.toLowerCase();
    const raw = (m[2] ?? m[3] ?? '').trim();
    if (!raw) continue;
    entries.push([k, raw]);
  }
  return entries;
}

function parseParamAssignments(
  body: string,
  params: Map<string, number>,
  rng: () => number = createMulberry32(1),
): void {
  for (const [k, raw] of extractParamEntries(body)) {
    params.set(k, evaluateSpiceExpr(raw, params, rng));
  }
}

interface SubcktDef {
  name: string;
  ports: string[];
  defaultParams: Map<string, number>;
  lines: string[];
  localSubckts?: Map<string, SubcktDef>;
  /** Lexical enclosing subcircuit scopes (live Map refs from outermost to innermost). */
  enclosingScope?: Map<string, SubcktDef>[];
}

function joinLines(text: string): string[] {
  const joined: string[] = [];
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (trimmed.startsWith('*')) continue;
    if (/^\s*\+/.test(raw) && joined.length > 0) {
      joined[joined.length - 1] += ` ${raw.replace(/^\s*\+/, '').trim()}`;
    } else {
      joined.push(raw);
    }
  }
  return joined;
}

/**
 * Rewrite an affine `E<name> <n+> <n-> VALUE={a*V(x) + b}` line into exact
 * linear MNA primitives (`E` + optional offset `V`), preserving node names.
 * Returns null if not an affine E VALUE line.
 */
function tryLowerAffineEValue(line: string, params: ReadonlyMap<string, number>): string[] | null {
  const m = /^\s*(E\S+)\s+(\S+)\s+(\S+)\s+value\s*=\s*\{([^}]+)\}\s*$/i.exec(line);
  if (!m) return null;
  const [, name, nPos, nNeg, rawExpr] = m as unknown as [string, string, string, string, string];
  const expr = rawExpr.replace(/\s+/g, '');

  // Pattern A: [coeff*]V(n1[,n2])[+/-offset]
  // Pattern B: offset[+/-][coeff*]V(n1[,n2])
  // Coeff tokens may only contain +/- inside scientific exponents ([eE][+-]),
  // never unparenthesized additive operators (so `1+2*V(in)` hits Pattern B, not A).
  const vReA = /^([+-]?(?:(?:[A-Za-z0-9_.]|[eE][+-])+\*)?)V\(([^,)]+)(?:,([^)]+))?\)([+-].+)?$/i;
  const vReB = /^([+-]?(?:[A-Za-z0-9_.]|[eE][+-])+)([+-])((?:(?:[A-Za-z0-9_.]|[eE][+-])+\*)?)V\(([^,)]+)(?:,([^)]+))?\)$/i;
  let gain = 1;
  let ctrlP: string;
  let ctrlM: string;
  let offset = 0;

  const vmA = vReA.exec(expr);
  if (vmA) {
    if (vmA[1]) {
      const cRaw = vmA[1].replace(/\*$/, '');
      if (cRaw === '+') gain = 1;
      else if (cRaw === '-') gain = -1;
      else gain = evaluateSpiceExpr(cRaw, params);
    }
    ctrlP = vmA[2]!;
    ctrlM = vmA[3] ?? '0';
    offset = vmA[4] ? evaluateSpiceExpr(vmA[4], params) : 0;
  } else {
    const vmB = vReB.exec(expr);
    if (!vmB) return null;
    offset = evaluateSpiceExpr(vmB[1]!, params);
    const sign = vmB[2] === '-' ? -1 : 1;
    const cRaw = (vmB[3] ?? '').replace(/\*$/, '');
    gain = sign * (cRaw ? evaluateSpiceExpr(cRaw, params) : 1);
    ctrlP = vmB[4]!;
    ctrlM = vmB[5] ?? '0';
  }

  if (Math.abs(offset) <= 1e-18) {
    return [`${name} ${nPos} ${nNeg} ${ctrlP} ${ctrlM} ${formatNum(gain)}`];
  }
  const midNode = `__aff_${name.toLowerCase().replace(/[^a-z0-9_]/g, '_')}`;
  return [
    `${name} ${midNode} ${nNeg} ${ctrlP} ${ctrlM} ${formatNum(gain)}`,
    `V_${name.slice(1)}_off ${nPos} ${midNode} ${formatNum(offset)}`,
  ];
}

function prefixElementName(rawName: string, prefix: string): string {
  const kind = rawName[0]!.toUpperCase();
  const rest = rawName.slice(1);
  return `${kind}_${prefix}__${rest}`;
}

function mapNode(
  rawNode: string,
  portMap: ReadonlyMap<string, string>,
  prefix: string,
): string {
  if (isGround(rawNode)) return '0';
  const mapped = portMap.get(rawNode.toLowerCase());
  if (mapped !== undefined) return mapped;
  return `${prefix}__${rawNode.toLowerCase()}`;
}

function rewriteModelRef(tok: string, localModels: ReadonlySet<string>, prefix: string): string {
  return localModels.has(tok.toLowerCase()) ? `${prefix}__${tok.toLowerCase()}` : tok;
}

function flattenBlock(
  lines: readonly string[],
  subckts: ReadonlyMap<string, SubcktDef>,
  params: Map<string, number>,
  portMap: ReadonlyMap<string, string> | null,
  prefix: string,
  localModels: ReadonlySet<string>,
  depth: number,
  out: string[],
  rng: () => number,
): void {
  if (depth > 32) throw new Error('subcircuit recursion depth exceeded (>32)');

  const mapN = (n: string): string => (portMap ? mapNode(n, portMap, prefix) : n);
  const mapE = (n: string): string => (prefix ? prefixElementName(n, prefix) : n);

  for (const rawLine of lines) {
    const stripped = rawLine.replace(/(?:;|\s\$).*$/, '').trim();
    if (!stripped || stripped.startsWith('*')) continue;
    if (/^\.end\b/i.test(stripped)) {
      if (!prefix) out.push(stripped);
      break;
    }
    if (/^\.param\b/i.test(stripped)) {
      parseParamAssignments(stripped.replace(/^\.param\b/i, ''), params, rng);
      continue;
    }
    if (/^\.model\b/i.test(stripped)) {
      const subbed = substituteBraceExprs(stripped, params, rng);
      if (prefix) {
        const mm = /^\.model\s+(\S+)\s+(.*)$/i.exec(subbed);
        if (mm) {
          out.push(`.model ${prefix}__${mm[1]!.toLowerCase()} ${mm[2]!}`);
          continue;
        }
      }
      out.push(subbed);
      continue;
    }
    if (stripped.startsWith('.')) {
      let subbed = substituteBraceExprs(stripped, params, rng);
      if (/^\.temp\b/i.test(subbed)) {
        const rest = subbed.replace(/^\.temp\b/i, '').trim();
        if (rest && !/\s/.test(rest) && Number.isNaN(Number(rest))) {
          try {
            const v = evaluateSpiceExpr(rest, params, rng);
            if (Number.isFinite(v)) subbed = `.temp ${formatNum(v)}`;
          } catch {
            // Defer invalid symbol reporting to parseNativeNetlist
          }
        }
      } else if (/^\.options?\b/i.test(subbed)) {
        subbed = subbed.replace(/\b(temp\s*=\s*)([^\s,{}]+)/gi, (full, prefix: string, rhs: string) => {
          if (!Number.isNaN(Number(rhs))) return full;
          try {
            const v = evaluateSpiceExpr(rhs, params, rng);
            if (Number.isFinite(v)) return `${prefix}${formatNum(v)}`;
          } catch {
            // Defer invalid symbol reporting to parseNativeNetlist
          }
          return full;
        });
      }
      out.push(subbed);
      continue;
    }

    // Subcircuit instantiation: X<name> n1 n2 ... <subcktName> [PARAMS: k=v ...]
    if (/^x/i.test(stripped)) {
      const subbed = substituteBraceExprs(stripped, params, rng);
      const paramSplit = /\bparams:\s*(.*)$/i.exec(subbed);
      const head = (paramSplit ? subbed.slice(0, paramSplit.index) : subbed).trim();
      const headToks = head.replace(/,/g, ' ').split(/\s+/).filter(Boolean);
      const instName = headToks[0]!;
      // Separate trailing key=val tokens if PARAMS: keyword was omitted
      const nonAssign: string[] = [];
      const inlineAssign: string[] = [];
      for (let i = 1; i < headToks.length; i++) {
        if (headToks[i]!.includes('=')) inlineAssign.push(headToks[i]!);
        else nonAssign.push(headToks[i]!);
      }
      const subName = nonAssign.pop()?.toLowerCase();
      if (!subName) throw new Error(`malformed subcircuit instance: ${stripped}`);
      const def = subckts.get(subName);
      if (!def) {
        throw new Error(`native backend cannot expand unknown subcircuit '${subName}' (instance ${instName})`);
      }
      if (nonAssign.length !== def.ports.length) {
        throw new Error(
          `subcircuit '${def.name}' expects ${def.ports.length} port(s), got ${nonAssign.length} in ${instName}`,
        );
      }
      const childPortMap = new Map<string, string>();
      for (let i = 0; i < def.ports.length; i++) {
        childPortMap.set(def.ports[i]!.toLowerCase(), mapN(nonAssign[i]!));
      }
      const childParams = new Map<string, number>(params);
      for (const [k, v] of def.defaultParams) childParams.set(k, v);
      if (paramSplit?.[1]) parseParamAssignments(paramSplit[1], childParams, rng);
      if (inlineAssign.length > 0) parseParamAssignments(inlineAssign.join(' '), childParams, rng);

      const childPrefix = prefix ? `${prefix}_${instName.toLowerCase()}` : instName.toLowerCase();
      const childLocalModels = new Set<string>();
      for (const l of def.lines) {
        const mm = /^\s*\.model\s+(\S+)/i.exec(l);
        if (mm) childLocalModels.add(mm[1]!.toLowerCase());
      }
      const childSubckts = (() => {
        if (!def.enclosingScope && !(def.localSubckts && def.localSubckts.size > 0)) return subckts;
        const merged = new Map<string, SubcktDef>();
        if (def.enclosingScope) {
          for (const scope of def.enclosingScope) {
            for (const [k, v] of scope) merged.set(k, v);
          }
        } else {
          for (const [k, v] of subckts) merged.set(k, v);
        }
        if (def.localSubckts) {
          for (const [k, v] of def.localSubckts) merged.set(k, v);
        }
        return merged;
      })();
      flattenBlock(def.lines, childSubckts, childParams, childPortMap, childPrefix, childLocalModels, depth + 1, out, rng);
      continue;
    }

    // Behavioral E/G/B lines (VALUE / TABLE): keep {...} intact, rewrite V()/I() and params inside {...}
    const isBehLine = /^[egb]/i.test(stripped) && (/\bvalue\s*=?\s*\{/i.test(stripped) || /\btable\s*\{/i.test(stripped) || (/^b/i.test(stripped) && /\b[vi]\s*=/i.test(stripped)));
    if (isBehLine) {
      let behLine = rewriteBehavioralScope(stripped, params, mapN, mapE, portMap !== null);
      // Try exact affine lowering for simple `E n+ n- VALUE={a*V(x)+b}`
      if (/^e/i.test(behLine) && /\bvalue\s*=?\s*\{/i.test(behLine)) {
        const normalizedEq = behLine.replace(/\bvalue\s+\{/i, 'VALUE={');
        let lowered: string[] | null = null;
        try {
          lowered = tryLowerAffineEValue(normalizedEq, params);
        } catch {
          lowered = null;
        }
        if (lowered) {
          for (const ll of lowered) {
            const toks = ll.split(/\s+/);
            const kind = toks[0]![0]!.toUpperCase();
            if (kind === 'E') {
              out.push(`${mapE(toks[0]!)} ${mapN(toks[1]!)} ${mapN(toks[2]!)} ${toks[3]!} ${toks[4]!} ${toks[5]!}`);
            } else {
              const vName = prefix ? `V_${prefix}__${toks[0]!.slice(2)}` : toks[0]!;
              out.push(`${vName} ${mapN(toks[1]!)} ${mapN(toks[2]!)} ${toks[3]!}`);
            }
          }
          continue;
        }
      }
      if (prefix) {
        const mHead = /^(\S+)\s+(\S+)\s+(\S+)\s+([\s\S]+)$/.exec(behLine);
        if (mHead) {
          out.push(`${mapE(mHead[1]!)} ${mapN(mHead[2]!)} ${mapN(mHead[3]!)} ${mHead[4]!}`);
          continue;
        }
      }
      out.push(behLine);
      continue;
    }

    // Regular device line
    let workLine = substituteBraceExprs(stripped, params, rng);

    if (!prefix) {
      out.push(workLine);
      continue;
    }

    // Rewrite device line for subcircuit scope
    const toks = workLine.replace(/,/g, ' ').split(/\s+/).filter(Boolean);
    const devName = toks[0]!;
    const kind = devName[0]!.toUpperCase();
    const newName = mapE(devName);

    if (kind === 'R' || kind === 'C' || kind === 'L' || kind === 'V' || kind === 'I') {
      toks[0] = newName;
      toks[1] = mapN(toks[1]!);
      toks[2] = mapN(toks[2]!);
      if (kind === 'R' && toks[3]) {
        toks[3] = rewriteModelRef(toks[3]!, localModels, prefix);
      }
      out.push(toks.join(' '));
    } else if (kind === 'E' || kind === 'G') {
      toks[0] = newName;
      toks[1] = mapN(toks[1]!);
      toks[2] = mapN(toks[2]!);
      toks[3] = mapN(toks[3]!);
      toks[4] = mapN(toks[4]!);
      out.push(toks.join(' '));
    } else if (kind === 'F' || kind === 'H') {
      toks[0] = newName;
      toks[1] = mapN(toks[1]!);
      toks[2] = mapN(toks[2]!);
      toks[3] = mapE(toks[3]!); // Rewrite controlling voltage source name!
      out.push(toks.join(' '));
    } else if (kind === 'D') {
      toks[0] = newName;
      toks[1] = mapN(toks[1]!);
      toks[2] = mapN(toks[2]!);
      for (let i = 3; i < toks.length; i++) {
        if (!toks[i]!.includes('=')) {
          toks[i] = rewriteModelRef(toks[i]!, localModels, prefix);
          break;
        }
      }
      out.push(toks.join(' '));
    } else if (kind === 'Q') {
      toks[0] = newName;
      const nonParams = toks.slice(1).filter((t) => !t.includes('='));
      const nNodes = nonParams.length >= 5 ? 4 : 3;
      for (let i = 1; i <= nNodes; i++) toks[i] = mapN(toks[i]!);
      for (let i = 1 + nNodes; i < toks.length; i++) {
        if (!toks[i]!.includes('=')) {
          toks[i] = rewriteModelRef(toks[i]!, localModels, prefix);
          break;
        }
      }
      out.push(toks.join(' '));
    } else if (kind === 'M') {
      toks[0] = newName;
      for (let i = 1; i <= 4; i++) toks[i] = mapN(toks[i]!);
      for (let i = 5; i < toks.length; i++) {
        if (!toks[i]!.includes('=')) {
          toks[i] = rewriteModelRef(toks[i]!, localModels, prefix);
          break;
        }
      }
      out.push(toks.join(' '));
    } else if (kind === 'S') {
      toks[0] = newName;
      for (let i = 1; i <= 4 && i < toks.length; i++) toks[i] = mapN(toks[i]!);
      if (toks[5]) toks[5] = rewriteModelRef(toks[5]!, localModels, prefix);
      out.push(toks.join(' '));
    } else if (kind === 'W') {
      toks[0] = newName;
      toks[1] = mapN(toks[1]!);
      toks[2] = mapN(toks[2]!);
      if (toks[3]) toks[3] = mapE(toks[3]!);
      if (toks[4]) toks[4] = rewriteModelRef(toks[4]!, localModels, prefix);
      out.push(toks.join(' '));
    } else if (kind === 'J' || kind === 'Z') {
      toks[0] = newName;
      for (let i = 1; i <= 3 && i < toks.length; i++) toks[i] = mapN(toks[i]!);
      if (toks[4]) toks[4] = rewriteModelRef(toks[4]!, localModels, prefix);
      out.push(toks.join(' '));
    } else if (kind === 'T') {
      toks[0] = newName;
      for (let i = 1; i <= 4 && i < toks.length; i++) toks[i] = mapN(toks[i]!);
      out.push(toks.join(' '));
    } else if (kind === 'K') {
      toks[0] = newName;
      for (let i = 1; i < toks.length - 1; i++) toks[i] = mapE(toks[i]!);
      out.push(toks.join(' '));
    } else if (kind === 'B') {
      toks[0] = newName;
      toks[1] = mapN(toks[1]!);
      toks[2] = mapN(toks[2]!);
      const rest = rewriteBehavioralScope(toks.slice(3).join(' '), params, mapN, mapE, true);
      out.push(`${toks[0]} ${toks[1]} ${toks[2]} ${rest}`);
    } else if (kind === '@') {
      // Preserve `@` prefix and remap the 2 analyzer port nodes (+ optional intnode=...).
      // Keep original commas in flist=... by splitting on whitespace only.
      const fraToks = workLine.split(/\s+/).filter(Boolean);
      fraToks[0] = newName;
      if (fraToks[1]) fraToks[1] = mapN(fraToks[1]!);
      if (fraToks[2]) fraToks[2] = mapN(fraToks[2]!);
      for (let i = 3; i < fraToks.length; i++) {
        const mInt = /^intnode\s*=\s*"?([^"\s]+)"?$/i.exec(fraToks[i]!);
        if (mInt) fraToks[i] = `intnode=${mapN(mInt[1]!)}`;
      }
      out.push(fraToks.join(' '));
    } else if (kind === '&') {
      // Preserve `&` prefix and remap all 4 differential probe nodes.
      const prbToks = workLine.split(/\s+/).filter(Boolean);
      prbToks[0] = newName;
      for (let i = 1; i <= 4 && i < prbToks.length; i++) prbToks[i] = mapN(prbToks[i]!);
      out.push(prbToks.join(' '));
    } else {
      toks[0] = newName;
      out.push(toks.join(' '));
    }
  }
}

/**
 * Preprocess a SPICE netlist for the native engine:
 *  - Evaluates `.param` and `{expr}`
 *  - Flattens `.subckt ... .ends` & `X` instances recursively
 *  - Lowers affine `E ... VALUE={...}` cards into exact linear `E` + `V`
 */
function readTextFileAutoEncoding(filePath: string): string {
  const buf = readFileSync(filePath);
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le');
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.allocUnsafe(buf.length - 2);
    for (let i = 2; i + 1 < buf.length; i += 2) {
      swapped[i - 2] = buf[i + 1]!;
      swapped[i - 1] = buf[i]!;
    }
    return swapped.toString('utf16le');
  }
  // Detect BOM-less UTF-16LE (used by LTspice standard.bjt / standard.dio / standard.mos)
  if (buf.length >= 4 && buf.length % 2 === 0) {
    const sample = Math.min(buf.length, 64);
    let oddZeros = 0;
    let evenZeros = 0;
    for (let i = 0; i < sample; i += 2) {
      if (buf[i] === 0) evenZeros++;
      if (buf[i + 1] === 0) oddZeros++;
    }
    if (oddZeros >= sample / 4 && evenZeros === 0) {
      return buf.toString('utf16le');
    }
  }
  return buf.toString('utf8').replace(/^\uFEFF/, '');
}

function collectReferencedTokens(text: string): Set<string> {
  const refs = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(?:;|\s\$).*$/, '').trim();
    if (!line || line.startsWith('*') || line.startsWith('.')) continue;
    for (const tok of line.replace(/[,()]/g, ' ').split(/\s+/)) {
      if (tok && !tok.includes('=')) refs.add(tok.toLowerCase());
    }
  }
  return refs;
}

function filterLibModels(
  content: string,
  referenced: ReadonlySet<string>,
  modelsOnly = false,
): { content: string; wholeFile: boolean } {
  // Only filter standalone `.model` cards outside `.subckt` blocks so huge
  // library files (e.g. LTspice standard.bjt) only inline referenced models.
  const lines = joinLines(content);
  let hasSubckt = false;
  let modelCount = 0;
  for (const l of lines) {
    const t = l.trim();
    if (/^\.subckt\b/i.test(t)) hasSubckt = true;
    else if (/^\.model\b/i.test(t)) modelCount++;
  }
  if (hasSubckt || modelCount <= 20) return { content, wholeFile: true };
  const kept: string[] = [];
  for (const l of lines) {
    const t = l.trim();
    const mm = /^\.model\s+(\S+)/i.exec(t);
    if (mm) {
      if (referenced.has(mm[1]!.toLowerCase())) kept.push(l);
      continue;
    }
    if (modelsOnly) {
      if (/^\.(?:lib|include|inc)\b/i.test(t)) kept.push(l);
      continue;
    }
    if (!t.startsWith('.')) continue;
    kept.push(l);
  }
  return { content: kept.join('\n'), wholeFile: false };
}

function expandOnlyIncludes(
  text: string,
  baseDir: string | null | undefined,
  visited: Set<string>,
  depth: number,
): string {
  if (depth > 16) return text;
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const mInc = /^\s*\.(include|inc)\s+("([^"]+)"|'([^']+)'|(\S+))(.*)$/i.exec(raw);
    if (mInc) {
      const rel = (mInc[3] ?? mInc[4] ?? mInc[5] ?? '').trim();
      if (rel) {
        const resolved = path.isAbsolute(rel)
          ? rel
          : (baseDir ? path.resolve(baseDir, rel) : null);
        if (resolved && existsSync(resolved)) {
          if (visited.has(resolved)) continue;
          visited.add(resolved);
          const rawContent = readTextFileAutoEncoding(resolved);
          out.push(`* --- inlined ${rel} ---`);
          out.push(expandOnlyIncludes(rawContent, path.dirname(resolved), visited, depth + 1));
          continue;
        }
      }
    }
    // Preserve original baseDir for .lib directives inside nested .include files
    // even when the target does not exist, so Pass 2 never falls back to top-level baseDir.
    const mLib = /^\s*\.lib\s+("([^"]+)"|'([^']+)'|(\S+))(.*)$/i.exec(raw);
    if (mLib && baseDir) {
      const rel = (mLib[2] ?? mLib[3] ?? mLib[4] ?? '').trim();
      const extra = mLib[5] ?? '';
      if (rel && !path.isAbsolute(rel)) {
        const resolved = path.resolve(baseDir, rel);
        out.push(`.lib "${resolved}"${extra}`);
        continue;
      }
    }
    out.push(raw);
  }
  return out.join('\n');
}

function expandIncludes(
  text: string,
  baseDir: string | null | undefined,
  visitedIncludes: Set<string>,
  depth: number,
  inheritedReferenced?: ReadonlySet<string>,
  emittedLibTokens: Map<string, Set<string>> = new Map(),
  activeLibs: Set<string> = new Set(),
  emittedWholeLibs: Set<string> = new Set(),
  scopePath = '',
): string {
  if (depth > 16) return text;
  // Pass 1: recursively inline ALL .include/.inc files first (preserving .lib baseDirs)
  // so device references from parent/sibling files are visible before any .lib filtering.
  const afterIncludes = expandOnlyIncludes(text, baseDir, visitedIncludes, depth);
  const referenced = collectReferencedTokens(afterIncludes);
  if (inheritedReferenced) {
    for (const tok of inheritedReferenced) referenced.add(tok);
  }
  // Pass 2: inline .lib files using the complete referenced token set.
  // Key emitted tokens by (.subckt scope + resolved .lib path) so sibling .subckt
  // blocks sharing a .lib each receive local .model definitions, while repeated
  // visits in the same scope never duplicate whole-file .param/.options/.subckt.
  const out: string[] = [];
  const subcktStack = scopePath ? scopePath.split('/') : [];
  for (const raw of afterIncludes.split(/\r?\n/)) {
    const strippedLine = raw.replace(/(?:;|\s\$).*$/, '').trim();
    const mSub = /^\.subckt\s+(\S+)/i.exec(strippedLine);
    if (mSub) {
      subcktStack.push(mSub[1]!.toLowerCase());
      out.push(raw);
      continue;
    }
    if (/^\.ends\b/i.test(strippedLine)) {
      if (subcktStack.length > 0) subcktStack.pop();
      out.push(raw);
      continue;
    }
    const m = /^\s*\.lib\s+("([^"]+)"|'([^']+)'|(\S+))(.*)$/i.exec(raw);
    if (m) {
      const rel = (m[2] ?? m[3] ?? m[4] ?? '').trim();
      const extra = (m[5] ?? '').trim();
      // For .lib with a section name, only inline whole file when no section or section is empty
      if (rel && (!extra || extra.startsWith('*') || extra.startsWith(';') || extra.startsWith('$'))) {
        const resolved = path.isAbsolute(rel)
          ? rel
          : (baseDir ? path.resolve(baseDir, rel) : null);
        if (resolved && existsSync(resolved)) {
          const curScope = subcktStack.join('/');
          const scopeKey = `${curScope}::${resolved}`;
          if (activeLibs.has(resolved) || emittedWholeLibs.has(scopeKey)) continue;
          let emitted = emittedLibTokens.get(scopeKey);
          if (!emitted) {
            emitted = new Set<string>();
            emittedLibTokens.set(scopeKey, emitted);
          }
          const deltaTokens = new Set<string>();
          for (const tok of referenced) {
            if (!emitted.has(tok)) deltaTokens.add(tok);
          }
          const isSubsequentVisit = emitted.size > 0;
          if (isSubsequentVisit && deltaTokens.size === 0) continue;
          for (const tok of deltaTokens) emitted.add(tok);
          activeLibs.add(resolved);
          try {
            const rawContent = readTextFileAutoEncoding(resolved);
            const hasNestedIncludeOrLib = /^\s*\.(lib|include|inc)\b/im.test(rawContent);
            const { content, wholeFile } = filterLibModels(rawContent, deltaTokens, isSubsequentVisit);
            if (wholeFile && !hasNestedIncludeOrLib) emittedWholeLibs.add(scopeKey);
            out.push(`* --- inlined ${rel} ---`);
            out.push(
              expandIncludes(
                content,
                path.dirname(resolved),
                visitedIncludes,
                depth + 1,
                referenced,
                emittedLibTokens,
                activeLibs,
                emittedWholeLibs,
                curScope,
              ),
            );
          } finally {
            activeLibs.delete(resolved);
          }
          continue;
        }
      }
    }
    out.push(raw);
  }
  return out.join('\n');
}

function rewriteBehavioralScope(
  line: string,
  params: ReadonlyMap<string, number>,
  mapN: (n: string) => string,
  mapE: (n: string) => string,
  inSubckt: boolean,
): string {
  const rewriteExpr = (body: string): string => {
    let inner = body;
    if (inSubckt) {
      inner = inner.replace(/(?<![A-Za-z0-9_])V\s*\(([^,)]+)(?:,([^)]+))?\)/gi, (_m, a: string, b?: string) => {
        const ma = mapN(a.trim());
        return b !== undefined ? `V(${ma},${mapN(b.trim())})` : `V(${ma})`;
      });
      inner = inner.replace(/(?<![A-Za-z0-9_])I\s*\(([^)]+)\)/gi, (_m, a: string) => {
        return `I(${mapE(a.trim())})`;
      });
    }
    // Substitute known parameter names (outside V(...)/I(...) by masking them first)
    const masks: string[] = [];
    const masked = inner.replace(/(?<![A-Za-z0-9_])[VI]\s*\([^)]*\)/gi, (m) => {
      const idx = masks.length;
      masks.push(m);
      return `__BMASK_${idx}__`;
    });
    const subbed = masked.replace(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g, (id) => {
      const v = params.get(id.toLowerCase());
      if (v !== undefined) return v < 0 ? `(${v})` : String(v);
      return id;
    });
    return subbed.replace(/__BMASK_(\d+)__/g, (_m, i: string) => masks[Number(i)]!);
  };

  // B-source: `Bname n+ n- V=<expr>` or `I=<expr>` — may be wrapped in a single `{...}`
  // or mix unbraced `V(node)` with `{param}` sub-expressions (e.g. `V=V(in)*{gain}`).
  if (/^b/i.test(line)) {
    const eqMatch = /\b([vi]\s*=)/i.exec(line);
    if (eqMatch) {
      const splitAt = eqMatch.index + eqMatch[0].length;
      const head = line.slice(0, splitAt);
      const rhs = line.slice(splitAt).trim();
      if (rhs.startsWith('{') && rhs.endsWith('}') && !rhs.slice(1, -1).includes('{')) {
        return `${head}{${rewriteExpr(rhs.slice(1, -1))}}`;
      }
      const unbraced = rhs.includes('{')
        ? rhs.replace(/\{([^}]*)\}/g, (_all, body: string) => `(${body})`)
        : rhs;
      return head + rewriteExpr(unbraced);
    }
  }
  if (line.includes('{')) {
    // Rewrite V(a[,b]) and I(src) inside {...}, and substitute known .param identifiers inside {...}
    return line.replace(/\{([^}]*)\}/g, (_all, body: string) => `{${rewriteExpr(body)}}`);
  }
  return line;
}

export function substituteNativeCardExprs(
  card: string,
  params: ReadonlyMap<string, number>,
  rngSeed = 1,
): string {
  return substituteBraceExprs(card, params, createMulberry32(rngSeed));
}

export function preprocessNativeNetlist(
  text: string,
  opts?: {
    baseDir?: string | null;
    importCompactModels?: boolean;
    paramOverrides?: ReadonlyMap<string, number>;
    rngSeed?: number;
    outParams?: Map<string, number>;
  },
): string {
  const hasInclude = /^\s*\.(?:include|inc|lib)\b/im.test(text);
  const expanded = (opts?.baseDir || hasInclude) ? expandIncludes(text, opts?.baseDir ?? null, new Set(), 0) : text;
  // Universal dialect lowering pass (VDMOS, POLY(n), .func, LTspice A-devices, HSPICE/PSpice directives)
  const needsDialect = /(?:^\s*\.func\b|^\s*\.model\s+\S+\s+vdmos\b|\bpoly\s*\(|^\s*a\S+\s+|^\s*\.(?:probe|post|protect|unprotect|global|backanno|width|page|save|print|plot)\b)/im.test(expanded)
    || Boolean(opts?.importCompactModels);
  const dialectText = needsDialect
    ? importDialectNetlist(expanded, opts?.importCompactModels ? { importCompactModels: true } : undefined).netlist
    : expanded;
  // Ultra-fast path: no hierarchy, params, expressions, VALUE/TABLE sources
  if (
    !opts?.paramOverrides &&
    !/(?:^\s*\.(?:subckt|param|include|inc|lib)\b|^\s*x\S|\{|\bvalue\b|\btable\b)/im.test(dialectText)
  ) {
    return dialectText;
  }
  text = dialectText;

  const rng = createMulberry32(opts?.rngSeed ?? 1);
  const lines = joinLines(text);
  const subckts = new Map<string, SubcktDef>();
  const topLines: string[] = [];
  const globalParams = new Map<string, number>();
  const overrideKeys = new Set<string>();
  if (opts?.paramOverrides) {
    for (const [k, v] of opts.paramOverrides) {
      const lk = k.toLowerCase();
      globalParams.set(lk, v);
      overrideKeys.add(lk);
    }
  }
  const tempOverridden = overrideKeys.has('temp');
  const pendingParams: Array<[string, string]> = [];

  // Pass 1: collect .subckt blocks, .param definitions, .temp, and top-level lines
  let parsedTempC: number | null = null;
  let pendingTempExpr: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const stripped = raw.replace(/(?:;|\s\$).*$/, '').trim();
    if (/^\.temp\b/i.test(stripped)) {
      const rest = stripped.replace(/^\.temp\b/i, '').trim();
      const exprTok = rest.startsWith('{') && rest.endsWith('}')
        ? rest.slice(1, -1).trim()
        : (rest.split(/\s+/).filter(Boolean).length === 1 ? rest : null);
      if (exprTok && !tempOverridden) {
        if (/\btemp\b/i.test(exprTok)) {
          throw new Error(`circular dependency: .temp '${exprTok}' cannot reference TEMP`);
        }
        try {
          const v = evaluateSpiceExpr(exprTok, globalParams, rng);
          if (Number.isFinite(v)) {
            parsedTempC = v;
            pendingTempExpr = null;
          }
        } catch {
          // Defer evaluation until after .param resolution (e.g. `.temp {t_amb}`)
          // Clear any earlier .temp value so the latest .temp directive wins.
          parsedTempC = null;
          pendingTempExpr = exprTok;
        }
      }
    } else if (/^\.options?\b/i.test(stripped)) {
      if (!tempOverridden) {
        for (const m of stripped.matchAll(/\btemp\s*=\s*(\{[^}]+\}|[^\s,]+)/gi)) {
          const rawTok = m[1];
          if (!rawTok) continue;
          const exprTok = rawTok.startsWith('{') && rawTok.endsWith('}') ? rawTok.slice(1, -1).trim() : rawTok;
          if (/\btemp\b/i.test(exprTok)) {
            throw new Error(`circular dependency: .options temp='${exprTok}' cannot reference TEMP`);
          }
          try {
            const v = evaluateSpiceExpr(exprTok, globalParams, rng);
            if (Number.isFinite(v)) {
              parsedTempC = v;
              pendingTempExpr = null;
            }
          } catch {
            parsedTempC = null;
            pendingTempExpr = exprTok;
          }
        }
      }
    }
    if (/^\.subckt\b/i.test(stripped)) {
      const parseSubcktBlock = (
        headerStripped: string,
        blockStartIdx: number,
        srcLines: readonly string[],
        targetMap: Map<string, SubcktDef>,
        enclosingScope: Map<string, SubcktDef>[],
      ): number => {
        const paramSplit = /\bparams:\s*(.*)$/i.exec(headerStripped);
        const header = (paramSplit ? headerStripped.slice(0, paramSplit.index) : headerStripped).replace(/^\.subckt\b/i, '').trim();
        const toks = header.replace(/,/g, ' ').split(/\s+/).filter(Boolean);
        const name = toks[0]?.toLowerCase();
        if (!name) throw new Error(`malformed .subckt header: ${headerStripped}`);
        const ports: string[] = [];
        const defaultParams = new Map<string, number>();
        for (let k = 1; k < toks.length; k++) {
          if (toks[k]!.includes('=')) parseParamAssignments(toks[k]!, defaultParams, rng);
          else ports.push(toks[k]!);
        }
        if (paramSplit?.[1]) parseParamAssignments(paramSplit[1], defaultParams, rng);

        const body: string[] = [];
        const localSubckts = new Map<string, SubcktDef>();
        const innerScope = [...enclosingScope, localSubckts];
        let foundEnds = false;
        let idx = blockStartIdx;
        for (idx = blockStartIdx + 1; idx < srcLines.length; idx++) {
          const inner = srcLines[idx]!.replace(/(?:;|\s\$).*$/, '').trim();
          if (/^\.subckt\b/i.test(inner)) {
            idx = parseSubcktBlock(inner, idx, srcLines, localSubckts, innerScope);
            continue;
          }
          if (/^\.ends\b/i.test(inner)) {
            foundEnds = true;
            break;
          }
          body.push(srcLines[idx]!);
        }
        if (!foundEnds) throw new Error(`.subckt '${name}' is missing closing .ends`);
        targetMap.set(name, {
          name,
          ports,
          defaultParams,
          lines: body,
          enclosingScope,
          ...(localSubckts.size > 0 ? { localSubckts } : {}),
        });
        return idx;
      };
      i = parseSubcktBlock(stripped, i, lines, subckts, [subckts]);
      continue;
    }
    if (/^\.param\b/i.test(stripped)) {
      pendingParams.push(...extractParamEntries(stripped.replace(/^\.param\b/i, '')));
      continue;
    }
    topLines.push(raw);
  }

  if (parsedTempC !== null && !tempOverridden) {
    globalParams.set('temp', parsedTempC);
  }

  // Multi-pass `.param` resolution so forward references, `.step param`
  // dependencies (e.g. `.param f f1*16`), and deferred `.temp {expr}` resolve
  // regardless of line order.
  let remaining = pendingParams.filter(([k]) => !overrideKeys.has(k.toLowerCase()));
  const maxPasses = pendingParams.length + (pendingTempExpr !== null ? 2 : 0);
  for (let pass = 0; pass <= maxPasses && (remaining.length > 0 || pendingTempExpr !== null); pass++) {
    const next: Array<[string, string]> = [];
    let progressed = false;
    let lastErr: Error | null = null;
    if (pendingTempExpr !== null) {
      try {
        const v = evaluateSpiceExpr(pendingTempExpr, globalParams, rng);
        if (Number.isFinite(v)) {
          parsedTempC = v;
          if (!tempOverridden) globalParams.set('temp', v);
          pendingTempExpr = null;
          progressed = true;
        }
      } catch {
        // Wait until .param dependencies of .temp {expr} are resolved
      }
    }
    for (const entry of remaining) {
      if (pendingTempExpr !== null && /\btemp\b/i.test(entry[1])) {
        // Defer .param referencing TEMP until pending .temp {expr} resolves
        next.push(entry);
        continue;
      }
      try {
        globalParams.set(entry[0], evaluateSpiceExpr(entry[1], globalParams, rng));
        progressed = true;
      } catch (err) {
        lastErr = err as Error;
        next.push(entry);
      }
    }
    remaining = next;
    if (pendingTempExpr !== null) {
      try {
        const v = evaluateSpiceExpr(pendingTempExpr, globalParams, rng);
        if (Number.isFinite(v)) {
          parsedTempC = v;
          if (!tempOverridden) globalParams.set('temp', v);
          pendingTempExpr = null;
          progressed = true;
        }
      } catch {
        // Retry on next pass or defer invalid .temp reporting to parseNativeNetlist
      }
    }
    if (!progressed && remaining.length > 0) {
      if (pendingTempExpr !== null) {
        const remMap = new Map<string, string>();
        for (const [k, expr] of remaining) remMap.set(k.toLowerCase(), expr);
        const visited = new Set<string>();
        const queue: string[] = [];
        for (const m of pendingTempExpr.matchAll(/\b([a-z_][a-z0-9_]*)\b/gi)) {
          const id = m[1]!.toLowerCase();
          if (remMap.has(id) && !visited.has(id)) {
            visited.add(id);
            queue.push(id);
          }
        }
        let circular = /\btemp\b/i.test(pendingTempExpr);
        while (!circular && queue.length > 0) {
          const cur = queue.shift()!;
          const expr = remMap.get(cur)!;
          if (/\btemp\b/i.test(expr)) {
            circular = true;
            break;
          }
          for (const m of expr.matchAll(/\b([a-z_][a-z0-9_]*)\b/gi)) {
            const id = m[1]!.toLowerCase();
            if (remMap.has(id) && !visited.has(id)) {
              visited.add(id);
              queue.push(id);
            }
          }
        }
        if (circular) {
          throw new Error(`circular dependency between .temp '${pendingTempExpr}' and .param referencing TEMP`);
        }
        // Invalid/unresolvable .temp {expr}: drop pending guard so remaining params can use default TEMP=27
        pendingTempExpr = null;
        continue;
      }
      throw lastErr ?? new Error(`cannot resolve .param '${remaining[0]![0]}'`);
    }
    if (!progressed && remaining.length === 0) break;
  }

  if (opts?.outParams) {
    for (const [k, v] of globalParams) opts.outParams.set(k, v);
  }

  const out: string[] = [];
  flattenBlock(topLines, subckts, globalParams, null, '', new Set(), 0, out, rng);
  return out.join('\n') + '\n';
}
