/**
 * General SPICE behavioral expression & TABLE evaluator with exact forward-mode
 * automatic differentiation (analytical Jacobian for DC/TRAN Newton & AC MNA).
 *
 * Supported syntax:
 *   - Node voltages: V(a), V(a, b)
 *   - Branch currents: I(Vname)
 *   - Constants & runtime variables: SPICE numbers (1k, 2.2u, 1e-3, ...), TEMP (= 27), PI, TIME
 *   - Operators: +, -, *, /, ^, **, unary +/-, comparisons < <= > >= == !=
 *   - Functions: LIMIT(x, lo, hi), IF(cond, a, b), MIN(a, b), MAX(a, b),
 *                ABS(x), EXP(x), LOG(x), LN(x), LOG10(x), SQRT(x),
 *                PWR(x, y), PWRS(x, y), SIN(x), COS(x), TANH(x),
 *                DDT(x), IDT(x [, ic [, reset]]), SDT(x [, ic [, reset]])
 *   - Piecewise-linear TABLE: TABLE {expr} = (x0,y0) (x1,y1) ... (clamped endpoints)
 */

import { parseSpiceNumber } from './netlist.js';

export type BehVarRef =
  | { kind: 'v'; pos: string; neg: string | null }
  | { kind: 'i'; source: string };

export type BehNode =
  | { op: 'const'; value: number }
  | { op: 'time' }
  | { op: 'var'; index: number }
  | { op: 'neg'; arg: BehNode }
  | { op: 'bin'; sym: '+' | '-' | '*' | '/' | '^' | '<' | '<=' | '>' | '>=' | '==' | '!='; left: BehNode; right: BehNode }
  | { op: 'call'; fn: string; args: BehNode[] }
  | { op: 'ddt'; slot: number; arg: BehNode }
  | { op: 'idt'; slot: number; arg: BehNode; ic?: BehNode; reset?: BehNode }
  | { op: 'table'; arg: BehNode; xs: Float64Array; ys: Float64Array };

export interface CompiledBehavioralExpr {
  root: BehNode;
  vars: BehVarRef[];
  raw: string;
  ddtCount: number;
  idtCount: number;
  usesTime: boolean;
}

/** Persistent per-transient history for behavioral `ddt()` and `idt()`/`sdt()` slots. */
export interface BehavioralTranState {
  ddtXPrev: Float64Array;
  ddtXPrev2: Float64Array;
  idtXPrev: Float64Array;
  idtYPrev: Float64Array;
  idtYPrev2: Float64Array;
  /** 1 if the slot was held in reset on the previous accepted step (forces 1st-order BE restart on release). */
  idtWasReset: Uint8Array;
}

