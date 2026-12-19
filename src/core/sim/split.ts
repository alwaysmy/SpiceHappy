/**
 * Analysis splitting for the unified `sim` contract (pure functions).
 *
 * A netlist may contain several analysis directives (.ac/.tran/.dc/...). Most
 * solvers only execute the last one in batch mode, so the contract layer splits
 * the netlist into one derived netlist per analysis and runs them in parallel.
 *
 * Rules (see docs/sim-api-design.md §3):
 *   - Inline analyses are preserved; external analyses are appended.
 *   - `.meas <type>` follows its analysis; untyped `.meas` goes to every run.
 *   - A `.control` block disables splitting (ngspice control flow can't be
 *     safely rewritten).
 *   - No analysis at all → one `default` run with a warning.
 *   - Fail closed: an unrecognized external analysis card is an error.
 */

export const ANALYSIS_TYPES = ['ac', 'tran', 'dc', 'noise', 'op', 'tf', 'pz', 'fra'] as const;
export type AnalysisType = (typeof ANALYSIS_TYPES)[number];

export type AnalysisId = string; // ac#1, tran#2, default, control

export interface AnalysisSpec {
  id: AnalysisId;
  type: AnalysisType | 'none' | 'control';
  /** Raw directive as written (trimmed); empty for default/control runs. */
  card: string;
  origin: 'inline' | 'external' | 'none';
}

export interface PlannedAnalysis extends AnalysisSpec {
  /** Derived netlist containing exactly this analysis (and its measures). */
  text: string;
  /** Number of .meas lines kept in this variant. */
  measCount: number;
}

export interface SimulationPlan {
  analyses: PlannedAnalysis[];
  warnings: string[];
  inlineAnalyses: string[];
  inlineMeasures: string[];
  externalMeasures: string[];
  externalAnalyses: string[];
  controlBlock: boolean;
}

export interface PlanOptions {
  /** Raw analysis cards appended to the netlist (never replace inline ones). */
  analyses?: string[];
  /** Raw .meas cards appended to the netlist. */
  measures?: string[];
}

const ANALYSIS_RE = /^\s*\.(ac|tran|dc|noise|op|tf|pz|fra)\b/i;
const MEAS_RE = /^\s*\.meas(?:ure)?\b/i;
const MEAS_TYPE_RE = /^\s*\.meas(?:ure)?\s+(ac|tran|dc|noise|op|tf|pz|fra)\b/i;
const MEAS_NAME_RE = /^\s*\.meas(?:ure)?\s+(?:(?:ac|tran|dc|noise|op|tf|pz|fra)\s+)?([^\s=]+)/i;
const END_RE = /^\s*\.end\b/i;
const SUBCKT_RE = /^\s*\.subckt\b/i;
const ENDS_RE = /^\s*\.ends\b/i;
const STEP_RE = /^\s*\.step\b/i;
const CONTROL_RE = /^\s*\.control\b/i;

function stripBom(text: string): string {
  return text.replace(/^\uFEFF/, '');
}

export function parseAnalysisCard(line: string): { type: AnalysisType; card: string } | null {
  const m = ANALYSIS_RE.exec(line);
  if (!m) return null;
  return { type: m[1]!.toLowerCase() as AnalysisType, card: line.trim() };
}

export function parseMeasureCard(line: string): { type: AnalysisType | null; name: string | null; card: string } | null {
  if (!MEAS_RE.test(line)) return null;
  const t = MEAS_TYPE_RE.exec(line);
  const n = MEAS_NAME_RE.exec(line);
  return {
    type: t ? (t[1]!.toLowerCase() as AnalysisType) : null,
    name: n ? n[1]! : null,
    card: line.trim(),
  };
}

/** True when the line is a top-level `.subckt` boundary tracker input. */
interface ScanLine {
  text: string;
  topLevel: boolean;
  analysis?: { type: AnalysisType; card: string };
  meas?: { type: AnalysisType | null; name: string | null; card: string };
}

