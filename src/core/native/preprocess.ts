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

/** Safe recursive-descent arithmetic evaluator for SPICE `{expr}` & `.param`. */
export function evaluateSpiceExpr(expr: string, params: ReadonlyMap<string, number>): number {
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
    let left = parsePow();
    while (true) {
      const ch = peek();
      if (ch === '*' && s[pos + 1] !== '*') { pos++; left *= parsePow(); }
      else if (ch === '/') { pos++; left /= parsePow(); }
      else break;
    }
    return left;
  };

  const parsePow = (): number => {
    const base = parseUnary();
    skipWs();
    if (s.startsWith('**', pos)) {
      pos += 2;
      return Math.pow(base, parsePow());
    }
    if (s[pos] === '^') {
      pos++;
      return Math.pow(base, parsePow());
    }
    return base;
  };

  const parseUnary = (): number => {
    const ch = peek();
    if (ch === '+') { pos++; return parseUnary(); }
    if (ch === '-') { pos++; return -parseUnary(); }
    return parsePrimary();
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
        return evalBuiltin(name, args, expr);
      }
      if (name === 'pi') return Math.PI;
      if (name === 'temp') return 27;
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

function evalBuiltin(name: string, args: number[], expr: string): number {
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
    default:
      throw new Error(`unsupported function '${name}' in expression '${expr}'`);
  }
}

function formatNum(v: number): string {
  if (v === 0) return '0';
  return Number(v.toPrecision(12)).toString();
}

function substituteBraceExprs(line: string, params: ReadonlyMap<string, number>): string {
  if (!line.includes('{')) return line;
  // Do not evaluate runtime V(...)/I(...) expressions on E/G/B VALUE={...} lines here.
  if (/\b(?:value|table)\s*=/i.test(line) || /^\s*b\S+\s+/i.test(line)) {
    return line;
  }
  return line.replace(/\{([^{}]+)\}/g, (_m, inner: string) => formatNum(evaluateSpiceExpr(inner, params)));
}

function parseParamAssignments(body: string, params: Map<string, number>): void {
  // Match key = {expr} or key = value
  const re = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:\{([^}]+)\}|([^\s,]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const k = m[1]!.toLowerCase();
    const raw = (m[2] ?? m[3] ?? '').trim();
    if (!raw) continue;
    params.set(k, evaluateSpiceExpr(raw, params));
  }
}

interface SubcktDef {
  name: string;
  ports: string[];
  defaultParams: Map<string, number>;
  lines: string[];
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
  const vReA = /^([+-]?(?:[A-Za-z0-9_.+-]+\*)?)V\(([^,)]+)(?:,([^)]+))?\)([+-].+)?$/i;
  const vReB = /^([+-]?[A-Za-z0-9_.+-]+)([+-])((?:[A-Za-z0-9_.+-]+\*)?)V\(([^,)]+)(?:,([^)]+))?\)$/i;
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
      parseParamAssignments(stripped.replace(/^\.param\b/i, ''), params);
      continue;
    }
    if (/^\.model\b/i.test(stripped)) {
      const subbed = substituteBraceExprs(stripped, params);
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
      out.push(substituteBraceExprs(stripped, params));
      continue;
    }

    // Subcircuit instantiation: X<name> n1 n2 ... <subcktName> [PARAMS: k=v ...]
    if (/^x/i.test(stripped)) {
      const subbed = substituteBraceExprs(stripped, params);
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
      if (paramSplit?.[1]) parseParamAssignments(paramSplit[1], childParams);
      if (inlineAssign.length > 0) parseParamAssignments(inlineAssign.join(' '), childParams);

      const childPrefix = prefix ? `${prefix}_${instName.toLowerCase()}` : instName.toLowerCase();
      const childLocalModels = new Set<string>();
      for (const l of def.lines) {
        const mm = /^\s*\.model\s+(\S+)/i.exec(l);
        if (mm) childLocalModels.add(mm[1]!.toLowerCase());
      }
      flattenBlock(def.lines, subckts, childParams, childPortMap, childPrefix, childLocalModels, depth + 1, out);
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
    let workLine = substituteBraceExprs(stripped, params);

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
function expandIncludes(text: string, baseDir: string | null | undefined, visited: Set<string>, depth: number): string {
  if (!baseDir || depth > 16) return text;
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (const raw of lines) {
    const m = /^\s*\.(include|inc|lib)\s+("([^"]+)"|'([^']+)'|(\S+))(.*)$/i.exec(raw);
    if (m) {
      const rel = (m[3] ?? m[4] ?? m[5] ?? '').trim();
      const extra = (m[6] ?? '').trim();
      // For .lib with a section name, only inline whole file when no section or section is empty
      if (rel && (m[1]!.toLowerCase() !== 'lib' || !extra || extra.startsWith('*') || extra.startsWith(';'))) {
        const resolved = path.resolve(baseDir, rel);
        if (existsSync(resolved)) {
          if (visited.has(resolved)) continue;
          visited.add(resolved);
          const content = readFileSync(resolved, 'utf8');
          out.push(`* --- inlined ${rel} ---`);
          out.push(expandIncludes(content, path.dirname(resolved), visited, depth + 1));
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
      if (v !== undefined) return String(v);
      return id;
    });
    return subbed.replace(/__BMASK_(\d+)__/g, (_m, i: string) => masks[Number(i)]!);
  };

  if (line.includes('{')) {
    // Rewrite V(a[,b]) and I(src) inside {...}, and substitute known .param identifiers inside {...}
    return line.replace(/\{([^}]*)\}/g, (_all, body: string) => `{${rewriteExpr(body)}}`);
  }
  // Brace-less B-source: `Bname n+ n- V=<expr>` or `I=<expr>`
  if (/^b/i.test(line)) {
    const eqMatch = /\b([vi]\s*=)/i.exec(line);
    if (eqMatch) {
      const splitAt = eqMatch.index + eqMatch[0].length;
      return line.slice(0, splitAt) + rewriteExpr(line.slice(splitAt));
    }
  }
  return line;
}