/** Transient evaluation context for `time`, `ddt()`, and `idt()`/`sdt()`. */
export interface BehEvalContext {
  time: number;
  dt: number;
  /** Integrator coefficients for `idt()`/`sdt()` (BE / Trap / Gear2). */
  a0: number;
  a1: number;
  a2: number;
  b1: number;
  /** L-stable BDF differentiator coefficients for `ddt()` (BE on 1st step, variable-step BDF2 thereafter). */
  ddtA0: number;
  ddtA1: number;
  ddtA2: number;
  state?: BehavioralTranState | undefined;
  ddtOffset?: number;
  idtOffset?: number;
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
  let ddtCount = 0;
  let idtCount = 0;
  let usesTime = false;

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
        if (lower === 'ddt') {
          if (args.length !== 1) {
            throw new Error(`ddt() requires exactly 1 argument in '${rawExpr}'`);
          }
          return { op: 'ddt', slot: ddtCount++, arg: args[0]! };
        }
        if (lower === 'idt' || lower === 'sdt') {
          if (args.length < 1 || args.length > 3) {
            throw new Error(`${lower}() requires 1 to 3 arguments in '${rawExpr}'`);
          }
          return {
            op: 'idt',
            slot: idtCount++,
            arg: args[0]!,
            ...(args[1] !== undefined ? { ic: args[1] } : {}),
            ...(args[2] !== undefined ? { reset: args[2] } : {}),
          };
        }
        return { op: 'call', fn: lower, args };
      }
      if (lower === 'temp') return { op: 'const', value: tempC };
      if (lower === 'pi') return { op: 'const', value: Math.PI };
      if (lower === 'time') {
        usesTime = true;
        return { op: 'time' };
      }
      throw new Error(`unknown identifier '${t.text}' in behavioral expression '${rawExpr}'`);
    }
    throw new Error(`unexpected token in behavioral expression '${rawExpr}'`);
  };

  const root = parseComparison();
  if (pos !== toks.length) {
    throw new Error(`trailing tokens in behavioral expression '${rawExpr}'`);
  }
  return { root, vars, raw: rawExpr, ddtCount, idtCount, usesTime };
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
    ddtCount: inner.ddtCount,
    idtCount: inner.idtCount,
    usesTime: inner.usesTime,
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
function evalBehavioralVal(node: BehNode, varValues: Float64Array, rawExpr: string, ctx?: BehEvalContext): number {
  switch (node.op) {
    case 'const':
      return node.value;
    case 'time':
      return ctx !== undefined ? ctx.time : 0;
    case 'var':
      return varValues[node.index]!;
    case 'neg':
      return -evalBehavioralVal(node.arg, varValues, rawExpr, ctx);
    case 'ddt': {
      if (ctx === undefined || ctx.dt <= 0 || ctx.state === undefined) return 0;
      const x = evalBehavioralVal(node.arg, varValues, rawExpr, ctx);
      const s = (ctx.ddtOffset ?? 0) + node.slot;
      const xPrev = ctx.state.ddtXPrev[s]!;
      return ctx.ddtA0 * (x - xPrev) - ctx.ddtA2 * (xPrev - ctx.state.ddtXPrev2[s]!);
    }
    case 'idt': {
      if (ctx === undefined || ctx.dt <= 0 || ctx.state === undefined) {
        return node.ic !== undefined ? evalBehavioralVal(node.ic, varValues, rawExpr, ctx) : 0;
      }
      if (node.reset !== undefined && evalBehavioralVal(node.reset, varValues, rawExpr, ctx) > 0.5) {
        return node.ic !== undefined ? evalBehavioralVal(node.ic, varValues, rawExpr, ctx) : 0;
      }
      const x = evalBehavioralVal(node.arg, varValues, rawExpr, ctx);
      const s = (ctx.idtOffset ?? 0) + node.slot;
      if (ctx.state.idtWasReset[s] === 1) {
        return ctx.state.idtYPrev[s]! + ctx.dt * x;
      }
      return (x + ctx.a1 * ctx.state.idtYPrev[s]! - ctx.a2 * ctx.state.idtYPrev2[s]! + ctx.b1 * ctx.state.idtXPrev[s]!) / ctx.a0;
    }
    case 'bin': {
      const l = evalBehavioralVal(node.left, varValues, rawExpr, ctx);
      const r = evalBehavioralVal(node.right, varValues, rawExpr, ctx);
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
      const x = evalBehavioralVal(node.arg, varValues, rawExpr, ctx);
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
        const cond = evalBehavioralVal(node.args[0]!, varValues, rawExpr, ctx);
        return cond > 0.5
          ? evalBehavioralVal(node.args[1]!, varValues, rawExpr, ctx)
          : evalBehavioralVal(node.args[2]!, varValues, rawExpr, ctx);
      }
      if (fn === 'limit') {
        const x = evalBehavioralVal(node.args[0]!, varValues, rawExpr, ctx);
        const a = evalBehavioralVal(node.args[1]!, varValues, rawExpr, ctx);
        const b = evalBehavioralVal(node.args[2]!, varValues, rawExpr, ctx);
        const lo = a <= b ? a : b;
        const hi = a <= b ? b : a;
        return x <= lo ? lo : x >= hi ? hi : x;
      }
      if (fn === 'min' || fn === 'max') {
        const a = evalBehavioralVal(node.args[0]!, varValues, rawExpr, ctx);
        const b = evalBehavioralVal(node.args[1]!, varValues, rawExpr, ctx);
        return fn === 'min' ? (a <= b ? a : b) : (a >= b ? a : b);
      }
      if (fn === 'atan2') {
        const y = evalBehavioralVal(node.args[0]!, varValues, rawExpr, ctx);
        const x = evalBehavioralVal(node.args[1]!, varValues, rawExpr, ctx);
        return Math.atan2(y, x);
      }
      if (fn === 'pwr' || fn === 'pwrs' || fn === 'pow') {
        const a = evalBehavioralVal(node.args[0]!, varValues, rawExpr, ctx);
        const b = evalBehavioralVal(node.args[1]!, varValues, rawExpr, ctx);
        if (fn === 'pow') return Math.pow(a, b);
        const absA = Math.max(Math.abs(a), 1e-30);
        const mag = Math.pow(absA, b);
        const sign = fn === 'pwrs' && a < 0 ? -1 : 1;
        return sign * mag;
      }
      const a = evalBehavioralVal(node.args[0]!, varValues, rawExpr, ctx);
      switch (fn) {
        case 'abs': return Math.abs(a);
        case 'exp': return Math.exp(Math.max(-80, Math.min(80, a)));
        case 'log':
        case 'ln': return Math.log(Math.max(a, 1e-30));
        case 'log10': return Math.log10(Math.max(a, 1e-30));
        case 'sqrt': return Math.sqrt(Math.max(a, 1e-30));
        case 'sin': return Math.sin(a);
        case 'cos': return Math.cos(a);
        case 'tan': return Math.tan(a);
        case 'atan': return Math.atan(a);
        case 'tanh': return Math.tanh(a);
        case 'uramp': return Number.isNaN(a) ? NaN : a > 0 ? a : 0;
        case 'sgn': return Number.isNaN(a) ? NaN : a > 0 ? 1 : a < 0 ? -1 : 0;
        case 'u': return Number.isNaN(a) ? NaN : a > 0 ? 1 : 0;
        case 'floor': return Math.floor(a);
        case 'ceil': return Math.ceil(a);
        default:
          throw new Error(`unsupported behavioral function '${fn}' in '${rawExpr}'`);
      }
    }
  }
}

