#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
/**
 * docs-consistency.mjs —— 文档-代码一致性检查
 *
 * 检查项：
 *  1. README 提到的 CLI 命令都真实存在
 *  2. CLI 实际有的命令都在 README 里有说明
 *  3. 文档里引用的文件路径都存在
 *  4. 文档里引用的 npm script 都存在
 *
 * 用法: node scripts/docs-consistency.mjs
 * 退出码: 0 一致 / 1 发现不一致
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const issues = [];

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8');
}

// ---- 1. CLI 命令清单（从实际 CLI 拿）----
let cliCommands = [];
try {
  const help = execFileSync('npx', ['tsx', 'src/cli/index.ts', '--help'], {
    cwd: ROOT, encoding: 'utf8', shell: true, timeout: 60_000,
  });
  cliCommands = [...help.matchAll(/^ {2}([a-z][a-z-]+)/gm)].map((m) => m[1]).filter((c) => c !== 'help');
} catch (e) {
  issues.push(`无法获取 CLI 命令清单: ${e.message}`);
}

// ---- 2. README 里提到的命令 ----
const readme = read('README.md');
const mentioned = [...new Set([...readme.matchAll(/spicehappy -- ([a-z-]+)/g)].map((m) => m[1]))];

for (const cmd of mentioned) {
  if (!cliCommands.includes(cmd)) {
    issues.push(`README 提到 'spicehappy -- ${cmd}'，但 CLI 里没有这个命令`);
  }
}
for (const cmd of cliCommands) {
  if (!mentioned.includes(cmd)) {
    issues.push(`CLI 有命令 '${cmd}'，但 README 里没提到`);
  }
}

// ---- 3. 文档里引用的相对路径 ----
const docs = [
  'README.md', 'HANDOVER.md', 'docs/README.md', 'docs/DEVELOPMENT.md',
  'docs/architecture.md', 'docs/measurement-playbook.md',
  'docs/patches-and-convergence.md', 'docs/tina-research.md', 'docs/tina-automation.md',
  'docs/tsc-static-design.md', 'docs/tsc-static-plan.md', 'docs/tsc-static-history.md',
];
for (const doc of docs) {
  if (!existsSync(path.join(ROOT, doc))) {
    issues.push(`文档不存在: ${doc}`);
    continue;
  }
  const text = read(doc);
  const docDir = path.dirname(path.join(ROOT, doc));
  // markdown 链接里的相对路径（跳过 http/https 与锚点）
  for (const m of text.matchAll(/\]\((?!https?:|#)([^)#]+)\)/g)) {
    const target = m[1].trim();
    if (target.includes('<') || target.includes('*')) continue; // 占位符
    const resolved = path.resolve(docDir, target);
    if (!existsSync(resolved)) {
      issues.push(`${doc}: 链接指向不存在的路径 '${target}'`);
    }
  }
}

// ---- 4. 文档里提到的 npm script ----
const pkg = JSON.parse(read('package.json'));
const scripts = Object.keys(pkg.scripts ?? {});
for (const m of readme.matchAll(/npm run ([a-z:]+)/g)) {
  const s = m[1];
  if (!scripts.includes(s)) issues.push(`README 提到 'npm run ${s}'，但 package.json 里没有`);
}
for (const m of readme.matchAll(/npm (test|install)\b/g)) {
  const s = m[1];
  if (s === 'test' && !scripts.includes('test')) issues.push(`README 提到 'npm test'，但 package.json 里没有 test script`);
}

// ---- 5. 文档声明的测试数量 vs 实际（松检查）----
const testFiles = readdirSync(path.join(ROOT, 'tests')).filter((f) => f.endsWith('.test.ts'));
for (const doc of ['HANDOVER.md', 'docs/DEVELOPMENT.md']) {
  const text = read(doc);
  const m = /(\d+)\s*(?:个)?测试/.exec(text);
  if (m) {
    // 只提示，不作为失败（实际数量需跑测试）
    console.log(`[i] ${doc} 声明 "${m[1]} 个测试"（当前 tests/*.test.ts 文件数 ${testFiles.length}）`);
  }
}

// ---- 6. 原生引擎能力矩阵与 docs/native-engine.md 自动对账 ----
try {
  const netlistSrc = read('src/core/native/netlist.ts');
  const analyzeSrc = read('src/core/native/analyze.ts');
  const nativeDoc = read('docs/native-engine.md');
  const mBlock = /NATIVE_SUPPORTED_MODEL_PARAMS[\s\S]*?=\s*\{([\s\S]*?)\};/.exec(netlistSrc);
  if (!mBlock) {
    issues.push('src/core/native/netlist.ts 未找到 NATIVE_SUPPORTED_MODEL_PARAMS 定义');
  } else {
    const families = new Map();
    for (const fm of mBlock[1].matchAll(/^\s*([a-z]+):\s*\[([^\]]*)\]/gm)) {
      const fam = fm[1].toLowerCase();
      const params = [...fm[2].matchAll(/['"]([^'"]+)['"]/g)].map((p) => p[1].toLowerCase());
      families.set(fam, params);
    }
    if (families.size === 0) {
      issues.push('src/core/native/netlist.ts NATIVE_SUPPORTED_MODEL_PARAMS 解析为空');
    }
    const sec13After = nativeDoc.split('### 1.3')[1] ?? '';
    const sec13 = sec13After.split(/\r?\n###?\s+/)[0] ?? '';
    const rowFor = (prefixRe) => {
      for (const line of sec13.split(/\r?\n/)) {
        if (prefixRe.test(line)) return line.toLowerCase();
      }
      return '';
    };
    const rowChecks = [
      { fam: 'd', row: rowFor(/^\|\s*D（/), keys: ['is', 'n', 'bv', 'ibv', 'rs', 'cjo', 'vj', 'm', 'tt', 'fc', 'tnom', 'xti', 'eg'] },
      { fam: 'q', row: rowFor(/^\|\s*Q（/), keys: ['is', 'bf', 'br', 'vaf', 'var', 'ikf', 'ikr', 'rb', 'rc', 're', 'cje', 'cjc', 'tf', 'tr', 'tnom'] },
      { fam: 'm', row: rowFor(/^\|\s*M（/), keys: ['vto', 'kp', 'lambda', 'gamma', 'phi', 'tox', 'cgso', 'cgdo', 'cbd', 'cbs', 'tnom'] },
      { fam: 'j', row: rowFor(/^\|\s*J\s*\/\s*Z（/), keys: families.get('j') ?? [] },
      { fam: 'z', row: rowFor(/^\|\s*J\s*\/\s*Z（/), keys: families.get('z') ?? [] },
    ];
    for (const { fam, row, keys } of rowChecks) {
      if (!row) {
        issues.push(`docs/native-engine.md §1.3 缺少 ${fam.toUpperCase()} 模型家族说明行`);
        continue;
      }
      const codeParams = new Set(families.get(fam) ?? []);
      if (codeParams.size === 0) {
        issues.push(`src/core/native/netlist.ts NATIVE_SUPPORTED_MODEL_PARAMS.${fam} 为空或未解析到参数`);
        continue;
      }
      for (const k of keys) {
        if (codeParams.has(k) && !new RegExp(`\\b${k}\\b`, 'i').test(row)) {
          issues.push(`docs/native-engine.md §1.3 的 ${fam.toUpperCase()} 行未记录已支持参数 '${k}'`);
        }
      }
    }
    if ((families.get('j') ?? []).includes('cgs') && /unsupported:\s*\[[\s\S]*?jfet\/mesfet/i.test(analyzeSrc)) {
      issues.push('src/core/native/analyze.ts NATIVE_CAPABILITIES.unsupported 仍错误声称 JFET/MESFET 未实现');
    }
    const knownIssuesDoc = read('docs/known-issues.md');
    if ((families.get('q') ?? []).includes('ikf') && /KI-9[\s\S]*?BJT `IKF`[\s\S]*?未建模/i.test(knownIssuesDoc)) {
      issues.push('docs/known-issues.md KI-9 仍错误声称 BJT IKF 未建模（源码已支持）');
    }
    if (/KI-8[\s\S]*?超出原生 MNA 子集/.test(knownIssuesDoc)) {
      issues.push('docs/known-issues.md KI-8 仍错误声称 S/W/TABLE/IF/LIMIT 超出原生 MNA 子集');
    }
    if (/\.ic`?\s*只支持\s*`?v\(node\)`?\/`?i\(Lname\)`?\s*且必须配\s*UIC/.test(nativeDoc)) {
      issues.push('docs/native-engine.md §7 仍错误声称 .ic v(node) 必须配 UIC（仅 i(L) 需要 UIC）');
    }
    if (/\.step`?\s*仅支持[^。\n]*与\s*`?TEMP`?\s*扫描/.test(nativeDoc)) {
      issues.push('docs/native-engine.md §7 仍错误声称 .step 支持 TEMP 扫描（温度扫描为 .dc TEMP）');
    }
  }
} catch (e) {
  issues.push(`原生引擎能力矩阵对账失败: ${e.message}`);
}

// ---- 输出 ----
console.log(`\nCLI 命令: ${cliCommands.length} 个 | README 提到: ${mentioned.length} 个 | 检查文档: ${docs.length} 份`);
if (issues.length === 0) {
  console.log('\n✅ 文档与代码一致');
  process.exit(0);
}
console.log(`\n❌ 发现 ${issues.length} 处不一致：`);
for (const i of issues) console.log(`  - ${i}`);
process.exit(1);
