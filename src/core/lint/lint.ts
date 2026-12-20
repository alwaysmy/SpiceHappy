import { readFile } from 'node:fs/promises';
import path from 'node:path';

export type LintSeverity = 'error' | 'warning';

export type LintCode =
  | 'SUBCKT_NOT_FOUND'
  | 'SUBCKT_PIN_MISMATCH'
  | 'UNCLOSED_BLOCK'
  | 'DUPLICATE_INSTANCE'
  | 'UNDEFINED_MODEL'
  | 'UNRESOLVED_MODEL_EXTERNAL'
  | 'UNDEFINED_SUBCKT'
  | 'UNRESOLVED_SUBCKT_EXTERNAL'
  | 'UNREADABLE_INCLUDE'
  | 'DANGLING_NODE'
  | 'MISSING_END'
  | 'FORBIDDEN_DIRECTIVE';

export interface LintIssue {
  severity: LintSeverity;
  code: LintCode;
  line: number;
  scope: string;
  message: string;
}

export interface SubcktSignature {
  name: string;
  pins: string[];
  line: number;
}

export interface LintOptions {
  /** Base directory for resolving relative `.include` / `.lib` files. */
  baseDir?: string;
  /** Optional `.subckt` name whose pin signature must be checked. */
  subckt?: string;
  /** Expected pin list for `subckt` (order-sensitive, case-insensitive). */
  pins?: string[];
  /** Target engine for compatibility checks. */
  target?: 'native' | 'ngspice' | 'ltspice';
  /** Extra forbidden dot-directives (e.g. `['.alter', '.control']`). */
  forbid?: string[];
}

export interface LintReport {
  ok: boolean;
  errors: number;
  warnings: number;
  subckts: SubcktSignature[];
  models: string[];
  issues: LintIssue[];
}

interface LogicalLine {
  line: number;
  text: string;
}

const BASE_GROUND_NODES = new Set(['0', 'gnd', 'gnd!']);
const NATIVE_GROUND_NODES = new Set(['0', 'gnd', 'gnd!', 'ground']);
const SPICE_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+|meg|mil|[fpnumkgt])?$/i;

function isNumericOrFlag(tok: string): boolean {
  const lower = tok.toLowerCase();
  return (
    lower === 'off' ||
    lower === 'on' ||
    SPICE_NUMBER_RE.test(tok) ||
    (tok.startsWith('{') && tok.endsWith('}'))
  );
}

/** Extract `.subckt` pin list stopping before `params:`, `k=v`, `k = v`, or `k =v`. */
function extractSubcktPins(toks: readonly string[]): string[] {
  const pins: string[] = [];
  for (let i = 2; i < toks.length; i++) {
    const t = toks[i]!;
    if (/^params:/i.test(t) || t.includes('=') || toks[i + 1]?.startsWith('=') === true) break;
    pins.push(t);
  }
  return pins;
}

/** Strip inline `;` and `$` comments outside quotes and `{...}` braces. */
function stripInlineComment(raw: string): string {
  let quote: '"' | "'" | null = null;
  let braceDepth = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{') {
      braceDepth++;
    } else if (ch === '}' && braceDepth > 0) {
      braceDepth--;
    } else if (braceDepth === 0) {
      if (ch === ';') return raw.slice(0, i);
      // Treat `$` after whitespace or at start-of-line as an inline comment,
      // while preserving PSpice global/internal node names like `$G_DPWR` or `$N_0001`.
      if (ch === '$' && (i === 0 || /\s/.test(raw[i - 1]!))) {
        if (!/^\$(?:g|n)_/i.test(raw.slice(i))) {
          return raw.slice(0, i);
        }
      }
    }
  }
  return raw;
}

/** Join `+` continuation lines and discard comment/blank lines while retaining 1-based line numbers. */
function parseLogicalLines(text: string): LogicalLine[] {
  const rawLines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const out: LogicalLine[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]!;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    // Line 1 in SPICE is the title line unless it starts with a dot-command or comment.
    if (i === 0 && !trimmed.startsWith('.') && !trimmed.startsWith('*')) continue;
    if (trimmed.startsWith('*')) continue;
    if (trimmed.startsWith('+') && out.length > 0) {
      const cont = stripInlineComment(trimmed.slice(1)).trim();
      if (cont) out[out.length - 1]!.text += ` ${cont}`;
      continue;
    }
    const clean = stripInlineComment(trimmed).trim();
    if (clean) out.push({ line: i + 1, text: clean });
  }
  return out;
}