function evalPowDual(a: number, b: number): { val: number; da: number; db: number } {
  const val = Math.pow(a, b);
  if (!Number.isFinite(val)) {
    return { val, da: 0, db: 0 };
  }
  let da: number;
  if (a === 0) {
    // 0^1 has exact derivative 1; for b > 1 derivative is 0; for 0 < b < 1
    // derivative is formally +∞ so regularize to 0 for NR stability.
    da = b === 1 ? 1 : 0;
  } else {
    const rawDa = b * Math.pow(a, b - 1);
    da = Number.isFinite(rawDa) ? rawDa : 0;
  }
  let db = 0;
  if (a > 0) {
    const rawDb = val * Math.log(a);
    db = Number.isFinite(rawDb) ? rawDb : 0;
  }
  return { val, da, db };
}

function evalBehavioralNodePool(
  node: BehNode,
  varValues: Float64Array,
  k: number,
  outOff: number,
  sp: number,
  rawExpr: string,
  ctx?: BehEvalContext,
): number {
  switch (node.op) {
    case 'const':
      behGradPool.fill(0, outOff, outOff + k);
      return node.value;
    case 'time':
      behGradPool.fill(0, outOff, outOff + k);
      return ctx !== undefined ? ctx.time : 0;
    case 'var':
      behGradPool.fill(0, outOff, outOff + k);
      behGradPool[outOff + node.index] = 1;
      return varValues[node.index]!;
    case 'neg': {
      const v = evalBehavioralNodePool(node.arg, varValues, k, outOff, sp, rawExpr, ctx);
      const pool = behGradPool;
      for (let i = 0; i < k; i++) pool[outOff + i] = -pool[outOff + i]!;
      return -v;
    }
    case 'ddt': {
      if (ctx === undefined || ctx.dt <= 0 || ctx.state === undefined) {
        behGradPool.fill(0, outOff, outOff + k);
        return 0;
      }
      const x = evalBehavioralNodePool(node.arg, varValues, k, outOff, sp, rawExpr, ctx);
      const s = (ctx.ddtOffset ?? 0) + node.slot;
      const ddtA0 = ctx.ddtA0;
      const pool = behGradPool;
      for (let i = 0; i < k; i++) pool[outOff + i] = ddtA0 * pool[outOff + i]!;
      const xPrev = ctx.state.ddtXPrev[s]!;
      return ddtA0 * (x - xPrev) - ctx.ddtA2 * (xPrev - ctx.state.ddtXPrev2[s]!);
    }
    case 'idt': {
      if (ctx === undefined || ctx.dt <= 0 || ctx.state === undefined) {
        if (node.ic !== undefined) {
          return evalBehavioralNodePool(node.ic, varValues, k, outOff, sp, rawExpr, ctx);
        }
        behGradPool.fill(0, outOff, outOff + k);
        return 0;
      }
      if (node.reset !== undefined && evalBehavioralVal(node.reset, varValues, rawExpr, ctx) > 0.5) {
        if (node.ic !== undefined) {
          return evalBehavioralNodePool(node.ic, varValues, k, outOff, sp, rawExpr, ctx);
        }
        behGradPool.fill(0, outOff, outOff + k);
        return 0;
      }
      const x = evalBehavioralNodePool(node.arg, varValues, k, outOff, sp, rawExpr, ctx);
      const s = (ctx.idtOffset ?? 0) + node.slot;
      const pool = behGradPool;
      if (ctx.state.idtWasReset[s] === 1) {
        const dt = ctx.dt;
        for (let i = 0; i < k; i++) pool[outOff + i] = dt * pool[outOff + i]!;
        return ctx.state.idtYPrev[s]! + dt * x;
      }
      const invA0 = 1 / ctx.a0;
      for (let i = 0; i < k; i++) pool[outOff + i] = invA0 * pool[outOff + i]!;
      return (x + ctx.a1 * ctx.state.idtYPrev[s]! - ctx.a2 * ctx.state.idtYPrev2[s]! + ctx.b1 * ctx.state.idtXPrev[s]!) * invA0;
    }
    case 'bin': {
      const sym = node.sym;
      if (sym === '<' || sym === '<=' || sym === '>' || sym === '>=' || sym === '==' || sym === '!=') {
        const l = evalBehavioralVal(node.left, varValues, rawExpr, ctx);
        const r = evalBehavioralVal(node.right, varValues, rawExpr, ctx);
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
      const l = evalBehavioralNodePool(node.left, varValues, k, lOff, nextSp, rawExpr, ctx);
      const r = evalBehavioralNodePool(node.right, varValues, k, rOff, nextSp, rawExpr, ctx);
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
          const clamped = Math.abs(r) < 1e-30;
          const denom = clamped ? (r >= 0 ? 1e-30 : -1e-30) : r;
          const inv = 1 / denom;
          if (clamped) {
            for (let i = 0; i < k; i++) pool[outOff + i] = pool[lOff + i]! * inv;
          } else {
            const inv2 = inv * inv;
            for (let i = 0; i < k; i++) pool[outOff + i] = (pool[lOff + i]! * denom - l * pool[rOff + i]!) * inv2;
          }
          return l * inv;
        }
        case '^': {
          const { val, da: dl, db: dr } = evalPowDual(l, r);
          for (let i = 0; i < k; i++) pool[outOff + i] = dl * pool[lOff + i]! + dr * pool[rOff + i]!;
          return val;
        }
      }
    }
    case 'table': {
      const x = evalBehavioralNodePool(node.arg, varValues, k, outOff, sp, rawExpr, ctx);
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
        const cond = evalBehavioralVal(node.args[0]!, varValues, rawExpr, ctx);
        return cond > 0.5
          ? evalBehavioralNodePool(node.args[1]!, varValues, k, outOff, sp, rawExpr, ctx)
          : evalBehavioralNodePool(node.args[2]!, varValues, k, outOff, sp, rawExpr, ctx);
      }
      if (fn === 'limit') {
        const xOff = sp;
        const aOff = sp + k;
        const bOff = sp + 2 * k;
        const nextSp = sp + 3 * k;
        ensureBehGradPool(nextSp);
        const x = evalBehavioralNodePool(node.args[0]!, varValues, k, xOff, nextSp, rawExpr, ctx);
        const a = evalBehavioralNodePool(node.args[1]!, varValues, k, aOff, nextSp, rawExpr, ctx);
        const b = evalBehavioralNodePool(node.args[2]!, varValues, k, bOff, nextSp, rawExpr, ctx);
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
        const a = evalBehavioralNodePool(node.args[0]!, varValues, k, aOff, nextSp, rawExpr, ctx);
        const b = evalBehavioralNodePool(node.args[1]!, varValues, k, bOff, nextSp, rawExpr, ctx);
        const pool = behGradPool;
        const pickA = fn === 'min' ? a <= b : a >= b;
        const srcOff = pickA ? aOff : bOff;
        for (let i = 0; i < k; i++) pool[outOff + i] = pool[srcOff + i]!;
        return pickA ? a : b;
      }
      if (fn === 'atan2') {
        const yOff = sp;
        const xOff = sp + k;
        const nextSp = sp + 2 * k;
        ensureBehGradPool(nextSp);
        const y = evalBehavioralNodePool(node.args[0]!, varValues, k, yOff, nextSp, rawExpr, ctx);
        const x = evalBehavioralNodePool(node.args[1]!, varValues, k, xOff, nextSp, rawExpr, ctx);
        const pool = behGradPool;
        const r2 = Math.max(x * x + y * y, 1e-30);
        const dy = x / r2;
        const dx = -y / r2;
        for (let i = 0; i < k; i++) pool[outOff + i] = dy * pool[yOff + i]! + dx * pool[xOff + i]!;
        return Math.atan2(y, x);
      }
      if (fn === 'pwr' || fn === 'pwrs' || fn === 'pow') {
        const aOff = sp;
        const bOff = sp + k;
        const nextSp = sp + 2 * k;
        ensureBehGradPool(nextSp);
        const a = evalBehavioralNodePool(node.args[0]!, varValues, k, aOff, nextSp, rawExpr, ctx);
        const b = evalBehavioralNodePool(node.args[1]!, varValues, k, bOff, nextSp, rawExpr, ctx);
        const pool = behGradPool;
        if (fn === 'pow') {
          const { val, da, db } = evalPowDual(a, b);
          for (let i = 0; i < k; i++) pool[outOff + i] = da * pool[aOff + i]! + db * pool[bOff + i]!;
          return val;
        }
        const absRaw = Math.abs(a);
        const clamped = absRaw < 1e-30;
        const absA = clamped ? 1e-30 : absRaw;
        const mag = Math.pow(absA, b);
        const sign = fn === 'pwrs' && a < 0 ? -1 : 1;
        const val = sign * mag;
        let da = 0;
        let db = 0;
        if (Number.isFinite(val)) {
          if (!clamped) {
            const rawDa = sign * (a >= 0 ? 1 : -1) * b * Math.pow(absA, b - 1);
            da = Number.isFinite(rawDa) ? rawDa : 0;
          }
          const rawDb = val * Math.log(absA);
          db = Number.isFinite(rawDb) ? rawDb : 0;
        }
        for (let i = 0; i < k; i++) pool[outOff + i] = da * pool[aOff + i]! + db * pool[bOff + i]!;
        return val;
      }
      const a = evalBehavioralNodePool(node.args[0]!, varValues, k, outOff, sp, rawExpr, ctx);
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
          da = a > 1e-30 ? 1 / safe : 0;
          break;
        }
        case 'log10': {
          const safe = Math.max(a, 1e-30);
          val = Math.log10(safe);
          da = a > 1e-30 ? 1 / (safe * Math.LN10) : 0;
          break;
        }
        case 'sqrt': {
          const safe = Math.max(a, 1e-30);
          val = Math.sqrt(safe);
          da = a > 1e-30 ? 0.5 / val : 0;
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
        case 'tan': {
          val = Math.tan(a);
          const c = Math.cos(a);
          da = c * c > 1e-12 ? 1 / (c * c) : 0;
          break;
        }
        case 'atan':
          val = Math.atan(a);
          da = 1 / (1 + a * a);
          break;
        case 'tanh': {
          val = Math.tanh(a);
          da = 1 - val * val;
          break;
        }
        case 'uramp':
          val = Number.isNaN(a) ? NaN : a > 0 ? a : 0;
          da = a > 0 ? 1 : 0;
          break;
        case 'sgn':
          val = Number.isNaN(a) ? NaN : a > 0 ? 1 : a < 0 ? -1 : 0;
          da = 0;
          break;
        case 'u':
          val = Number.isNaN(a) ? NaN : a > 0 ? 1 : 0;
          da = 0;
          break;
        case 'floor':
          val = Math.floor(a);
          da = 0;
          break;
        case 'ceil':
          val = Math.ceil(a);
          da = 0;
          break;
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
  ctx?: BehEvalContext,
): number {
  const k = expr.vars.length;
  if (k === 0) {
    return evalBehavioralVal(expr.root, varValues, expr.raw, ctx);
  }
  ensureBehGradPool(k);
  const val = evalBehavioralNodePool(expr.root, varValues, k, 0, k, expr.raw, ctx);
  const pool = behGradPool;
  for (let i = 0; i < k; i++) outGrad[i] = pool[i]!;
  return val;
}

