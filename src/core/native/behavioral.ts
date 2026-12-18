/**
 * General SPICE behavioral expression & TABLE evaluator with exact forward-mode
 * automatic differentiation (analytical Jacobian for DC/TRAN Newton & AC MNA).
 *
 * Supported syntax:
 *   - Node voltages: V(a), V(a, b)
 *   - Branch currents: I(Vname)
 *   - Constants: SPICE numbers (1k, 2.2u, 1e-3, ...), TEMP (= 27)
 *   - Operators: +, -, *, /, ^, **, unary +/-, comparisons < <= > >= == !=
 *   - Functions: LIMIT(x, lo, hi), IF(cond, a, b), MIN(a, b), MAX(a, b),
 *                ABS(x), EXP(x), LOG(x), LN(x), LOG10(x), SQRT(x),
 *                PWR(x, y), PWRS(x, y), SIN(x), COS(x), TANH(x)
 *   - Piecewise-linear TABLE: TABLE {expr} = (x0,y0) (x1,y1) ... (clamped endpoints)
 */

import { parseSpiceNumber } from './netlist.js';

export type BehVarRef =
  | { kind: 'v'; pos: string; neg: string | null }
  | { kind: 'i'; source: string };

export type BehNode =
  | { op: 'const'; value: number }
  | { op: 'var'; index: number }
  | { op: 'neg'; arg: BehNode }
  | { op: 'bin'; sym: '+' | '-' | '*' | '/' | '^' | '<' | '<=' | '>' | '>=' | '==' | '!='; left: BehNode; right: BehNode }
  | { op: 'call'; fn: string; args: BehNode[] }
  | { op: 'table'; arg: BehNode; xs: Float64Array; ys: Float64Array };

export interface CompiledBehavioralExpr {
  root: BehNode;
  vars: BehVarRef[];
  raw: string;
}

type Tok =
  | { kind: 'num'; value: number }
  | { kind: 'ident'; text: string }
  | { kind: 'op'; text: string }
  | { kind: 'lparen' }
  | { kind: 'rparen' }
  | { kind: 'comma' };