function scan(lines: string[]): ScanLine[] {
  const out: ScanLine[] = [];
  let depth = 0;
  for (const text of lines) {
    // A `.subckt` line opens a block; `.ends` closes it. Directives inside a
    // subcircuit belong to the model, not to the top-level simulation.
    const opens = SUBCKT_RE.test(text);
    const closes = ENDS_RE.test(text);
    const topLevel = depth === 0 && !opens && !closes;

    const entry: ScanLine = { text, topLevel };
    if (topLevel) {
      const a = parseAnalysisCard(text);
      if (a) entry.analysis = a;
      const m = parseMeasureCard(text);
      if (m) entry.meas = m;
    }
    out.push(entry);

    if (opens) depth++;
    else if (closes && depth > 0) depth--;
  }
  return out;
}

function validateExternalAnalysis(card: string): { type: AnalysisType; card: string } {
  const trimmed = card.trim();
  if (!trimmed) throw new Error('empty analysis card');
  if (/[\r\n]/.test(trimmed)) throw new Error(`analysis card must be a single line: ${JSON.stringify(trimmed)}`);
  const parsed = parseAnalysisCard(trimmed);
  if (!parsed) {
    throw new Error(
      `invalid analysis card: ${JSON.stringify(trimmed)} (expected .ac/.tran/.dc/.noise/.op/.tf/.pz)`,
    );
  }
  return parsed;
}

function validateExternalMeasure(card: string): { type: AnalysisType | null; name: string | null; card: string } {
  const trimmed = card.trim();
  if (!trimmed) throw new Error('empty .meas card');
  if (/[\r\n]/.test(trimmed)) throw new Error(`.meas card must be a single line: ${JSON.stringify(trimmed)}`);
  const parsed = parseMeasureCard(trimmed);
  if (!parsed) throw new Error(`invalid .meas card: ${JSON.stringify(trimmed)} (expected .meas <name> ...)`);
  return parsed;
}

function ensureEnd(lines: string[]): string[] {
  const out = [...lines];
  if (!out.some((l) => END_RE.test(l))) out.push('.END');
  return out;
}

function joinText(lines: string[]): string {
  return `${lines.join('\n').replace(/\s+$/, '')}\n`;
}

/**
 * Build the simulation plan: one derived netlist per analysis, with measures
 * attributed by analysis type.
 */