/**
 * Bottom-up AST walk used by `initBehavioralExprState` and `commitBehavioralExprState`
 * so nested `ddt(idt(...))` and inactive `IF(cond, a, b)` branches stay synchronized.
 */
function walkBehavioralStateNode(
  node: BehNode,
  varValues: Float64Array,
  rawExpr: string,
  mode: 'init' | 'commit',
  state: BehavioralTranState,
  ddtOffset: number,
  idtOffset: number,
  time: number,
  dt: number,
  a0: number,
  a1: number,
  a2: number,
  b1: number,
  ddtA0: number,
  ddtA1: number,
  ddtA2: number,
): number {
  switch (node.op) {
    case 'const':
      return node.value;
    case 'time':
      return time;
    case 'var':
      return varValues[node.index]!;
    case 'neg':
      return -walkBehavioralStateNode(node.arg, varValues, rawExpr, mode, state, ddtOffset, idtOffset, time, dt, a0, a1, a2, b1, ddtA0, ddtA1, ddtA2);
    case 'ddt': {
      const xNow = walkBehavioralStateNode(node.arg, varValues, rawExpr, mode, state, ddtOffset, idtOffset, time, dt, a0, a1, a2, b1, ddtA0, ddtA1, ddtA2);
      const s = ddtOffset + node.slot;
      if (mode === 'init') {
        state.ddtXPrev[s] = xNow;
        state.ddtXPrev2[s] = xNow;
        return 0;
      }
      const xPrev = state.ddtXPrev[s]!;
      const yNow = ddtA0 * (xNow - xPrev) - ddtA2 * (xPrev - state.ddtXPrev2[s]!);
      state.ddtXPrev2[s] = xPrev;
      state.ddtXPrev[s] = xNow;
      return yNow;
    }
    case 'idt': {
      const xNow = walkBehavioralStateNode(node.arg, varValues, rawExpr, mode, state, ddtOffset, idtOffset, time, dt, a0, a1, a2, b1, ddtA0, ddtA1, ddtA2);
      const icNow = node.ic !== undefined
        ? walkBehavioralStateNode(node.ic, varValues, rawExpr, mode, state, ddtOffset, idtOffset, time, dt, a0, a1, a2, b1, ddtA0, ddtA1, ddtA2)
        : 0;
      const rstNow = node.reset !== undefined
        ? walkBehavioralStateNode(node.reset, varValues, rawExpr, mode, state, ddtOffset, idtOffset, time, dt, a0, a1, a2, b1, ddtA0, ddtA1, ddtA2)
        : 0;
      const s = idtOffset + node.slot;
      if (mode === 'init') {
        state.idtXPrev[s] = xNow;
        state.idtYPrev[s] = icNow;
        state.idtYPrev2[s] = icNow;
        state.idtWasReset[s] = 0;
        return icNow;
      }
      let yNow: number;
      if (node.reset !== undefined && rstNow > 0.5) {
        yNow = icNow;
        state.idtYPrev2[s] = yNow;
        state.idtYPrev[s] = yNow;
        state.idtXPrev[s] = xNow;
        state.idtWasReset[s] = 1;
      } else {
        if (state.idtWasReset[s] === 1) {
          yNow = state.idtYPrev[s]! + dt * xNow;
          state.idtWasReset[s] = 0;
        } else {
          yNow = (xNow + a1 * state.idtYPrev[s]! - a2 * state.idtYPrev2[s]! + b1 * state.idtXPrev[s]!) / a0;
        }
        state.idtYPrev2[s] = state.idtYPrev[s]!;
        state.idtYPrev[s] = yNow;
        state.idtXPrev[s] = xNow;
      }
      return yNow;
    }
    case 'bin': {
      const l = walkBehavioralStateNode(node.left, varValues, rawExpr, mode, state, ddtOffset, idtOffset, time, dt, a0, a1, a2, b1, ddtA0, ddtA1, ddtA2);
      const r = walkBehavioralStateNode(node.right, varValues, rawExpr, mode, state, ddtOffset, idtOffset, time, dt, a0, a1, a2, b1, ddtA0, ddtA1, ddtA2);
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
      const x = walkBehavioralStateNode(node.arg, varValues, rawExpr, mode, state, ddtOffset, idtOffset, time, dt, a0, a1, a2, b1, ddtA0, ddtA1, ddtA2);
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
        const cond = walkBehavioralStateNode(node.args[0]!, varValues, rawExpr, mode, state, ddtOffset, idtOffset, time, dt, a0, a1, a2, b1, ddtA0, ddtA1, ddtA2);
        const va = walkBehavioralStateNode(node.args[1]!, varValues, rawExpr, mode, state, ddtOffset, idtOffset, time, dt, a0, a1, a2, b1, ddtA0, ddtA1, ddtA2);
        const vb = walkBehavioralStateNode(node.args[2]!, varValues, rawExpr, mode, state, ddtOffset, idtOffset, time, dt, a0, a1, a2, b1, ddtA0, ddtA1, ddtA2);
        return cond > 0.5 ? va : vb;
      }
      if (fn === 'limit') {
        const x = walkBehavioralStateNode(node.args[0]!, varValues, rawExpr, mode, state, ddtOffset, idtOffset, time, dt, a0, a1, a2, b1, ddtA0, ddtA1, ddtA2);
        const a = walkBehavioralStateNode(node.args[1]!, varValues, rawExpr, mode, state, ddtOffset, idtOffset, time, dt, a0, a1, a2, b1, ddtA0, ddtA1, ddtA2);
        const b = walkBehavioralStateNode(node.args[2]!, varValues, rawExpr, mode, state, ddtOffset, idtOffset, time, dt, a0, a1, a2, b1, ddtA0, ddtA1, ddtA2);
        const lo = a <= b ? a : b;
        const hi = a <= b ? b : a;
        return x <= lo ? lo : x >= hi ? hi : x;
      }
      if (fn === 'min' || fn === 'max') {
        const a = walkBehavioralStateNode(node.args[0]!, varValues, rawExpr, mode, state, ddtOffset, idtOffset, time, dt, a0, a1, a2, b1, ddtA0, ddtA1, ddtA2);
        const b = walkBehavioralStateNode(node.args[1]!, varValues, rawExpr, mode, state, ddtOffset, idtOffset, time, dt, a0, a1, a2, b1, ddtA0, ddtA1, ddtA2);
        return fn === 'min' ? (a <= b ? a : b) : (a >= b ? a : b);
      }
      if (fn === 'atan2') {
        const y = walkBehavioralStateNode(node.args[0]!, varValues, rawExpr, mode, state, ddtOffset, idtOffset, time, dt, a0, a1, a2, b1, ddtA0, ddtA1, ddtA2);
        const x = walkBehavioralStateNode(node.args[1]!, varValues, rawExpr, mode, state, ddtOffset, idtOffset, time, dt, a0, a1, a2, b1, ddtA0, ddtA1, ddtA2);
        return Math.atan2(y, x);
      }
      if (fn === 'pwr' || fn === 'pwrs' || fn === 'pow') {
        const a = walkBehavioralStateNode(node.args[0]!, varValues, rawExpr, mode, state, ddtOffset, idtOffset, time, dt, a0, a1, a2, b1, ddtA0, ddtA1, ddtA2);
        const b = walkBehavioralStateNode(node.args[1]!, varValues, rawExpr, mode, state, ddtOffset, idtOffset, time, dt, a0, a1, a2, b1, ddtA0, ddtA1, ddtA2);
        if (fn === 'pow') return Math.pow(a, b);
        const absA = Math.max(Math.abs(a), 1e-30);
        const mag = Math.pow(absA, b);
        const sign = fn === 'pwrs' && a < 0 ? -1 : 1;
        return sign * mag;
      }
      const a = walkBehavioralStateNode(node.args[0]!, varValues, rawExpr, mode, state, ddtOffset, idtOffset, time, dt, a0, a1, a2, b1, ddtA0, ddtA1, ddtA2);
      switch (fn) {
        case 'abs': return Math.abs(a);
        case 'exp': return Math.exp(Math.max(-80, Math.min(80, a)));
        case 'log':
        case 'ln': return Math.log(Math.max(a, 1e-30));
        case 'log10': return Math.log10(Math.max(a, 1e-30));
        case 'sqrt': return Math.sqrt(Math.max(a, 1e-30));
        case 'sin': return Math.sin(a);
        case 'cos': return Math.cos(a);
        case 'tan': return Math.tan(a);
        case 'atan': return Math.atan(a);
        case 'tanh': return Math.tanh(a);
        case 'uramp': return Number.isNaN(a) ? NaN : a > 0 ? a : 0;
        case 'sgn': return Number.isNaN(a) ? NaN : a > 0 ? 1 : a < 0 ? -1 : 0;
        case 'u': return Number.isNaN(a) ? NaN : a > 0 ? 1 : 0;
        case 'floor': return Math.floor(a);
        case 'ceil': return Math.ceil(a);
        default:
          throw new Error(`unsupported behavioral function '${fn}' in '${rawExpr}'`);
      }
    }
  }
}