function tokenizeBehavioral(expr: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  const n = expr.length;
  while (i < n) {
    const ch = expr[i]!;
    if (ch <= ' ') {
      i++;
      continue;
    }
    if (ch === '(') {
      toks.push({ kind: 'lparen' });
      i++;
      continue;
    }
    if (ch === ')') {
      toks.push({ kind: 'rparen' });
      i++;
      continue;
    }
    if (ch === ',') {
      toks.push({ kind: 'comma' });
      i++;
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (two === '**' || two === '<=' || two === '>=' || two === '==' || two === '!=') {
      toks.push({ kind: 'op', text: two === '**' ? '^' : two });
      i += 2;
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '^' || ch === '<' || ch === '>') {
      toks.push({ kind: 'op', text: ch });
      i++;
      continue;
    }
    if ((ch >= '0' && ch <= '9') || (ch === '.' && i + 1 < n && expr[i + 1]! >= '0' && expr[i + 1]! <= '9')) {
      const start = i;
      while (i < n && /[0-9.]/.test(expr[i]!)) i++;
      if (i < n && (expr[i] === 'e' || expr[i] === 'E')) {
        const save = i;
        i++;
        if (i < n && (expr[i] === '+' || expr[i] === '-')) i++;
        if (i < n && /[0-9]/.test(expr[i]!)) {
          while (i < n && /[0-9]/.test(expr[i]!)) i++;
        } else {
          i = save;
        }
      }
      while (i < n && /[a-zA-Z]/.test(expr[i]!)) i++;
      const raw = expr.slice(start, i);
      toks.push({ kind: 'num', value: parseSpiceNumber(raw) });
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      const start = i;
      // Allow SPICE node characters inside identifiers (will be parsed carefully inside V(...)/I(...))
      while (i < n && /[a-zA-Z0-9_:$]/.test(expr[i]!)) i++;
      toks.push({ kind: 'ident', text: expr.slice(start, i) });
      continue;
    }
    throw new Error(`unexpected character '${ch}' in behavioral expression '${expr}'`);
  }
  return toks;
}

/**
 * Extract balanced `V(...)` / `I(...)` node/source arguments directly from raw text
 * before general tokenization? Even simpler: pre-normalize `V(a, b)` and `I(src)`
 * into `__V0__`, `__V1__` placeholders so node names containing `+`, `-`, `.`, `:`
 * (like `VC+`, `VC-`, `VIN+`, `N001:OUT`) never collide with arithmetic operators!
 */
function extractVarPlaceholders(expr: string): { normalized: string; vars: BehVarRef[] } {
  const vars: BehVarRef[] = [];
  const varIndex = new Map<string, number>();

  const registerV = (posRaw: string, negRaw: string | null): string => {
    const pos = posRaw.trim().toLowerCase();
    const neg = negRaw && negRaw.trim() !== '' ? negRaw.trim().toLowerCase() : null;
    const key = `v:${pos}:${neg ?? ''}`;
    let idx = varIndex.get(key);
    if (idx === undefined) {
      idx = vars.length;
      vars.push({ kind: 'v', pos, neg });
      varIndex.set(key, idx);
    }
    return `__VAR_${idx}__`;
  };

  const registerI = (srcRaw: string): string => {
    const src = srcRaw.trim().toUpperCase();
    const key = `i:${src}`;
    let idx = varIndex.get(key);
    if (idx === undefined) {
      idx = vars.length;
      vars.push({ kind: 'i', source: src });
      varIndex.set(key, idx);
    }
    return `__VAR_${idx}__`;
  };

  let out = '';
  let i = 0;
  const n = expr.length;
  while (i < n) {
    const ch = expr[i]!;
    const prev = i > 0 ? expr[i - 1]! : '';
    if ((ch === 'v' || ch === 'V' || ch === 'i' || ch === 'I') && !/[a-zA-Z0-9_]/.test(prev)) {
      let j = i + 1;
      while (j < n && expr[j]! <= ' ') j++;
      if (j < n && expr[j] === '(') {
        // Find matching ')'
        let depth = 1;
        let k = j + 1;
        while (k < n && depth > 0) {
          if (expr[k] === '(') depth++;
          else if (expr[k] === ')') depth--;
          k++;
        }
        if (depth === 0) {
          const inner = expr.slice(j + 1, k - 1);
          if (ch === 'v' || ch === 'V') {
            const parts = inner.split(',');
            if (parts.length === 1 || parts.length === 2) {
              out += registerV(parts[0]!, parts[1] ?? null);
              i = k;
              continue;
            }
          } else {
            out += registerI(inner);
            i = k;
            continue;
          }
        }
      }
    }
    out += ch;
    i++;
  }
  return { normalized: out, vars };
}

export function compileBehavioralExpr(rawExpr: string, tempC = 27): CompiledBehavioralExpr {
  let trimmed = rawExpr.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  const { normalized, vars } = extractVarPlaceholders(trimmed);
  const toks = tokenizeBehavioral(normalized);
  let pos = 0;

  const peek = (): Tok | undefined => toks[pos];
  const next = (): Tok => {
    const t = toks[pos++];
    if (!t) throw new Error(`unexpected end of behavioral expression '${rawExpr}'`);
    return t;
  };

  const parseComparison = (): BehNode => {
    let left = parseAddSub();
    while (peek()?.kind === 'op' && ['<', '<=', '>', '>=', '==', '!='].includes((peek() as { kind: 'op'; text: string }).text)) {
      const sym = (next() as { kind: 'op'; text: string }).text as '<' | '<=' | '>' | '>=' | '==' | '!=';
      const right = parseAddSub();
      left = { op: 'bin', sym, left, right };
    }
    return left;
  };

  const parseAddSub = (): BehNode => {
    let left = parseMulDiv();
    while (peek()?.kind === 'op' && ((peek() as { kind: 'op'; text: string }).text === '+' || (peek() as { kind: 'op'; text: string }).text === '-')) {
      const sym = (next() as { kind: 'op'; text: string }).text as '+' | '-';
      const right = parseMulDiv();
      left = { op: 'bin', sym, left, right };
    }
    return left;
  };

  const parseMulDiv = (): BehNode => {
    let left = parseUnary();
    while (peek()?.kind === 'op' && ((peek() as { kind: 'op'; text: string }).text === '*' || (peek() as { kind: 'op'; text: string }).text === '/')) {
      const sym = (next() as { kind: 'op'; text: string }).text as '*' | '/';
      const right = parseUnary();
      left = { op: 'bin', sym, left, right };
    }
    return left;
  };

  const parseUnary = (): BehNode => {
    if (peek()?.kind === 'op' && (peek() as { kind: 'op'; text: string }).text === '+') {
      next();
      return parseUnary();
    }
    if (peek()?.kind === 'op' && (peek() as { kind: 'op'; text: string }).text === '-') {
      next();
      return { op: 'neg', arg: parseUnary() };
    }
    return parsePow();
  };

  const parsePow = (): BehNode => {
    const base = parsePrimary();
    if (peek()?.kind === 'op' && (peek() as { kind: 'op'; text: string }).text === '^') {
      next();
      const exp = parseUnary();
      return { op: 'bin', sym: '^', left: base, right: exp };
    }
    return base;
  };

  const parsePrimary = (): BehNode => {
    const t = next();
    if (t.kind === 'num') return { op: 'const', value: t.value };
    if (t.kind === 'lparen') {
      const inner = parseComparison();
      const close = next();
      if (close.kind !== 'rparen') throw new Error(`missing ')' in behavioral expression '${rawExpr}'`);
      return inner;
    }
    if (t.kind === 'ident') {
      const varMatch = /^__VAR_(\d+)__$/.exec(t.text);
      if (varMatch) return { op: 'var', index: Number(varMatch[1]!) };
      const lower = t.text.toLowerCase();
      if (peek()?.kind === 'lparen') {
        next(); // '('
        const args: BehNode[] = [];
        if (peek()?.kind !== 'rparen') {
          for (;;) {
            args.push(parseComparison());
            if (peek()?.kind === 'comma') {
              next();
              continue;
            }
            break;
          }
        }
        const close = next();
        if (close.kind !== 'rparen') throw new Error(`missing ')' in call ${t.text}(...) of '${rawExpr}'`);
        return { op: 'call', fn: lower, args };
      }
      if (lower === 'temp') return { op: 'const', value: tempC };
      if (lower === 'pi') return { op: 'const', value: Math.PI };
      throw new Error(`unknown identifier '${t.text}' in behavioral expression '${rawExpr}'`);
    }
    throw new Error(`unexpected token in behavioral expression '${rawExpr}'`);
  };

  const root = parseComparison();
  if (pos !== toks.length) {
    throw new Error(`trailing tokens in behavioral expression '${rawExpr}'`);
  }
  return { root, vars, raw: rawExpr };
}

/**
 * Compile a SPICE `TABLE {expr} = (x0,y0) (x1,y1) ...` (or `TABLE {expr} ((x0,y0)(x1,y1)...)`)
 * into a CompiledBehavioralExpr whose root is a `table` node.
 */
export function compileBehavioralTable(argExpr: string, pairsText: string, rawCard: string, tempC = 27): CompiledBehavioralExpr {
  const inner = compileBehavioralExpr(argExpr, tempC);
  const pairs: Array<[number, number]> = [];
  const pairRe = /\(\s*([^(),\s]+)\s*,\s*([^(),\s]+)\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = pairRe.exec(pairsText)) !== null) {
    pairs.push([parseSpiceNumber(m[1]!), parseSpiceNumber(m[2]!)]);
  }
  if (pairs.length < 2) {
    throw new Error(`behavioral TABLE requires at least 2 (x,y) pairs: ${rawCard}`);
  }
  pairs.sort((a, b) => a[0] - b[0]);
  const xs = new Float64Array(pairs.length);
  const ys = new Float64Array(pairs.length);
  for (let i = 0; i < pairs.length; i++) {
    xs[i] = pairs[i]![0];
    ys[i] = pairs[i]![1];
  }
  return {
    root: { op: 'table', arg: inner.root, xs, ys },
    vars: inner.vars,
    raw: rawCard,
  };
}