export function preprocessNativeNetlist(
  text: string,
  opts?: { baseDir?: string | null; importCompactModels?: boolean },
): string {
  const expanded = opts?.baseDir ? expandIncludes(text, opts.baseDir, new Set(), 0) : text;
  // Universal dialect lowering pass (VDMOS, POLY(n), .func, LTspice A-devices, HSPICE/PSpice directives)
  const needsDialect = /(?:^\s*\.func\b|^\s*\.model\s+\S+\s+vdmos\b|\bpoly\s*\(|^\s*a\S+\s+|^\s*\.(?:probe|post|protect|unprotect|global|backanno|width|page)\b)/im.test(expanded)
    || Boolean(opts?.importCompactModels);
  const dialectText = needsDialect
    ? importDialectNetlist(expanded, opts?.importCompactModels ? { importCompactModels: true } : undefined).netlist
    : expanded;
  // Ultra-fast path: no hierarchy, params, expressions, VALUE/TABLE sources
  if (!/(?:^\s*\.(?:subckt|param|include|inc|lib)\b|^\s*x\S|\{|\bvalue\b|\btable\b)/im.test(dialectText)) {
    return dialectText;
  }
  text = dialectText;


  const lines = joinLines(text);
  const subckts = new Map<string, SubcktDef>();
  const topLines: string[] = [];
  const globalParams = new Map<string, number>();

  // Pass 1: collect .subckt blocks and top-level lines
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const stripped = raw.replace(/(?:;|\s\$).*$/, '').trim();
    if (/^\.subckt\b/i.test(stripped)) {
      const paramSplit = /\bparams:\s*(.*)$/i.exec(stripped);
      const header = (paramSplit ? stripped.slice(0, paramSplit.index) : stripped).replace(/^\.subckt\b/i, '').trim();
      const toks = header.replace(/,/g, ' ').split(/\s+/).filter(Boolean);
      const name = toks[0]?.toLowerCase();
      if (!name) throw new Error(`malformed .subckt header: ${stripped}`);
      const ports: string[] = [];
      const defaultParams = new Map<string, number>();
      for (let k = 1; k < toks.length; k++) {
        if (toks[k]!.includes('=')) parseParamAssignments(toks[k]!, defaultParams);
        else ports.push(toks[k]!);
      }
      if (paramSplit?.[1]) parseParamAssignments(paramSplit[1], defaultParams);

      const body: string[] = [];
      let foundEnds = false;
      for (i = i + 1; i < lines.length; i++) {
        const inner = lines[i]!.replace(/(?:;|\s\$).*$/, '').trim();
        if (/^\.ends\b/i.test(inner)) {
          foundEnds = true;
          break;
        }
        body.push(lines[i]!);
      }
      if (!foundEnds) throw new Error(`.subckt '${name}' is missing closing .ends`);
      subckts.set(name, { name, ports, defaultParams, lines: body });
      continue;
    }
    if (/^\.param\b/i.test(stripped)) {
      parseParamAssignments(stripped.replace(/^\.param\b/i, ''), globalParams);
      continue;
    }
    topLines.push(raw);
  }

  const out: string[] = [];
  flattenBlock(topLines, subckts, globalParams, null, '', new Set(), 0, out);
  return out.join('\n') + '\n';
}