/** Tokenize a SPICE line preserving `{...}` expressions and `'...'` / `"..."` strings. */
function tokenize(line: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let braceDepth = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '{') {
      braceDepth++;
      cur += ch;
      continue;
    }
    if (ch === '}' && braceDepth > 0) {
      braceDepth--;
      cur += ch;
      continue;
    }
    if (braceDepth === 0 && /\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

interface ExternalSymbols {
  models: Set<string>;
  subckts: Set<string>;
  subcktSigs: Map<string, SubcktSignature>;
  hasUnreadableInclude: boolean;
  unreadableIncludes: Array<{ ref: string; line: number }>;
}

/** Collect `.model` and `.subckt` names/signatures declared in readable relative `.include`/`.lib` files. */
async function collectExternalSymbols(
  lines: readonly LogicalLine[],
  baseDir?: string,
): Promise<ExternalSymbols> {
  const models = new Set<string>();
  const subckts = new Set<string>();
  const subcktSigs = new Map<string, SubcktSignature>();
  let hasUnreadableInclude = false;
  const unreadableIncludes: Array<{ ref: string; line: number }> = [];
  const visited = new Set<string>();

  const loadFile = async (
    ref: string,
    dir: string | undefined,
    section: string | undefined,
    originLine: number,
  ): Promise<void> => {
    const isAbs = path.isAbsolute(ref);
    if (!isAbs && !dir) {
      hasUnreadableInclude = true;
      unreadableIncludes.push({ ref, line: originLine });
      return;
    }
    const full = isAbs ? ref : path.resolve(dir!, ref);
    const key = `${full.toLowerCase()}#${(section ?? '').toLowerCase()}`;
    if (visited.has(key)) return;
    visited.add(key);
    let content: string;
    try {
      content = await readFile(full, 'utf8');
    } catch {
      hasUnreadableInclude = true;
      unreadableIncludes.push({ ref, line: originLine });
      return;
    }
    await scanText(content, path.dirname(full), originLine, section?.toLowerCase());
  };

  const scanText = async (
    src: string,
    dir: string | undefined,
    rootOriginLine: number,
    targetSection?: string,
  ): Promise<void> => {
    const parsedLines = parseLogicalLines(src);
    const hasEndl = parsedLines.some((pl) => tokenize(pl.text)[0]?.toLowerCase() === '.endl');
    let activeSection: string | null = null;
    let inControl = false;
    let subcktDepth = 0;

    for (const l of parsedLines) {
      const toks = tokenize(l.text);
      if (toks.length === 0) continue;
      const head = toks[0]!.toLowerCase();
      if (head === '.control') {
        inControl = true;
        continue;
      }
      if (head === '.endc') {
        inControl = false;
        continue;
      }
      if (inControl) continue;

      // Inside a library file with `.endl` blocks, `.lib <section>` opens a section
      // rather than referencing a nested file.
      if (head === '.endl') {
        activeSection = null;
        subcktDepth = 0;
        continue;
      }
      if (head === '.lib' && hasEndl && toks.length === 2 && toks[1]) {
        activeSection = toks[1].replace(/^["']|["']$/g, '').toLowerCase();
        subcktDepth = 0;
        continue;
      }

      if (targetSection !== undefined && activeSection !== targetSection) {
        continue;
      }

      if (head === '.ends') {
        if (subcktDepth > 0) subcktDepth--;
        continue;
      }

      if (head === '.model' && toks[1]) {
        // Models declared inside an included `.subckt` are local to that subcircuit
        // and must not leak into the top-level global model namespace.
        if (subcktDepth === 0) {
          models.add(toks[1].toLowerCase());
        }
      } else if (head === '.subckt' && toks[1]) {
        const subName = toks[1];
        const lower = subName.toLowerCase();
        subckts.add(lower);
        if (!subcktSigs.has(lower)) {
          subcktSigs.set(lower, { name: subName, pins: extractSubcktPins(toks), line: l.line });
        }
        subcktDepth++;
      } else if ((head === '.include' || head === '.inc' || head === '.lib') && toks[1]) {
        const ref = toks[1].replace(/^["']|["']$/g, '');
        const nestedSection = head === '.lib' && toks[2] ? toks[2].replace(/^["']|["']$/g, '') : undefined;
        await loadFile(ref, dir, nestedSection, rootOriginLine);
      }
    }
  };

  const rootHasEndl = lines.some((l) => tokenize(l.text)[0]?.toLowerCase() === '.endl');
  let inControl = false;
  for (const l of lines) {
    const toks = tokenize(l.text);
    const head = toks[0]?.toLowerCase() ?? '';
    if (head === '.control') {
      inControl = true;
      continue;
    }
    if (head === '.endc') {
      inControl = false;
      continue;
    }
    if (inControl) continue;
    if (head === '.end') break;
    // Skip 2-token `.lib <section>` headers when linting a sectioned `.lib` file directly.
    if (head === '.lib' && rootHasEndl && toks.length === 2) continue;
    if ((head === '.include' || head === '.inc' || head === '.lib') && toks[1]) {
      const ref = toks[1].replace(/^["']|["']$/g, '');
      const section = head === '.lib' && toks[2] ? toks[2].replace(/^["']|["']$/g, '') : undefined;
      await loadFile(ref, baseDir, section, l.line);
    }
  }

  return { models, subckts, subcktSigs, hasUnreadableInclude, unreadableIncludes };
}

interface ScopeRecord {
  name: string;
  startLine: number;
  parent: ScopeRecord | null;
  ports: Set<string>;
  localModels: Set<string>;
  instances: Map<string, number>;
  nodeRefs: Map<string, { count: number; firstLine: number }>;
  modelRefs: Array<{ model: string; device: string; line: number }>;
  subcktRefs: Array<{ subckt: string; device: string; line: number }>;
}

function makeScope(name: string, startLine: number, parent: ScopeRecord | null = null, ports: string[] = []): ScopeRecord {
  return {
    name,
    startLine,
    parent,
    ports: new Set(ports.map((p) => p.toLowerCase())),
    localModels: new Set(),
    instances: new Map(),
    nodeRefs: new Map(),
    modelRefs: [],
    subcktRefs: [],
  };
}

function isModelVisibleInScope(scope: ScopeRecord, modelLower: string, externalModels: ReadonlySet<string>): boolean {
  if (externalModels.has(modelLower)) return true;
  let cur: ScopeRecord | null = scope;
  while (cur !== null) {
    if (cur.localModels.has(modelLower)) return true;
    cur = cur.parent;
  }
  return false;
}

function recordNode(scope: ScopeRecord, node: string, line: number): void {
  const key = node.toLowerCase();
  const prev = scope.nodeRefs.get(key);
  if (prev) prev.count++;
  else scope.nodeRefs.set(key, { count: 1, firstLine: line });
}

/** Extract node list and optional model/subckt reference from a SPICE element line. */
function parseElement(toks: string[]): {
  nodes: string[];
  modelRef?: string;
  subcktRef?: string;
} {
  const name = toks[0]!;
  const prefix = name[0]!.toUpperCase();
  // Strip trailing key=value / `key = value` / `key =value` / params: tokens for positional parsing
  const positional: string[] = [];
  for (let i = 1; i < toks.length; i++) {
    const t = toks[i]!;
    if (/^params:/i.test(t) || t.includes('=') || toks[i + 1]?.startsWith('=') === true) break;
    positional.push(t);
  }

  switch (prefix) {
    case 'R':
    case 'C':
    case 'L':
    case 'V':
    case 'I':
    case 'B':
    case 'F':
    case 'H':
      return { nodes: positional.slice(0, 2) };
    case 'E':
    case 'G': {
      // E/G may be 4-node VCVS/VCCS, POLY(n) with 2n controlling nodes, or 2-node VALUE/TABLE/LAPLACE/FREQ
      const third = positional[2];
      if (third) {
        const polyMatch = /^poly(?:\((\d+)\))?$/i.exec(third);
        if (polyMatch) {
          const n = Math.max(1, Number.parseInt(polyMatch[1] ?? '1', 10) || 1);
          const ctrlNodes = positional.slice(3, 3 + 2 * n);
          return { nodes: [...positional.slice(0, 2), ...ctrlNodes] };
        }
        if (/^(?:table\b|value\b|laplace\b|freq\b)/i.test(third)) {
          return { nodes: positional.slice(0, 2) };
        }
      }
      return { nodes: positional.length >= 4 ? positional.slice(0, 4) : positional.slice(0, 2) };
    }
    case 'D':
      return { nodes: positional.slice(0, 2), ...(positional[2] ? { modelRef: positional[2] } : {}) };
    case 'J':
    case 'Z':
      return { nodes: positional.slice(0, 3), ...(positional[3] ? { modelRef: positional[3] } : {}) };
    case 'Q': {
      // Q c b e [sub] model [area] [OFF]
      if (positional.length >= 5 && !isNumericOrFlag(positional[4]!)) {
        return { nodes: positional.slice(0, 4), ...(positional[4] ? { modelRef: positional[4] } : {}) };
      }
      return { nodes: positional.slice(0, 3), ...(positional[3] ? { modelRef: positional[3] } : {}) };
    }
    case 'M': {
      // 3-terminal VDMOS (`M1 d g s MODEL`) vs standard 4-terminal MOS (`M1 d g s b MODEL`)
      if (positional.length === 4) {
        return { nodes: positional.slice(0, 3), ...(positional[3] ? { modelRef: positional[3] } : {}) };
      }
      return { nodes: positional.slice(0, 4), ...(positional[4] ? { modelRef: positional[4] } : {}) };
    }
    case 'S':
      return { nodes: positional.slice(0, 4), ...(positional[4] ? { modelRef: positional[4] } : {}) };
    case 'W':
      return { nodes: positional.slice(0, 2), ...(positional[3] ? { modelRef: positional[3] } : {}) };
    case 'T':
      return { nodes: positional.slice(0, 4) };
    case 'O':
      return { nodes: positional.slice(0, 4), ...(positional[4] ? { modelRef: positional[4] } : {}) };
    case 'X': {
      if (positional.length >= 2) {
        const subRef = positional[positional.length - 1];
        return {
          nodes: positional.slice(0, positional.length - 1),
          ...(subRef ? { subcktRef: subRef } : {}),
        };
      }
      return { nodes: positional };
    }
    default:
      return { nodes: [] };
  }
}

/**
 * Static zero-simulation SPICE netlist linter.
 */
export async function lintNetlistText(text: string, opts: LintOptions = {}): Promise<LintReport> {
  const lines = parseLogicalLines(text);
  const issues: LintIssue[] = [];
  const subckts: SubcktSignature[] = [];
  const declaredModels = new Set<string>();
  const declaredSubckts = new Set<string>();
  const globalNodes = new Set<string>();
  const groundNodes = opts.target === 'native' ? NATIVE_GROUND_NODES : BASE_GROUND_NODES;

  const forbiddenDots = new Set<string>();
  const forbiddenControlCmds = new Set<string>();
  for (const raw of opts.forbid ?? []) {
    const norm = raw.trim().toLowerCase();
    if (!norm) continue;
    if (norm.startsWith('.')) {
      forbiddenDots.add(norm);
    } else {
      forbiddenDots.add(`.${norm}`);
      forbiddenControlCmds.add(norm);
    }
  }
  if (opts.target === 'native') {
    forbiddenDots.add('.control');
    forbiddenDots.add('.alter');
    forbiddenDots.add('.prot');
  } else if (opts.target === 'ngspice') {
    forbiddenDots.add('.alter');
    forbiddenDots.add('.prot');
  }

  const external = await collectExternalSymbols(lines, opts.baseDir);
  for (const m of external.models) declaredModels.add(m);
  for (const s of external.subckts) declaredSubckts.add(s);
  for (const inc of external.unreadableIncludes) {
    issues.push({
      severity: 'warning',
      code: 'UNREADABLE_INCLUDE',
      line: inc.line,
      scope: '<top>',
      message: `Included file '${inc.ref}' could not be read; external symbols cannot be verified.`,
    });
  }

  const rootScope = makeScope('<top>', 1, null);
  const allScopes: ScopeRecord[] = [rootScope];
  const scopeStack: ScopeRecord[] = [rootScope];
  let inControl = false;
  let controlStartLine = 0;
  let sawEnd = false;

  for (const item of lines) {
    const toks = tokenize(item.text);
    if (toks.length === 0) continue;
    const head = toks[0]!.toLowerCase();
    const curScope = scopeStack[scopeStack.length - 1]!;

    if (head === '.control') {
      if (forbiddenDots.has('.control')) {
        issues.push({
          severity: 'error',
          code: 'FORBIDDEN_DIRECTIVE',
          line: item.line,
          scope: curScope.name,
          message: `Directive '.control' is forbidden${opts.target ? ` for target '${opts.target}'` : ''}.`,
        });
      }
      inControl = true;
      controlStartLine = item.line;
      continue;
    }
    if (head === '.endc') {
      inControl = false;
      continue;
    }
    if (inControl) {
      if (forbiddenControlCmds.has(head)) {
        issues.push({
          severity: 'error',
          code: 'FORBIDDEN_DIRECTIVE',
          line: item.line,
          scope: curScope.name,
          message: `Control command '${head}' is forbidden.`,
        });
      }
      continue;
    }

    if (head.startsWith('.')) {
      if (forbiddenDots.has(head)) {
        issues.push({
          severity: 'error',
          code: 'FORBIDDEN_DIRECTIVE',
          line: item.line,
          scope: curScope.name,
          message: `Directive '${head}' is forbidden${opts.target ? ` for target '${opts.target}'` : ''}.`,
        });
      }
      if (head === '.end') {
        sawEnd = true;
        break;
      }
      if (head === '.global') {
        for (const n of toks.slice(1)) globalNodes.add(n.toLowerCase());
        continue;
      }
      if (head === '.model' && toks[1]) {
        const mLower = toks[1].toLowerCase();
        curScope.localModels.add(mLower);
        declaredModels.add(mLower);
        continue;
      }
      if (head === '.subckt' && toks[1]) {
        const subName = toks[1];
        const pins = extractSubcktPins(toks);
        declaredSubckts.add(subName.toLowerCase());
        subckts.push({ name: subName, pins, line: item.line });
        const subScope = makeScope(`.subckt ${subName}`, item.line, curScope, pins);
        allScopes.push(subScope);
        scopeStack.push(subScope);
        continue;
      }
      if (head === '.ends') {
        if (scopeStack.length > 1) scopeStack.pop();
        continue;
      }
      continue;
    }

    // Circuit element
    const instName = toks[0]!;
    const instKey = instName.toLowerCase();
    const prevLine = curScope.instances.get(instKey);
    if (prevLine !== undefined) {
      issues.push({
        severity: 'error',
        code: 'DUPLICATE_INSTANCE',
        line: item.line,
        scope: curScope.name,
        message: `Duplicate device '${instName}' (first defined on line ${prevLine}).`,
      });
    } else {
      curScope.instances.set(instKey, item.line);
    }

    const parsed = parseElement(toks);
    for (const n of parsed.nodes) {
      if (n) recordNode(curScope, n, item.line);
    }
    if (parsed.modelRef) {
      curScope.modelRefs.push({ model: parsed.modelRef, device: instName, line: item.line });
    }
    if (parsed.subcktRef) {
      curScope.subcktRefs.push({ subckt: parsed.subcktRef, device: instName, line: item.line });
    }
  }

  if (inControl) {
    issues.push({
      severity: 'error',
      code: 'UNCLOSED_BLOCK',
      line: controlStartLine,
      scope: scopeStack[scopeStack.length - 1]!.name,
      message: `Unclosed '.control' block started on line ${controlStartLine}.`,
    });
  }
  while (scopeStack.length > 1) {
    const unclosed = scopeStack.pop()!;
    issues.push({
      severity: 'error',
      code: 'UNCLOSED_BLOCK',
      line: unclosed.startLine,
      scope: unclosed.name,
      message: `Unclosed '${unclosed.name}' block (missing '.ends').`,
    });
  }

  // Only suppress MISSING_END for pure library files (subckts only, no top-level elements).
  if (!sawEnd && !(subckts.length > 0 && rootScope.instances.size === 0)) {
    issues.push({
      severity: 'warning',
      code: 'MISSING_END',
      line: lines.length > 0 ? lines[lines.length - 1]!.line : 1,
      scope: '<top>',
      message: "Netlist does not contain a '.end' directive.",
    });
  }

  // Validate model refs, subckt refs, and dangling nodes per scope
  for (const sc of allScopes) {
    for (const ref of sc.modelRefs) {
      if (!isModelVisibleInScope(sc, ref.model.toLowerCase(), external.models)) {
        issues.push({
          severity: external.hasUnreadableInclude ? 'warning' : 'error',
          code: external.hasUnreadableInclude ? 'UNRESOLVED_MODEL_EXTERNAL' : 'UNDEFINED_MODEL',
          line: ref.line,
          scope: sc.name,
          message: external.hasUnreadableInclude
            ? `Model '${ref.model}' (used by ${ref.device}) not found locally; may reside in an unread .include/.lib.`
            : `Undefined .model '${ref.model}' referenced by device '${ref.device}'.`,
        });
      }
    }
    for (const ref of sc.subcktRefs) {
      if (!declaredSubckts.has(ref.subckt.toLowerCase())) {
        issues.push({
          severity: external.hasUnreadableInclude ? 'warning' : 'error',
          code: external.hasUnreadableInclude ? 'UNRESOLVED_SUBCKT_EXTERNAL' : 'UNDEFINED_SUBCKT',
          line: ref.line,
          scope: sc.name,
          message: external.hasUnreadableInclude
            ? `Subcircuit '${ref.subckt}' (used by ${ref.device}) not found locally; may reside in an unread .include/.lib.`
            : `Undefined .subckt '${ref.subckt}' referenced by instance '${ref.device}'.`,
        });
      }
    }
    for (const [node, info] of sc.nodeRefs) {
      if (info.count === 1 && !groundNodes.has(node) && !sc.ports.has(node) && !globalNodes.has(node)) {
        issues.push({
          severity: 'warning',
          code: 'DANGLING_NODE',
          line: info.firstLine,
          scope: sc.name,
          message: `Dangling node '${node}' has only 1 connection in ${sc.name}.`,
        });
      }
    }
  }

  // Optional .subckt pin signature check (searches both local and included .subckts)
  if (opts.subckt) {
    const targetName = opts.subckt.toLowerCase();
    const match = subckts.find((s) => s.name.toLowerCase() === targetName) ?? external.subcktSigs.get(targetName);
    if (!match) {
      const available = [...subckts.map((s) => s.name), ...[...external.subcktSigs.values()].map((s) => s.name)];
      issues.push({
        severity: 'error',
        code: 'SUBCKT_NOT_FOUND',
        line: 1,
        scope: '<top>',
        message: `Expected .subckt '${opts.subckt}' not found (found: ${available.join(', ') || 'none'}).`,
      });
    } else if (opts.pins && opts.pins.length > 0) {
      const expected = opts.pins.map((p) => p.trim()).filter(Boolean);
      const actual = match.pins;
      const sameLen = expected.length === actual.length;
      const samePins = sameLen && expected.every((p, idx) => p.toLowerCase() === actual[idx]!.toLowerCase());
      if (!samePins) {
        issues.push({
          severity: 'error',
          code: 'SUBCKT_PIN_MISMATCH',
          line: match.line,
          scope: `.subckt ${match.name}`,
          message: `Pin signature mismatch on .subckt '${match.name}': expected (${expected.join(' ')}), got (${actual.join(' ')}).`,
        });
      }
    }
  }

  const errors = issues.filter((i) => i.severity === 'error').length;
  const warnings = issues.filter((i) => i.severity === 'warning').length;
  return {
    ok: errors === 0,
    errors,
    warnings,
    subckts,
    models: [...declaredModels].sort(),
    issues,
  };
}

export async function lintNetlistFile(filePath: string, opts: LintOptions = {}): Promise<LintReport> {
  const abs = path.resolve(filePath);
  const text = await readFile(abs, 'utf8');
  return lintNetlistText(text, { ...opts, baseDir: opts.baseDir ?? path.dirname(abs) });
}