/**
 * Reusable flat gradient scratch pool for zero-allocation forward-mode AD in
 * `evalBehavioralDual`. Grows lazily (preserving live prefix frames) if an
 * expression tree exceeds the initial capacity.
 */
let behGradPool = new Float64Array(4096);

function ensureBehGradPool(needed: number): Float64Array {
  if (needed > behGradPool.length) {
    let cap = behGradPool.length;
    while (cap < needed) cap *= 2;
    const next = new Float64Array(cap);
    next.set(behGradPool);
    behGradPool = next;
  }
  return behGradPool;
}

/** Pure scalar evaluator for sub-expressions whose derivatives are discarded (e.g. IF condition, comparisons). */
function evalBehavioralVal(node: BehNode, varValues: Float64Array, rawExpr: string): number {
  switch (node.op) {
    case 'const':
      return node.value;
    case 'var':
      return varValues[node.index]!;
    case 'neg':
      return -evalBehavioralVal(node.arg, varValues, rawExpr);
    case 'bin': {
      const l = evalBehavioralVal(node.left, varValues, rawExpr);
      const r = evalBehavioralVal(node.right, varValues, rawExpr);
      switch (node.sym) {
        case '+': return l + r;
        case '-': return l - r;
        case '*': return l * r;
        case '/': {
          const denom = Math.abs(r) < 1e-30 ? (r >= 0 ? 1e-30 : -1e-30) : r;
          return l / denom;
        }
        case '^': return Math.pow(l, r);
        case '<': return l < r ? 1 : 0;
        case '<=': return l <= r ? 1 : 0;
        case '>': return l > r ? 1 : 0;
        case '>=': return l >= r ? 1 : 0;
        case '==': return l === r ? 1 : 0;
        case '!=': return l !== r ? 1 : 0;
      }
    }
    case 'table': {
      const x = evalBehavioralVal(node.arg, varValues, rawExpr);
      const xs = node.xs;
      const ys = node.ys;
      const len = xs.length;
      if (x <= xs[0]!) return ys[0]!;
      if (x >= xs[len - 1]!) return ys[len - 1]!;
      let lo = 0;
      let hi = len - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (xs[mid]! <= x) lo = mid;
        else hi = mid;
      }
      const dx = xs[lo + 1]! - xs[lo]!;
      const slope = dx > 0 ? (ys[lo + 1]! - ys[lo]!) / dx : 0;
      return ys[lo]! + slope * (x - xs[lo]!);
    }
    case 'call': {
      const fn = node.fn;
      if (fn === 'if') {
        const cond = evalBehavioralVal(node.args[0]!, varValues, rawExpr);
        return cond > 0.5
          ? evalBehavioralVal(node.args[1]!, varValues, rawExpr)
          : evalBehavioralVal(node.args[2]!, varValues, rawExpr);
      }
      if (fn === 'limit') {
        const x = evalBehavioralVal(node.args[0]!, varValues, rawExpr);
        const a = evalBehavioralVal(node.args[1]!, varValues, rawExpr);
        const b = evalBehavioralVal(node.args[2]!, varValues, rawExpr);
        const lo = a <= b ? a : b;
        const hi = a <= b ? b : a;
        return x <= lo ? lo : x >= hi ? hi : x;
      }
      if (fn === 'min' || fn === 'max') {
        const a = evalBehavioralVal(node.args[0]!, varValues, rawExpr);
        const b = evalBehavioralVal(node.args[1]!, varValues, rawExpr);
        return fn === 'min' ? (a <= b ? a : b) : (a >= b ? a : b);
      }
      if (fn === 'pwr' || fn === 'pwrs') {
        const a = evalBehavioralVal(node.args[0]!, varValues, rawExpr);
        const b = evalBehavioralVal(node.args[1]!, varValues, rawExpr);
        const absA = Math.max(Math.abs(a), 1e-30);
        const mag = Math.pow(absA, b);
        const sign = fn === 'pwrs' && a < 0 ? -1 : 1;
        return sign * mag;
      }
      const a = evalBehavioralVal(node.args[0]!, varValues, rawExpr);
      switch (fn) {
        case 'abs': return Math.abs(a);
        case 'exp': return Math.exp(Math.max(-80, Math.min(80, a)));
        case 'log':
        case 'ln': return Math.log(Math.max(a, 1e-30));
        case 'log10': return Math.log10(Math.max(a, 1e-30));
        case 'sqrt': return Math.sqrt(Math.max(a, 1e-30));
        case 'sin': return Math.sin(a);
        case 'cos': return Math.cos(a);
        case 'tanh': return Math.tanh(a);
        default:
          throw new Error(`unsupported behavioral function '${fn}' in '${rawExpr}'`);
      }
    }
  }
}