/** Initialize `ddt()` / `idt()` slots for a behavioral expression from t=0 operating point. */
export function initBehavioralExprState(
  expr: CompiledBehavioralExpr,
  varValues: Float64Array,
  state: BehavioralTranState,
  ddtOffset: number,
  idtOffset: number,
  time = 0,
): void {
  if (expr.ddtCount === 0 && expr.idtCount === 0) return;
  walkBehavioralStateNode(expr.root, varValues, expr.raw, 'init', state, ddtOffset, idtOffset, time, 0, 1, 1, 0, 0, 1, 1, 0);
}

/** Commit `ddt()` / `idt()` history slots for a behavioral expression after an accepted transient step. */
export function commitBehavioralExprState(
  expr: CompiledBehavioralExpr,
  varValues: Float64Array,
  ctx: BehEvalContext,
): void {
  if ((expr.ddtCount === 0 && expr.idtCount === 0) || ctx.state === undefined || ctx.dt <= 0) return;
  walkBehavioralStateNode(
    expr.root,
    varValues,
    expr.raw,
    'commit',
    ctx.state,
    ctx.ddtOffset ?? 0,
    ctx.idtOffset ?? 0,
    ctx.time,
    ctx.dt,
    ctx.a0,
    ctx.a1,
    ctx.a2,
    ctx.b1,
    ctx.ddtA0,
    ctx.ddtA1,
    ctx.ddtA2,
  );
}

