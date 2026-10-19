/**
 * TSC 导出网表的模型依赖内联（纯文本/纯函数）。
 *
 * TINA 的 .TSC 只内嵌“直接使用”的 .SUBCKT；被它引用的下一层子电路
 * （例如 INA132E → A3_132E）可能只在 SPICELIB 里。这里把外部库中的
 * 缺失 .SUBCKT 按依赖顺序补进网表，避免 LTspice/ngspice 报未定义。
 */

export interface SubcktBlock {
  name: string;
  lines: string[];
}

/** 解析文本里的 .SUBCKT..ENDS 块（允许库文件里有多个块）。 */
export function parseSubcktBlocks(text: string): Map<string, SubcktBlock> {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const out = new Map<string, SubcktBlock>();
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*\.subckt\s+(\S+)/i.exec(lines[i]!);
    if (!m) continue;
    const name = m[1]!;
    const block: string[] = [];
    for (; i < lines.length; i++) {
      block.push(lines[i]!);
      if (/^\s*\.ends\b/i.test(lines[i]!)) break;
    }
    out.set(name.toUpperCase(), { name, lines: block });
  }
  return out;
}

function referencedModels(lines: string[]): string[] {
  const refs: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith('*') || t.startsWith('.')) continue;
    if (!/^x/i.test(t)) continue;
    const toks = t.split(/\s+/);
    const model = toks.at(-1);
    if (model) refs.push(model.replace(/_0$/i, ''));
  }
  return refs;
}

/**
 * 把外部库中缺失的子电路补进网表。
 * 保留网表里已有的块（TSC 内嵌版本优先），只补依赖树里缺的名字。
 */
export function inlineModelDependencies(
  netlistText: string,
  libraryTexts: string[],
): { text: string; added: string[]; missing: string[] } {
  const top = parseSubcktBlocks(netlistText);
  const lib = new Map<string, SubcktBlock>();
  for (const text of libraryTexts) {
    for (const [k, v] of parseSubcktBlocks(text)) {
      if (!lib.has(k)) lib.set(k, v);
    }
  }

  const added: string[] = [];
  const missing: string[] = [];
  const visiting = new Set<string>();
  const ordered: SubcktBlock[] = [];

  const visit = (name: string): void => {
    const key = name.toUpperCase();
    if (top.has(key) || visiting.has(key)) return;
    if (added.some((n) => n.toUpperCase() === key)) return;
    const block = lib.get(key);
    if (!block) { missing.push(name); return; }
    visiting.add(key);
    for (const dep of referencedModels(block.lines)) visit(dep);
    visiting.delete(key);
    added.push(block.name);
    ordered.push(block);
  };

  for (const block of top.values()) {
    for (const dep of referencedModels(block.lines)) visit(dep);
  }

  if (ordered.length === 0) return { text: netlistText, added, missing };

  // 去掉已有 .END；缺失依赖必须插在已有 .SUBCKT 之前（SPICE 不保证前向引用）。
  const lines = netlistText.split(/\r?\n/);
  const endIndex = lines.findIndex((l) => /^\s*\.end\b/i.test(l));
  const body = endIndex >= 0 ? lines.slice(0, endIndex) : lines;
  const tail = endIndex >= 0 ? lines.slice(endIndex) : ['.END'];
  const firstSub = body.findIndex((l) => /^\s*\.subckt\b/i.test(l));
  const head = firstSub >= 0 ? body.slice(0, firstSub) : body;
  const existing = firstSub >= 0 ? body.slice(firstSub) : [];
  const text = [...head, ...ordered.flatMap((b) => b.lines), ...existing, ...tail].join('\n');
  return { text, added, missing };
}

/** AC/NOISE 分析前，给顶层独立源补 AC 1（TINA 默认按 AC 1 处理，导出不写）。 */
export function ensureAcSources(netlistText: string): string {
  const lines = netlistText.split(/\r?\n/);
  let inSubckt = false;
  let changed = false;
  const out = lines.map((line) => {
    const t = line.trim();
    if (/^\.subckt\b/i.test(t)) inSubckt = true;
    if (/^\.ends\b/i.test(t)) { inSubckt = false; return line; }
    if (inSubckt || !t || t.startsWith('*') || t.startsWith('.')) return line;
    if (!/^[vi]\w*\s+/i.test(t)) return line;
    if (/\bac\s+/i.test(t)) return line;
    changed = true;
    return `${line.trimEnd()} AC 1`;
  });
  return changed ? out.join('\n') : netlistText;
}