function evalBehavioralNodePool(
  node: BehNode,
  varValues: Float64Array,
  k: number,
  outOff: number,
  sp: number,
  rawExpr: string,
): number {
  switch (node.op) {
    case 'const':
      behGradPool.fill(0, outOff, outOff + k);
      return node.value;
    case 'var':
      behGradPool.fill(0, outOff, outOff + k);
      behGradPool[outOff + node.index] = 1;
      return varValues[node.index]!;
    case 'neg': {
      const v = evalBehavioralNodePool(node.arg, varValues, k, outOff, sp, rawExpr);
      const pool = behGradPool;
      for (let i = 0; i < k; i++) pool[outOff + i] = -pool[outOff + i]!;
      return -v;
    }
    case 'bin': {
      const sym = node.sym;
      if (sym === '<' || sym === '<=' || sym === '>' || sym === '>=' || sym === '==' || sym === '!=') {
        const l = evalBehavioralVal(node.left, varValues, rawExpr);
        const r = evalBehavioralVal(node.right, varValues, rawExpr);
        behGradPool.fill(0, outOff, outOff + k);
        switch (sym) {
          case '<': return l < r ? 1 : 0;
          case '<=': return l <= r ? 1 : 0;
          case '>': return l > r ? 1 : 0;
          case '>=': return l >= r ? 1 : 0;
          case '==': return l === r ? 1 : 0;
          case '!=': return l !== r ? 1 : 0;
        }
      }
      const lOff = sp;
      const rOff = sp + k;
      const nextSp = sp + 2 * k;
      ensureBehGradPool(nextSp);
      const l = evalBehavioralNodePool(node.left, varValues, k, lOff, nextSp, rawExpr);
      const r = evalBehavioralNodePool(node.right, varValues, k, rOff, nextSp, rawExpr);
      const pool = behGradPool;
      switch (sym) {
        case '+':
          for (let i = 0; i < k; i++) pool[outOff + i] = pool[lOff + i]! + pool[rOff + i]!;
          return l + r;
        case '-':
          for (let i = 0; i < k; i++) pool[outOff + i] = pool[lOff + i]! - pool[rOff + i]!;
          return l - r;
        case '*':
          for (let i = 0; i < k; i++) pool[outOff + i] = pool[lOff + i]! * r + l * pool[rOff + i]!;
          return l * r;
        case '/': {
          const denom = Math.abs(r) < 1e-30 ? (r >= 0 ? 1e-30 : -1e-30) : r;
          const inv = 1 / denom;
          const inv2 = inv * inv;
          for (let i = 0; i < k; i++) pool[outOff + i] = (pool[lOff + i]! * denom - l * pool[rOff + i]!) * inv2;
          return l * inv;
        }
        case '^': {
          const val = Math.pow(l, r);
          const dl = l !== 0 ? r * Math.pow(l, r - 1) : 0;
          const dr = l > 0 ? val * Math.log(l) : 0;
          for (let i = 0; i < k; i++) pool[outOff + i] = dl * pool[lOff + i]! + dr * pool[rOff + i]!;
          return val;
        }
      }
    }
    case 'table': {
      const x = evalBehavioralNodePool(node.arg, varValues, k, outOff, sp, rawExpr);
      const xs = node.xs;
      const ys = node.ys;
      const len = xs.length;
      const pool = behGradPool;
      if (x <= xs[0]!) {
        pool.fill(0, outOff, outOff + k);
        return ys[0]!;
      }
      if (x >= xs[len - 1]!) {
        pool.fill(0, outOff, outOff + k);
        return ys[len - 1]!;
      }
      // Binary search segment [lo, lo+1]
      let lo = 0;
      let hi = len - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (xs[mid]! <= x) lo = mid;
        else hi = mid;
      }
      const dx = xs[lo + 1]! - xs[lo]!;
      const slope = dx > 0 ? (ys[lo + 1]! - ys[lo]!) / dx : 0;
      const val = ys[lo]! + slope * (x - xs[lo]!);
      for (let i = 0; i < k; i++) pool[outOff + i] = slope * pool[outOff + i]!;
      return val;
    }
    case 'call': {
      const fn = node.fn;
      if (fn === 'if') {
        const cond = evalBehavioralVal(node.args[0]!, varValues, rawExpr);
        return cond > 0.5
          ? evalBehavioralNodePool(node.args[1]!, varValues, k, outOff, sp, rawExpr)
          : evalBehavioralNodePool(node.args[2]!, varValues, k, outOff, sp, rawExpr);
      }
      if (fn === 'limit') {
        const xOff = sp;
        const aOff = sp + k;
        const bOff = sp + 2 * k;
        const nextSp = sp + 3 * k;
        ensureBehGradPool(nextSp);
        const x = evalBehavioralNodePool(node.args[0]!, varValues, k, xOff, nextSp, rawExpr);
        const a = evalBehavioralNodePool(node.args[1]!, varValues, k, aOff, nextSp, rawExpr);
        const b = evalBehavioralNodePool(node.args[2]!, varValues, k, bOff, nextSp, rawExpr);
        const pool = behGradPool;
        // PSpice/LTspice LIMIT(x, a, b) works even if a > b (returns middle of {x, a, b})
        const lo = a <= b ? a : b;
        const hi = a <= b ? b : a;
        const loOff = a <= b ? aOff : bOff;
        const hiOff = a <= b ? bOff : aOff;
        let srcOff: number;
        let ret: number;
        if (x <= lo) {
          srcOff = loOff;
          ret = lo;
        } else if (x >= hi) {
          srcOff = hiOff;
          ret = hi;
        } else {
          srcOff = xOff;
          ret = x;
        }
        for (let i = 0; i < k; i++) pool[outOff + i] = pool[srcOff + i]!;
        return ret;
      }
      if (fn === 'min' || fn === 'max') {
        const aOff = sp;
        const bOff = sp + k;
        const nextSp = sp + 2 * k;
        ensureBehGradPool(nextSp);
        const a = evalBehavioralNodePool(node.args[0]!, varValues, k, aOff, nextSp, rawExpr);
        const b = evalBehavioralNodePool(node.args[1]!, varValues, k, bOff, nextSp, rawExpr);
        const pool = behGradPool;
        const pickA = fn === 'min' ? a <= b : a >= b;
        const srcOff = pickA ? aOff : bOff;
        for (let i = 0; i < k; i++) pool[outOff + i] = pool[srcOff + i]!;
        return pickA ? a : b;
      }
      if (fn === 'pwr' || fn === 'pwrs') {
        const aOff = sp;
        const bOff = sp + k;
        const nextSp = sp + 2 * k;
        ensureBehGradPool(nextSp);
        const a = evalBehavioralNodePool(node.args[0]!, varValues, k, aOff, nextSp, rawExpr);
        const b = evalBehavioralNodePool(node.args[1]!, varValues, k, bOff, nextSp, rawExpr);
        const pool = behGradPool;
        const absA = Math.max(Math.abs(a), 1e-30);
        const mag = Math.pow(absA, b);
        const sign = fn === 'pwrs' && a < 0 ? -1 : 1;
        const val = sign * mag;
        const da = sign * (a >= 0 ? 1 : -1) * b * Math.pow(absA, b - 1);
        const db = val * Math.log(absA);
        for (let i = 0; i < k; i++) pool[outOff + i] = da * pool[aOff + i]! + db * pool[bOff + i]!;
        return val;
      }
      const a = evalBehavioralNodePool(node.args[0]!, varValues, k, outOff, sp, rawExpr);
      let val: number;
      let da: number;
      switch (fn) {
        case 'abs':
          val = Math.abs(a);
          da = a >= 0 ? 1 : -1;
          break;
        case 'exp': {
          const clamped = Math.max(-80, Math.min(80, a));
          val = Math.exp(clamped);
          da = clamped === a ? val : 0;
          break;
        }
        case 'log':
        case 'ln': {
          const safe = Math.max(a, 1e-30);
          val = Math.log(safe);
          da = 1 / safe;
          break;
        }
        case 'log10': {
          const safe = Math.max(a, 1e-30);
          val = Math.log10(safe);
          da = 1 / (safe * Math.LN10);
          break;
        }
        case 'sqrt': {
          const safe = Math.max(a, 1e-30);
          val = Math.sqrt(safe);
          da = 0.5 / val;
          break;
        }
        case 'sin':
          val = Math.sin(a);
          da = Math.cos(a);
          break;
        case 'cos':
          val = Math.cos(a);
          da = -Math.sin(a);
          break;
        case 'tanh': {
          val = Math.tanh(a);
          da = 1 - val * val;
          break;
        }
        default:
          throw new Error(`unsupported behavioral function '${fn}' in '${rawExpr}'`);
      }
      const pool = behGradPool;
      for (let i = 0; i < k; i++) pool[outOff + i] = da * pool[outOff + i]!;
      return val;
    }
  }
}

/**
 * Evaluate a compiled behavioral expression and its exact analytical partial
 * derivatives with respect to each variable in `expr.vars` using zero-allocation
 * forward-mode AD.
 */
export function evalBehavioralDual(
  expr: CompiledBehavioralExpr,
  varValues: Float64Array,
  outGrad: Float64Array,
): number {
  const k = expr.vars.length;
  if (k === 0) {
    return evalBehavioralVal(expr.root, varValues, expr.raw);
  }
  ensureBehGradPool(k);
  const val = evalBehavioralNodePool(expr.root, varValues, k, 0, k, expr.raw);
  const pool = behGradPool;
  for (let i = 0; i < k; i++) outGrad[i] = pool[i]!;
  return val;
}