interface AffineTime {
  a: number;
  b: number;
}

/** Evaluate a behavioral AST subtree if it is affine in `time` (`a * time + b`). */
function evalAffineTimeNode(node: BehNode): AffineTime | undefined {
  switch (node.op) {
    case 'const':
      return { a: 0, b: node.value };
    case 'time':
      return { a: 1, b: 0 };
    case 'neg': {
      const v = evalAffineTimeNode(node.arg);
      return v !== undefined ? { a: -v.a, b: -v.b } : undefined;
    }
    case 'bin': {
      const l = evalAffineTimeNode(node.left);
      const r = evalAffineTimeNode(node.right);
      if (l === undefined || r === undefined) return undefined;
      switch (node.sym) {
        case '+':
          return { a: l.a + r.a, b: l.b + r.b };
        case '-':
          return { a: l.a - r.a, b: l.b - r.b };
        case '*':
          if (l.a === 0) return { a: l.b * r.a, b: l.b * r.b };
          if (r.a === 0) return { a: l.a * r.b, b: l.b * r.b };
          return undefined;
        case '/':
          if (r.a === 0 && Math.abs(r.b) > 1e-30) return { a: l.a / r.b, b: l.b / r.b };
          return undefined;
        case '^':
          if (l.a === 0 && r.a === 0) return { a: 0, b: Math.pow(l.b, r.b) };
          return undefined;
        default:
          return undefined;
      }
    }
    default:
      return undefined;
  }
}