export function planSimulation(netlistText: string, opts: PlanOptions = {}): SimulationPlan {
  const text = stripBom(netlistText);
  const rawLines = text.split(/\r?\n/);
  const lines = scan(rawLines);
  const warnings: string[] = [];

  const externalAnalyses = (opts.analyses ?? []).map(validateExternalAnalysis);
  const externalMeasures = (opts.measures ?? []).map(validateExternalMeasure);

  const controlBlock = lines.some((l) => l.topLevel && CONTROL_RE.test(l.text));
  if (controlBlock) {
    return {
      analyses: [
        {
          id: 'control',
          type: 'control',
          card: '',
          origin: 'inline',
          text: joinText(ensureEnd(rawLines)),
          measCount: lines.filter((l) => l.topLevel && l.meas).length,
        },
      ],
      warnings: ['.control block present — analyses are not split; the whole netlist runs as a single task'],
      inlineAnalyses: [],
      inlineMeasures: lines.filter((l) => l.topLevel && l.meas).map((l) => l.meas!.card),
      externalMeasures: externalMeasures.map((m) => m.card),
      externalAnalyses: externalAnalyses.map((a) => a.card),
      controlBlock: true,
    };
  }

  const inline = lines
    .map((l, index) => ({ line: l, index }))
    .filter((x): x is { line: ScanLine & { analysis: { type: AnalysisType; card: string } }; index: number } => !!x.line.analysis);
  const inlineMeasures = lines.filter((l) => l.topLevel && l.meas).map((l) => l.meas!);

  const specs: Array<{ type: AnalysisType; card: string; origin: 'inline' | 'external'; firstInlineIndex: number | null }> = [
    ...inline.map((x) => ({ type: x.line.analysis.type, card: x.line.analysis.card, origin: 'inline' as const, firstInlineIndex: x.index })),
    ...externalAnalyses.map((a) => ({ type: a.type, card: a.card, origin: 'external' as const, firstInlineIndex: null })),
  ];

  if (specs.length === 0) {
    const hasEnd = lines.some((l) => END_RE.test(l.text));
    if (!hasEnd) warnings.push('no .end directive — one was appended');
    return {
      analyses: [
        {
          id: 'default',
          type: 'none',
          card: '',
          origin: 'none',
          text: joinText(ensureEnd(rawLines)),
          measCount: inlineMeasures.length,
        },
      ],
      warnings: ['no analysis directive found — the netlist runs as a single default task', ...warnings],
      inlineAnalyses: [],
      inlineMeasures: inlineMeasures.map((m) => m.card),
      externalMeasures: externalMeasures.map((m) => m.card),
      externalAnalyses: externalAnalyses.map((a) => a.card),
      controlBlock: false,
    };
  }

  if (!lines.some((l) => END_RE.test(l.text))) warnings.push('no .end directive — one was appended');
  if (lines.some((l) => STEP_RE.test(l.text))) {
    warnings.push('.step present — the solver may run the analysis once per step; the result keeps the first measurement sample');
  }

  const untypedInline = inlineMeasures.filter((m) => m.type === null);
  if (untypedInline.length > 0) {
    warnings.push(`${untypedInline.length} untyped .meas line(s) attached to every analysis — check that the solver accepts them`);
  }
  const untypedExternal = externalMeasures.filter((m) => m.type === null);
  if (untypedExternal.length > 0) {
    warnings.push(`${untypedExternal.length} untyped external .meas line(s) attached to every analysis`);
  }

  // Duplicate measure names are legal in SPICE but almost always a mistake.
  const seenNames = new Map<string, number>();
  for (const m of [...inlineMeasures, ...externalMeasures]) {
    if (!m.name) continue;
    const key = m.name.toLowerCase();
    seenNames.set(key, (seenNames.get(key) ?? 0) + 1);
  }
  const dupes = [...seenNames.entries()].filter(([, n]) => n > 1).map(([n]) => n);
  if (dupes.length > 0) warnings.push(`duplicate .meas name(s): ${dupes.join(', ')}`);

  // A typed measure that points at an analysis type absent from the plan can
  // never run; make that visible instead of silently dropping it.
  const plannedTypes = new Set(specs.map((s) => s.type));
  const orphanMeas = [...inlineMeasures, ...externalMeasures].filter((m) => m.type !== null && !plannedTypes.has(m.type!));
  if (orphanMeas.length > 0) {
    const types = [...new Set(orphanMeas.map((m) => m.type))].join(', ');
    warnings.push(`${orphanMeas.length} .meas line(s) reference analysis type(s) with no analysis card: ${types}`);
  }

  const counts: Partial<Record<AnalysisType, number>> = {};
  const analyses: PlannedAnalysis[] = [];
  const insertionIndex = inline.length > 0
    ? inline[0]!.index
    : (lines.findIndex((l) => END_RE.test(l.text)) === -1 ? rawLines.length : lines.findIndex((l) => END_RE.test(l.text)));

  for (const spec of specs) {
    counts[spec.type] = (counts[spec.type] ?? 0) + 1;
    const id = `${spec.type}#${counts[spec.type]}`;
    const runLines: string[] = [];
    let measCount = 0;

    for (let i = 0; i < rawLines.length; i++) {
      if (i === insertionIndex) runLines.push(spec.card);
      const line = lines[i]!;

      if (line.analysis) continue; // every analysis card is replaced by the current one

      if (line.meas) {
        if (line.meas.type !== null && line.meas.type !== spec.type) continue;
        measCount++;
      }

      runLines.push(line.text);
    }
    if (insertionIndex >= rawLines.length) runLines.push(spec.card);

    // External measures are not part of the source text; append the ones that
    // belong to this analysis (untyped ones belong everywhere).
    const externalForRun = externalMeasures.filter((m) => m.type === null || m.type === spec.type);
    measCount += externalForRun.length;

    if (externalForRun.length > 0) {
      const endIndex = runLines.findIndex((l) => END_RE.test(l));
      const at = endIndex === -1 ? runLines.length : endIndex;
      runLines.splice(at, 0, ...externalForRun.map((m) => m.card));
    }

    analyses.push({
      id,
      type: spec.type,
      card: spec.card,
      origin: spec.origin,
      text: joinText(ensureEnd(runLines)),
      measCount,
    });
  }

  return {
    analyses,
    warnings,
    inlineAnalyses: inline.map((x) => x.line.analysis.card),
    inlineMeasures: inlineMeasures.map((m) => m.card),
    externalMeasures: externalMeasures.map((m) => m.card),
    externalAnalyses: externalAnalyses.map((a) => a.card),
    controlBlock: false,
  };
}
