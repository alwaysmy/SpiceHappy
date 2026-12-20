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

const GROUND_NODES = new Set(['0', 'gnd', 'gnd!']);

/** Strip inline `;` comments outside single/double quotes. */
function stripInlineComment(raw: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ';') {
      return raw.slice(0, i);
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

/** Collect `.model` and `.subckt` names declared in readable relative `.include`/`.lib` files. */
async function collectExternalSymbols(
  lines: readonly LogicalLine[],
  baseDir?: string,
): Promise<{ models: Set<string>; subckts: Set<string>; hasUnreadableInclude: boolean }> {
  const models = new Set<string>();
  const subckts = new Set<string>();
  let hasUnreadableInclude = false;
  const visited = new Set<string>();

  const scanText = async (src: string, dir?: string): Promise<void> => {
    for (const l of parseLogicalLines(src)) {
      const toks = tokenize(l.text);
      if (toks.length === 0) continue;
      const head = toks[0]!.toLowerCase();
      if (head === '.model' && toks[1]) {
        models.add(toks[1].toLowerCase());
      } else if (head === '.subckt' && toks[1]) {
        subckts.add(toks[1].toLowerCase());
      } else if ((head === '.include' || head === '.inc' || head === '.lib') && toks[1]) {
        const ref = toks[1].replace(/^["']|["']$/g, '');
        if (!dir) {
          hasUnreadableInclude = true;
          continue;
        }
        const full = path.isAbsolute(ref) ? ref : path.resolve(dir, ref);
        const key = full.toLowerCase();
        if (visited.has(key)) continue;
        visited.add(key);
        try {
          const content = await readFile(full, 'utf8');
          await scanText(content, path.dirname(full));
        } catch {
          hasUnreadableInclude = true;
        }
      }
    }
  };

  for (const l of lines) {
    const toks = tokenize(l.text);
    const head = toks[0]?.toLowerCase() ?? '';
    if ((head === '.include' || head === '.inc' || head === '.lib') && toks[1]) {
      const ref = toks[1].replace(/^["']|["']$/g, '');
      if (!baseDir) {
        hasUnreadableInclude = true;
        continue;
      }
      const full = path.isAbsolute(ref) ? ref : path.resolve(baseDir, ref);
      const key = full.toLowerCase();
      if (visited.has(key)) continue;
      visited.add(key);
      try {
        const content = await readFile(full, 'utf8');
        await scanText(content, path.dirname(full));
      } catch {
        hasUnreadableInclude = true;
      }
    }
  }

  return { models, subckts, hasUnreadableInclude };
}

interface ScopeRecord {
  name: string;
  startLine: number;
  ports: Set<string>;
  instances: Map<string, number>;
  nodeRefs: Map<string, { count: number; firstLine: number }>;
  modelRefs: Array<{ model: string; device: string; line: number }>;
  subcktRefs: Array<{ subckt: string; device: string; line: number }>;
}

function makeScope(name: string, startLine: number, ports: string[] = []): ScopeRecord {
  return {
    name,
    startLine,
    ports: new Set(ports.map((p) => p.toLowerCase())),
    instances: new Map(),
    nodeRefs: new Map(),
    modelRefs: [],
    subcktRefs: [],
  };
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
  // Strip trailing key=value / params: tokens for positional parsing
  const positional: string[] = [];
  for (let i = 1; i < toks.length; i++) {
    const t = toks[i]!;
    if (/^params:/i.test(t) || t.includes('=')) break;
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
    case 'G':
      // E/G may be 4-node VCVS/VCCS or 2-node VALUE={...}
      return { nodes: positional.length >= 4 ? positional.slice(0, 4) : positional.slice(0, 2) };
    case 'D':
      return { nodes: positional.slice(0, 2), ...(positional[2] ? { modelRef: positional[2] } : {}) };
    case 'J':
      return { nodes: positional.slice(0, 3), ...(positional[3] ? { modelRef: positional[3] } : {}) };
    case 'Q': {
      // Q c b e [sub] model
      if (positional.length >= 5) {
        return { nodes: positional.slice(0, 4), ...(positional[4] ? { modelRef: positional[4] } : {}) };
      }
      return { nodes: positional.slice(0, 3), ...(positional[3] ? { modelRef: positional[3] } : {}) };
    }
    case 'M':
      return { nodes: positional.slice(0, 4), ...(positional[4] ? { modelRef: positional[4] } : {}) };
    case 'S':
      return { nodes: positional.slice(0, 4), ...(positional[4] ? { modelRef: positional[4] } : {}) };
    case 'W':
      return { nodes: positional.slice(0, 2), ...(positional[3] ? { modelRef: positional[3] } : {}) };
    case 'T':
    case 'O':
      return { nodes: positional.slice(0, 4) };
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

  const forbidden = new Set<string>((opts.forbid ?? []).map((d) => (d.startsWith('.') ? d.toLowerCase() : `.${d.toLowerCase()}`)));
  if (opts.target === 'native') {
    forbidden.add('.control');
    forbidden.add('.alter');
    forbidden.add('.prot');
  } else if (opts.target === 'ngspice') {
    forbidden.add('.alter');
    forbidden.add('.prot');
  }

  const external = await collectExternalSymbols(lines, opts.baseDir);
  for (const m of external.models) declaredModels.add(m);
  for (const s of external.subckts) declaredSubckts.add(s);

  const rootScope = makeScope('<top>', 1);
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
      if (forbidden.has('.control')) {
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
    if (inControl) continue;

    if (head.startsWith('.')) {
      if (forbidden.has(head)) {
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
        continue;
      }
      if (head === '.global') {
        for (const n of toks.slice(1)) globalNodes.add(n.toLowerCase());
        continue;
      }
      if (head === '.model' && toks[1]) {
        declaredModels.add(toks[1].toLowerCase());
        continue;
      }
      if (head === '.subckt' && toks[1]) {
        const subName = toks[1];
        const pins: string[] = [];
        for (const t of toks.slice(2)) {
          if (/^params:/i.test(t) || t.includes('=')) break;
          pins.push(t);
        }
        declaredSubckts.add(subName.toLowerCase());
        subckts.push({ name: subName, pins, line: item.line });
        const subScope = makeScope(`.subckt ${subName}`, item.line, pins);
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

  if (!sawEnd && subckts.length === 0) {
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
      if (!declaredModels.has(ref.model.toLowerCase())) {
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
      if (info.count === 1 && !GROUND_NODES.has(node) && !sc.ports.has(node) && !globalNodes.has(node)) {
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

  // Optional .subckt pin signature check
  if (opts.subckt) {
    const targetName = opts.subckt.toLowerCase();
    const match = subckts.find((s) => s.name.toLowerCase() === targetName);
    if (!match) {
      issues.push({
        severity: 'error',
        code: 'SUBCKT_NOT_FOUND',
        line: 1,
        scope: '<top>',
        message: `Expected .subckt '${opts.subckt}' not found (found: ${subckts.map((s) => s.name).join(', ') || 'none'}).`,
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