/**
 * Extract static `time` comparison thresholds (including affine forms like
 * `time - 0.050 >= 0`, `time * 1000 > 50`, `-time < -0.05`) and sinusoidal
 * frequency bounds (`sin(2*pi*f*time)`, `cos(...)`) from a behavioral AST so
 * the adaptive transient solver places exact breakpoints and bounds `hMax`.
 */
export function collectBehavioralTimeBreakpoints(
  node: BehNode,
  tstop: number,
  out: number[],
  freqOut?: { maxSinFreq: number },
): void {
  switch (node.op) {
    case 'bin': {
      const sym = node.sym;
      if (sym === '<' || sym === '<=' || sym === '>' || sym === '>=' || sym === '==' || sym === '!=') {
        const l = evalAffineTimeNode(node.left);
        const r = evalAffineTimeNode(node.right);
        if (l !== undefined && r !== undefined) {
          const da = l.a - r.a;
          if (Math.abs(da) > 1e-30) {
            const t = (r.b - l.b) / da;
            if (Number.isFinite(t) && t > 0 && t < tstop) out.push(t);
          }
        }
      }
      collectBehavioralTimeBreakpoints(node.left, tstop, out, freqOut);
      collectBehavioralTimeBreakpoints(node.right, tstop, out, freqOut);
      return;
    }
    case 'neg':
    case 'ddt':
    case 'table':
      collectBehavioralTimeBreakpoints(node.arg, tstop, out, freqOut);
      return;
    case 'idt':
      collectBehavioralTimeBreakpoints(node.arg, tstop, out, freqOut);
      if (node.ic !== undefined) collectBehavioralTimeBreakpoints(node.ic, tstop, out, freqOut);
      if (node.reset !== undefined) collectBehavioralTimeBreakpoints(node.reset, tstop, out, freqOut);
      return;
    case 'call':
      if (freqOut !== undefined && (node.fn === 'sin' || node.fn === 'cos') && node.args.length === 1) {
        const aff = evalAffineTimeNode(node.args[0]!);
        if (aff !== undefined && Math.abs(aff.a) > 0) {
          const f = Math.abs(aff.a) / (2 * Math.PI);
          if (Number.isFinite(f) && f > freqOut.maxSinFreq) freqOut.maxSinFreq = f;
        }
      }
      for (let i = 0; i < node.args.length; i++) {
        collectBehavioralTimeBreakpoints(node.args[i]!, tstop, out, freqOut);
      }
      return;
    default:
      return;
  }
}
