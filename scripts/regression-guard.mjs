#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
/**
 * regression-guard.mjs —— 仓库级硬规范静态门禁（纳入 `npm run check`）。
 *
 * 自动拦截核心架构回退：
 *  1. NodeNext 相对导入必须带 .js/.json/.mjs/.cjs 后缀
 *  2. 已知求解器调用 parseRaw 时禁止退回 `=== 'qspice' ? 'qspice' : undefined`（会破坏 ngspice <44）
 *  3. MCP inspect(limits) 必须消费 NATIVE_CAPABILITIES 单一真相源
 *  4. MCP EXPOSED_TOOL_NAMES 不超过 5 个暴露工具
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const issues = [];

function walkTs(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'probes') continue;
      walkTs(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

const tsFiles = [...walkTs(path.join(ROOT, 'src')), ...walkTs(path.join(ROOT, 'tests'))];

// 1. NodeNext relative imports must end with explicit extension
const REL_IMPORT_RE = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
for (const file of tsFiles) {
  const rel = path.relative(ROOT, file);
  const text = readFileSync(file, 'utf8');
  for (const m of text.matchAll(REL_IMPORT_RE)) {
    const spec = m[1];
    if (!/\.(?:js|mjs|cjs|json)$/.test(spec)) {
      issues.push(`[NodeNext] ${rel}: relative import missing .js extension -> '${spec}'`);
    }
  }
}

// 2. Prevent parseRaw dialect-stripping regressions
for (const file of walkTs(path.join(ROOT, 'src'))) {
  const rel = path.relative(ROOT, file);
  const text = readFileSync(file, 'utf8');
  if (/parseRaw\([^)]*===\s*['"]qspice['"]\s*\?\s*['"]qspice['"]\s*:\s*undefined/.test(text)) {
    issues.push(`[raw-dialect] ${rel}: pass solverId directly to parseRaw() instead of stripping non-qspice dialects`);
  }
}

// 3. Single source of truth for NATIVE_CAPABILITIES
const mcpToolsPath = path.join(ROOT, 'src', 'mcp', 'tools.ts');
if (existsSync(mcpToolsPath)) {
  const toolsSrc = readFileSync(mcpToolsPath, 'utf8');
  if (!toolsSrc.includes('NATIVE_CAPABILITIES')) {
    issues.push('[capabilities] src/mcp/tools.ts must consume NATIVE_CAPABILITIES from core/native/analyze.ts');
  }
}

// 4. MCP exposed tool surface <= 5
const regSrc = readFileSync(path.join(ROOT, 'src', 'mcp', 'registry.ts'), 'utf8');
const coreMatch = /CORE_TOOL_NAMES\s*=\s*\[([^\]]+)\]/.exec(regSrc);
if (coreMatch) {
  const coreCount = coreMatch[1].split(',').map((s) => s.trim()).filter(Boolean).length;
  if (coreCount + 1 > 5) {
    issues.push(`[mcp-surface] exposed MCP tools (${coreCount + 1}) exceed hard cap 5`);
  }
}

if (issues.length > 0) {
  console.error(`\n❌ regression-guard found ${issues.length} violation(s):`);
  for (const issue of issues) console.error(`  - ${issue}`);
  process.exit(1);
}

console.log(`✅ regression-guard passed (${tsFiles.length} TS files, core invariants clean)`);
