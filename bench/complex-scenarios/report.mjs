#!/usr/bin/env node
/**
 * Render `report.md` from `results.json` (complex scenarios, task-44).
 *
 * Every number in report.md is computed here from results.json; never edit the
 * report or results by hand. The showcase page should consume results.json
 * directly (capabilityMatrix + nativeCapabilities + results).
 *
 * Usage: node bench/complex-scenarios/report.mjs [--results=results.json] [--out=report.md]
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const HERE = import.meta.dirname;
const args = process.argv.slice(2);
const flags = new Map(
  args
    .filter((arg) => arg.startsWith('--'))
    .map((arg) => {
      const [key, value] = arg.slice(2).split('=');
      return [key, value ?? 'true'];
    }),
);
const RESULTS = path.resolve(HERE, flags.get('results') ?? 'results.json');
const OUT = path.resolve(HERE, flags.get('out') ?? 'report.md');
const data = JSON.parse(await readFile(RESULTS, 'utf8'));

const CATEGORY_LABEL = {
  switching: '开关电源瞬态',
  stability: 'Bode / 稳定性 / 相位裕度',
  fft: 'FFT / 频谱',
  fra: '时域 FRA',
  oscillator: '振荡器',
  'pa88-composite': 'PA88 类复合运放',
};
const STATUS_LABEL = { trusted: '可信（本次实测范围内）', untrusted: '不可信', unusable: '不可用' };
const STATUS_ICON = { trusted: '✅ 可信', untrusted: '⚠️ 不可信', unusable: '⛔ 不可用' };
const fmt = (value, digits = 5) => {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs !== 0 && (abs < 1e-3 || abs >= 1e5)) return value.toExponential(3);
  return value.toFixed(digits);
};
const pct = (value) => (value === null || value === undefined || !Number.isFinite(value) ? '—' : `${(value * 100).toFixed(3)}%`);
const escapeCell = (value) => String(value ?? '').replace(/\|/g, '\\|');

const lines = [];
const push = (line = '') => lines.push(line);
push('<!-- generated from results.json by report.mjs — do not edit numbers by hand -->');
push('');
push('# 复杂场景对照：native 在真实模拟/电源场景是否可信（LTspice / ngspice 参考）');
push('');
push(`数据源：\`bench/complex-scenarios/results.json\`（${data.generatedAt}）+ \`bench/complex-scenarios/report.mjs\` 生成。**所有数字来自 results.json；页面应直接消费 results.json，禁止手改。**`);
push('');
push(`环境：${data.environment.os} · Node ${data.environment.node} · ${data.environment.cpu}；LTspice ${data.environment.versions.ltspice} / ngspice ${data.environment.versions.ngspice} / native ${data.environment.versions.native}。TINA 不参与（${data.environment.tina.reason}）。`);
push('');
push(`数据基线：${data.environment.baseline ?? '—'}。**与 task-44 首版相比，本版已包含 native .ic/.nodeset 实现——振荡器场景由"恒 0/不可信"变为"可信"。**`);
push('');
push('> 结论只在本机、本版本、这些简化电路与模型下成立，不可外推。native 的失败/错误原文全部保留在 results.json（`results[].variants[].runs`、`probes`）。');
push('');

// ---------------- summary ----------------
const statuses = data.capabilityMatrix.reduce((acc, row) => {
  acc[row.nativeStatus] = (acc[row.nativeStatus] ?? 0) + 1;
  return acc;
}, {});
push('## 0. 结论摘要（能力矩阵）');
push('');
push(`本次共 ${data.capabilityMatrix.length} 个复杂场景：**可信 ${statuses.trusted ?? 0} / 不可信 ${statuses.untrusted ?? 0} / 不可用 ${statuses.unusable ?? 0}**。`);
push('');
push('| 场景 | 类别 | external 参考 | native 最终结论 | 实测最差偏差 | native 失败/原因摘要 |');
push('|---|---|---|---|---|---|');
for (const row of data.capabilityMatrix) {
  push(
    `| \`${row.case}\` | ${CATEGORY_LABEL[row.category] ?? row.category} | ${row.externalReferenceOk ? 'LTspice(+ngspice)' : '缺失'} | ${STATUS_ICON[row.nativeStatus] ?? row.nativeStatus} | ${pct(row.maxNativeDeviation)} | ${escapeCell(String(row.nativeError ?? row.nativeReason ?? '').slice(0, 160))} |`,
  );
}
push('');
push('**状态判定规则**：`最终结论 = 实测最差偏差判定 与 文档化能力边界 中较差的一档`（trusted < untrusted < unusable）。即"简化电路里碰巧接近"不能把本质缺失的能力升级为可信；每个 case 的 `measuredStatus` 与 `expectationStatus` 都保存在 results.json 中可对照。');
push('');

// ---------------- worst gaps ----------------
const severityRank = { unusable: 0, untrusted: 1, trusted: 2 };
const worst = data.capabilityMatrix
  .filter((row) => Number.isFinite(row.maxNativeDeviation) || row.nativeStatus !== 'trusted')
  .sort((a, b) => {
    const rank = (severityRank[a.nativeStatus] ?? 3) - (severityRank[b.nativeStatus] ?? 3);
    if (rank !== 0) return rank;
    return (b.maxNativeDeviation ?? -1) - (a.maxNativeDeviation ?? -1);
  })
  .slice(0, 6);
push('## 1. 最严重差距（不可用/不可信优先，其次按实测偏差）');
push('');
push('| 场景 | 最差偏差 | 结论 | 说明 |');
push('|---|---|---|---|');
for (const row of worst) {
  push(`| \`${row.case}\` | ${pct(row.maxNativeDeviation)} | ${STATUS_ICON[row.nativeStatus]} | ${escapeCell(String(row.nativeReason ?? '').slice(0, 170))} |`);
}
push('');
const failures = data.capabilityMatrix.filter((row) => row.nativeError);
if (failures.length > 0) {
  push('**native 直接失败/拒绝的场景（原始错误）**：');
  push('');
  for (const row of failures) push(`- \`${row.case}\`：\`${String(row.nativeError).replace(/\n/g, ' ').slice(0, 240)}\``);
  push('');
}

// ---------------- native capability facts ----------------
push('## 2. native 能力事实（feature-level，页面可直接渲染）');
push('');
push('| 能力 | native 支持 | 证据 |');
push('|---|---|---|');
for (const fact of data.nativeCapabilities ?? []) {
  push(`| ${escapeCell(fact.feature)} | ${fact.supported ? '✅' : '❌'} | ${escapeCell(String(fact.evidence).replace(/\n/g, ' ').slice(0, 220))} |`);
}
push('');

// ---------------- per category ----------------
for (const [category, label] of Object.entries(CATEGORY_LABEL)) {
  const cases = data.results.filter((entry) => entry.category === category);
  if (cases.length === 0) continue;
  push(`## 3.${Object.keys(CATEGORY_LABEL).indexOf(category) + 1} ${label}`);
  push('');
  for (const result of cases) {
    push(`### \`${result.case}\` — ${result.title}`);
    push('');
    push(`结论：**${STATUS_ICON[result.native.status] ?? result.native.status}**（实测状态 ${result.native.measuredStatus}，能力预期 ${result.native.expectation?.status ?? 'n/a'}；${result.native.reason}）`);
    push('');
    if (result.comparisons.length > 0) {
      push('| 指标 | 单位 | 参考值 | LTspice | ngspice | native | ngspice 偏差 | native 偏差 |');
      push('|---|---|---|---|---|---|---|---|');
      for (const row of result.comparisons) {
        push(
          `| ${row.metric} | ${row.unit ?? '—'} | ${fmt(row.referenceValue)} | ${fmt(row.values.ltspice)} | ${fmt(row.values.ngspice)} | ${fmt(row.values.native)} | ${pct(row.deviation.ngspice)} | ${pct(row.deviation.native)} |`,
        );
      }
      push('');
      push(`参考来源：${result.comparisons[0]?.referenceSource ?? '—'}；external 之间最大偏差 = ${pct(result.native.externalAgreementMax)}。`);
      push('');
    }
    if (result.native.error) {
      push('native 原始错误：');
      push('');
      push('```');
      push(String(result.native.error).slice(0, 1200));
      push('```');
      push('');
    }
    if (result.native.warnings?.length > 0) {
      push('native 警告：');
      push('');
      for (const warning of result.native.warnings.slice(0, 5)) push(`- \`${warning}\``);
      push('');
    }
    const externalWarnings = result.variants
      .flatMap((variant) => Object.values(variant.runs))
      .flatMap((run) => run.warnings ?? [])
      .filter(Boolean);
    if (externalWarnings.length > 0) {
      push('外部求解器警告（去重前 3 条）：');
      push('');
      for (const warning of externalWarnings.slice(0, 3)) push(`- \`${warning}\``);
      push('');
    }
  }
}

// ---------------- probes ----------------
if ((data.probes ?? []).length > 0) {
  push('## 4. 工具能力探针（.four 等）');
  push('');
  for (const probe of data.probes) {
    push(`### \`${probe.id}\` — ${probe.title}`);
    push('');
    push(`注入指令：\`${probe.directive}\``);
    push('');
    push('| 求解器 | 执行结果 | 证据 |');
    push('|---|---|---|');
    for (const [solver, run] of Object.entries(probe.runs)) {
      const evidence = run.error ? `错误：${run.error}` : (run.logFourierExcerpt ?? []).slice(0, 3).join(' / ') || 'ok';
      push(`| ${solver} | ${run.ok ? 'ok' : 'FAIL'} | ${escapeCell(evidence).slice(0, 240)} |`);
    }
    push('');
  }
}

// ---------------- methods / limits ----------------
push('## 5. 方法与判定');
push('');
push('- 每个场景同一份网表喂给 LTspice（`-Run -b`）与 ngspice（`ngspice_con -b`）作为外部参考，native 用 dist 原生引擎（进程内）运行；所有运行 headless。');
push('- 分析：AC 环路增益用串联注入 `T=-v(fb)/v(n_inv)`（DC 增益/交越频率/相位裕度/增益裕度）；时域 FFT 与 FRA 用同一套后处理（Hann+DFT / 正交锁相）对所有求解器的波形计算——**native 本身没有 FFT/.four/FRA 功能，报告中的"native FFT/FRA"都是对 native 瞬态波形的后处理结果**。');
push('- 状态判定：`measuredStatus` 由实测最差相对偏差对照 case 阈值得到；`status = max(measuredStatus, expectationStatus)`，能力预期来自本轮已确认的 native 边界（非线性 AC、FFT/.four、FRA、器件电荷模型；.ic/.nodeset 自 release/v0.12.0 起已支持）。');
push('- 外部参考本身也有模型差异：LTspice/ngspice 的器件默认参数不完全相同，报告单列 `externalAgreementMax`（本次全部 < 1.2%）；参考不是"真值"。');
push('');
push('复现命令：');
push('');
push('```bash');
push('cd _wt/complex && npm ci && npm run build');
push('node bench/complex-scenarios/run.mjs      # 生成 results.json（headless，约 1 分钟）');
push('node bench/complex-scenarios/report.mjs   # 从 results.json 生成 report.md');
push('```');
push('');

push('## 6. 限制（必读）');
push('');
for (const limitation of data.limitations ?? []) push(`- ${limitation}`);
push('- 本轮的开关电源/FFT 电路刻意使用**没有 Cj/Cgs 默认电荷参数**的简化器件模型（二极管/ MOS 默认无结电容），因此 native 在 buck 理想开关节点上能几乎完全匹配；这恰好说明差距来自**器件电荷模型缺失**而不是数值实现——真实电源（含 Coss/Cj/驱动电荷）不能用本轮"接近"的结果外推。');
push('- PA88 是本机找不到厂商 SPICE 模型（Everything 搜索仅命中本 benchmark 产物）后用两极点复合运放宏模型近似；`pa88_*` 场景验证的是"线性复合运放宏模型"而非真实 PA88 器件。');
push('- 振荡器仅验证 `.ic` 起振路径；native 没有噪声源，即使不依赖 `.ic` 的自激振荡也需要外部扰动，本轮未覆盖。');
push('- 报告与页面数字以 results.json 为准；不要手改 report.md。');
push('');

push('## 7. 数据文件');
push('');
push('| 文件 | 内容 |');
push('|---|---|');
push('| `bench/complex-scenarios/results.json` | 原始数据：environment、solvers、cases、results（含每个 variant 的 native/外部错误与警告原文）、capabilityMatrix、nativeCapabilities、probes、limitations |');
push('| `bench/complex-scenarios/circuits/*.cir` | 全部场景网表（FRA 的激励频率由脚本按变体替换） |');
push('| `bench/complex-scenarios/cases.json` | 场景元数据：类别、分析器、参考公式、阈值、native 能力预期 |');
push('| `bench/complex-scenarios/run.mjs` / `report.mjs` | 数据与报告生成脚本（唯一来源） |');
push('| `bench/complex-scenarios/README.md` | 使用说明与 schema 摘要 |');

await writeFile(OUT, `${lines.join('\n')}\n`, 'utf8');
console.log(`wrote ${OUT}`);
