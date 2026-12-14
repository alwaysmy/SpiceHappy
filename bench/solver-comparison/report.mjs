#!/usr/bin/env node
/**
 * Render `report.md` from `results.json` (single source of truth).
 *
 * Every number in report.md is computed here from results.json; the report is
 * never edited by hand. Run after `node bench/solver-comparison/run.mjs`.
 *
 * Usage: node bench/solver-comparison/report.mjs [--results=results.json]
 *        [--out=report.md]
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commonSpeedRows, summarizeSpeed, timingStats } from './timing.mjs';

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
const SOLVERS = ['ltspice', 'ngspice', 'native', 'tina'];
const SOLVER_LABEL = { ltspice: 'LTspice', ngspice: 'ngspice', native: 'native', tina: 'TINA' };

const data = JSON.parse(await readFile(RESULTS, 'utf8'));

const fmt = (value, digits = 4) => {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs !== 0 && (abs < 1e-3 || abs >= 1e5)) return value.toExponential(2);
  return value.toFixed(digits);
};
const fmtMs = (value) => (value === null || value === undefined ? '—' : Number(value).toFixed(1));
const pct = (value) => (value === null || value === undefined ? '—' : `${(value * 100).toFixed(2)}%`);
const median = (values) => timingStats(values).medianMs;

function statsFor(solver, rows) {
  const values = rows.map((row) => row.relError?.[solver]).filter((value) => Number.isFinite(value));
  if (values.length === 0) return { count: 0, median: null, max: null, worst: null };
  let worst = null;
  for (const row of rows) {
    const value = row.relError?.[solver];
    if (Number.isFinite(value) && (worst === null || value > worst.relError)) {
      worst = { circuit: row.circuit, metric: row.metric, relError: value, values: row.values, referenceValue: row.referenceValue };
    }
  }
  return { count: values.length, median: median(values), max: Math.max(...values), worst };
}

const accuracyRows = data.accuracy ?? [];
const speedRows = summarizeSpeed(data);
const commonSpeeds = commonSpeedRows(speedRows, SOLVERS.filter((solver) => data.solvers?.[solver]?.available === true));
const convergenceRows = data.convergence ?? [];
const repeatabilityRows = data.repeatability ?? [];
const sweeps = data.sweeps ?? [];
const circuits = data.circuits ?? [];

const summary = {};
for (const solver of SOLVERS) {
  const accuracy = statsFor(solver, accuracyRows);
  const speed = commonSpeeds.filter((row) => row.solver === solver);
  const convergence = convergenceRows.filter((row) => row.solver === solver);
  const repeatability = repeatabilityRows.filter((row) => row.solver === solver && Number.isFinite(row.maxRelDiff));
  summary[solver] = {
    accuracy,
    speedMedian: median(speed.map((row) => row.medianMs)),
    speedCircuits: speed.length,
    convergenceOk: convergence.filter((row) => row.ok).length,
    convergenceTotal: convergence.length,
    warnings: convergence.reduce((sum, row) => sum + (row.warnings ?? 0), 0),
    repeatabilityMax: repeatability.length ? Math.max(...repeatability.map((row) => row.maxRelDiff)) : null,
  };
}

const lines = [];
const push = (line = '') => lines.push(line);

push('<!-- generated from results.json by report.mjs — do not edit numbers by hand -->');
push('');
push('# SpiceHappy 求解器量化对比（LTspice / ngspice / native / TINA）');
push('');
push(`数据源：\`bench/solver-comparison/results.json\`（原始样本，${data.generatedAt}）+ \`bench/solver-comparison/report.mjs\` 生成。**页面/报告中的所有数字都来自 results.json，禁止手改。**`);
push('');
push('## 0. 结论摘要');
push('');
push('| 求解器 | 可用 | 版本 | 准确度（中位相对误差） | 准确度（最大相对误差） | 共同成功中位耗时（电路数） | 收敛成功 | 警告 | 可重复性（最大相对差） |');
push('|---|---|---|---|---|---|---|---|---|');
for (const solver of SOLVERS) {
  const info = data.solvers?.[solver] ?? {};
  const s = summary[solver];
  push(
    `| ${SOLVER_LABEL[solver]} | ${info.available ? '✅' : '❌'} | ${info.version ?? '—'} | ${pct(s.accuracy.median)} | ${pct(s.accuracy.max)} | ${info.available && s.speedMedian !== null ? `${fmtMs(s.speedMedian)} ms（${s.speedCircuits}）` : '—'} | ${s.convergenceTotal ? `${s.convergenceOk}/${s.convergenceTotal}` : '—'} | ${s.warnings} | ${s.repeatabilityMax === null ? '—' : fmt(s.repeatabilityMax)} |`,
  );
}
push('');
push(`环境：${data.environment?.os} · Node ${data.environment?.node} · ${data.environment?.cpu}。同一台机器；外部求解器含启动与 raw 解析，native 在进程内。摘要只对所有参测引擎都完成全部尝试的共同电路计算。`);
push(data.environment?.nativePrimaryTimingIncludesNetlistParse === true
  ? '本次 native 进程内主计时包含网表解析；独立 engine 行不包含解析。'
  : '入库数据为历史快照：旧 native 主计时通常复用预解析网表；不可当作当前版本 CLI 端到端计时。');
push('');
push(`> 本报告结论**只在本机、本版本（LTspice ${data.solvers?.ltspice?.version ?? '?'} / ngspice ${data.solvers?.ngspice?.version ?? '?'} / SpiceHappy ${data.solvers?.native?.version ?? '?'}）**成立，不可外推到其他硬件/版本。`);
push('');

// ---------------- negative / non-dominant conclusions ----------------
push('## 1. 负面 / 不占优结论（必须如实呈现）');
push('');
const negative = [];
for (const solver of ['ltspice', 'ngspice', 'native']) {
  const s = summary[solver];
  if (!data.solvers?.[solver]?.available) {
    negative.push(`**${SOLVER_LABEL[solver]} 不可用**：${data.solvers?.[solver]?.reason ?? '未检测到'}。`);
    continue;
  }
  if (s.accuracy.worst && s.accuracy.worst.relError > 0.01) {
    negative.push(
      `**${SOLVER_LABEL[solver]} 最大准确度偏差**：\`${s.accuracy.worst.circuit}.${s.accuracy.worst.metric}\` 相对误差 ${pct(s.accuracy.worst.relError)}（测得 ${fmt(s.accuracy.worst.values?.[solver])}，参考 ${fmt(s.accuracy.worst.referenceValue)}）。`,
    );
  }
  const failures = convergenceRows.filter((row) => row.solver === solver && !row.ok);
  if (failures.length > 0) {
    negative.push(
      `**${SOLVER_LABEL[solver]} 收敛失败**：${failures.map((row) => `\`${row.circuit}/${row.analysis}\``).join('、')}（共 ${failures.length} 个电路×分析失败，失败样本保留在 results.json 的 convergence/rawRuns 中）。`,
    );
  }
  const warningRows = convergenceRows.filter((row) => row.solver === solver && row.warnings > 0);
  if (warningRows.length > 0) {
    negative.push(`**${SOLVER_LABEL[solver]} 收敛警告**：${warningRows.map((row) => `\`${row.circuit}\`(${row.warnings})`).join('、')}。`);
  }
  if (s.repeatabilityMax !== null && s.repeatabilityMax > 1e-6) {
    negative.push(`**${SOLVER_LABEL[solver]} 重复性不是位级**：重复 3 次最大相对差 ${fmt(s.repeatabilityMax)}。`);
  }
}
// native vs ngspice: accuracy worse and speed slower cases
const nativeVsNgspiceAccuracy = [];
const nativeSlower = [];
for (const circuit of circuits) {
  const rows = accuracyRows.filter((row) => row.circuit === circuit.id);
  const worstNative = Math.max(...rows.map((row) => row.relError?.native ?? -1));
  const worstNgspice = Math.max(...rows.map((row) => row.relError?.ngspice ?? -1));
  if (worstNgspice >= 0 && worstNative > 0.005 && worstNative > worstNgspice * 5) {
    nativeVsNgspiceAccuracy.push(`\`${circuit.id}\`（native ${pct(worstNative)} vs ngspice ${pct(worstNgspice)}）`);
  }
  const speedFor = (solver) => speedRows.find((row) => row.circuit === circuit.id && row.solver === solver && row.layer === 'end-to-end')?.medianMs;
  const nativeMs = speedFor('native');
  const ngspiceMs = speedFor('ngspice');
  if (nativeMs !== null && ngspiceMs !== null && nativeMs !== undefined && ngspiceMs !== undefined && nativeMs > ngspiceMs) {
    nativeSlower.push(`\`${circuit.id}\`（native ${fmtMs(nativeMs)} ms vs ngspice ${fmtMs(ngspiceMs)} ms）`);
  }
}
if (nativeVsNgspiceAccuracy.length > 0) {
  negative.push(`**native 准确度明显劣于 ngspice 的电路**（最大相对误差差 5 倍以上且 >0.5%）：${nativeVsNgspiceAccuracy.join('、')}。`);
}
if (nativeSlower.length > 0) {
  negative.push(`**native 端到端比 ngspice 慢的电路**：${nativeSlower.join('、')}。`);
}
if (tinaReason(data)) negative.push(`**TINA 不参与对比**：${tinaReason(data)}。所有 TINA 值为 null，未伪造。`);
if (negative.length === 0) negative.push('本次运行没有记录到失败/警告/明显不占优项。');
for (const item of negative) push(`- ${item}`);
push('');

// ---------------- per-circuit table ----------------
push('## 2. 逐电路结果');
push('');
push('准确度 = 相对参考值的误差（解析解或 LTspice 交叉参考；见 §3）。耗时 = 成功样本的中位数；失败不计时，样本覆盖见末列。');
push('');
push('| 电路 | 类别 | 分析 | 参考 | LTspice 误差(最大) | ngspice 误差(最大) | native 误差(最大) | LTspice ms | ngspice ms | native ms | 收敛 LT/NG/NA |');
push('|---|---|---|---|---|---|---|---|---|---|---|');
for (const circuit of circuits) {
  const rows = accuracyRows.filter((row) => row.circuit === circuit.id);
  const worst = (solver) => {
    const values = rows.map((row) => row.relError?.[solver]).filter((value) => Number.isFinite(value));
    return values.length ? Math.max(...values) : null;
  };
  const speedFor = (solver) => speedRows.find((row) => row.circuit === circuit.id && row.solver === solver && row.layer === 'end-to-end')?.medianMs ?? null;
  const conv = (solver) => {
    const row = convergenceRows.find((entry) => entry.circuit === circuit.id && entry.solver === solver);
    if (!row) return '—';
    return row.ok ? 'ok' : `FAIL ${row.okRuns}/${row.runs}`;
  };
  push(
    `| \`${circuit.id}\` | ${circuit.category} | ${circuit.analysis.join('/')} | ${circuit.reference?.kind ?? '—'} | ${pct(worst('ltspice'))} | ${pct(worst('ngspice'))} | ${pct(worst('native'))} | ${fmtMs(speedFor('ltspice'))} | ${fmtMs(speedFor('ngspice'))} | ${fmtMs(speedFor('native'))} | ${conv('ltspice')}/${conv('ngspice')}/${conv('native')} |`,
  );
}
push('');

// ---------------- accuracy detail ----------------
push('## 3. 参考值与逐指标误差');
push('');
push('线性/运放电路用解析参考（method=analytic）；非线性/开关电路用 LTspice 作为交叉参考（method=cross，LTspice 自身误差记为 0）。`参考`列即 referenceValue。');
push('');
push('| 电路 | 指标 | 方法 | 参考值 | LTspice | ngspice | native | relErr LT | relErr NG | relErr native |');
push('|---|---|---|---|---|---|---|---|---|---|');
for (const row of accuracyRows) {
  push(
    `| \`${row.circuit}\` | ${row.metric} | ${row.method} | ${fmt(row.referenceValue)} | ${fmt(row.values?.ltspice)} | ${fmt(row.values?.ngspice)} | ${fmt(row.values?.native)} | ${pct(row.relError?.ltspice)} | ${pct(row.relError?.ngspice)} | ${pct(row.relError?.native)} |`,
  );
}
push('');

// ---------------- speed ----------------
push('## 4. 速度（含进程启动地板）');
push('');
push('只对成功样本计算中位/最小；外部求解器含进程启动，native 是进程内调用。engine 分层不含网表解析；保留所有失败记录在 rawRuns。');
push('');
if ((data.processFloor ?? []).length > 0) {
  push('| 求解器 | 进程启动地板中位 ms | 最小 ms | 说明 |');
  push('|---|---|---|---|');
  for (const row of data.processFloor) {
    push(`| ${SOLVER_LABEL[row.solver] ?? row.solver} | ${fmtMs(row.medianMs)} | ${fmtMs(row.minMs)} | ${row.includesProcessStart ? '含进程启动' : '进程内（无进程启动）'} |`);
  }
  push('');
}
push('| 电路 | 分析 | 求解器 | 层 | 中位 ms | 最小 ms | 计时样本/尝试 |');
push('|---|---|---|---|---|---|---|');
for (const row of speedRows) {
  push(`| \`${row.circuit}\` | ${row.analysis} | ${SOLVER_LABEL[row.solver] ?? row.solver} | ${row.layer} | ${fmtMs(row.medianMs)} | ${fmtMs(row.minMs)} | ${row.sampleCount}/${row.attempts} |`);
}
push('');

// ---------------- convergence + sweeps ----------------
push('## 5. 收敛性 / 扫描稳定性');
push('');
push('| 电路 | 分析 | 求解器 | 全部样本成功 | 成功/样本 | 警告 | 错误（首个失败样本） |');
push('|---|---|---|---|---|---|---|');
for (const row of convergenceRows) {
  push(
    `| \`${row.circuit}\` | ${row.analysis} | ${SOLVER_LABEL[row.solver] ?? row.solver} | ${row.ok ? '✅' : '❌'} | ${row.okRuns}/${row.runs} | ${row.warnings} | ${row.error ? String(row.error).replace(/\|/g, '\\|').slice(0, 160) : '—'} |`,
  );
}
push('');
if (sweeps.length > 0) {
  push('### 幅度扫描（每点一个独立网表变体，20 点）');
  push('');
  push('| 电路 | 求解器 | 成功点/总点 | 成功率 | 失败样本 |');
  push('|---|---|---|---|---|');
  for (const row of sweeps) {
    const failed = (row.failed ?? []).map((failure) => `${failure.factor}: ${String(failure.error).replace(/\|/g, '\\|').slice(0, 100)}`).join('; ');
    push(`| \`${row.circuit}\` | ${SOLVER_LABEL[row.solver] ?? row.solver} | ${row.okCount}/${row.points} | ${pct(row.successRate)} | ${failed || '—'} |`);
  }
  push('');
} else {
  push('本次运行跳过了幅度扫描（--skip-sweep/--quick）。');
  push('');
}

// ---------------- repeatability ----------------
push('## 6. 可重复性（同输入重复 3 次，指标最大相对差）');
push('');
push('| 电路 | 求解器 | 有效重复次数 | 最大相对差 | 说明 |');
push('|---|---|---|---|---|');
for (const row of repeatabilityRows) {
  push(`| \`${row.circuit}\` | ${SOLVER_LABEL[row.solver] ?? row.solver} | ${row.runs} | ${row.maxRelDiff === null ? '—' : fmt(row.maxRelDiff)} | ${row.note ?? ''} |`);
}
push('');

// ---------------- TINA ----------------
push('## 7. TINA 可用性（如实记录）');
push('');
const tina = data.solvers?.tina ?? {};
push(`- 结论：**TINA ${tina.available ? '可用' : '不可用于本次对比'}**。`);
if (tina.version || tina.exe) push(`- 检测到的 TINA：${tina.version ?? '版本未知'}（\`${tina.exe ?? '未知路径'}\`）。`);
if (tina.reason) push(`- 原因：${tina.reason}`);
if (tina.probe) {
  push(`- 实测探针（exit ${tina.probe.exitCode}）：\`${tina.probe.command}\``);
  if (tina.probe.error) push(`  - 输出：\`${String(tina.probe.error).split(/\r?\n/)[0]}\``);
}
push('- 因此 results.json 中所有 TINA 指标为 `null`，没有构造/伪造任何 TINA 数值。');
push('');

// ---------------- methods & limitations ----------------
push('## 8. 方法与限制');
push('');
push('### 方法');
push('');
push('- 电路：`circuits.json` 定义 15 个电路（线性 5 / 运放 2 / 非线性 6 / 开关 2）；同一份网表文本喂给所有求解器，使用交集语法（显式 `.tran` tstep、内联 `.model`、无求解器专有指令）。');
push('- 外部求解器：LTspice `-Run -b`（headless）、ngspice `ngspice_con -b`（vendored ngspice-46）；native 使用 dist 原生引擎（进程内）。');
push('- 准确度：线性/运放电路对解析解；解析公式在 `run.mjs` 的 `FORMULAS` 中实现并在下表列出。非线性/开关电路以 LTspice 为交叉参考（method=cross），同时保留 ngspice/native 各自的值，便于看三方分散度。');
push('- 速度：每电路每求解器 5 次样本，取中位数/最小值；外部含进程启动，另测最小 `.op` 电路的"进程启动地板"。native 另给出 engine 分层（解析后仅引擎耗时；该层在端到端样本之后单独采样，个别电路 engine > end-to-end 的小幅倒挂属于采样噪声，不代表模型差异）。');
push('- 收敛性：每电路×分析 5 次运行的成功数、警告数量和首个失败错误；另对 3 个代表性电路做 20 点幅度扫描（每点一个独立网表变体）统计成功率。');
push('- 可重复性：同一输入重复 3 次，取所有指标的最大相对差。');
push('- 机器可读数据与报告脚本：`results.json`（原始样本：speed.samples、rawRuns 逐次指标/错误/警告）、`report.mjs`（本文件生成器）。');
push('');
push('解析参考公式（与 `run.mjs` 中 FORMULAS 一致）：');
push('');
push('| 名称 | 公式 | 用途 |');
push('|---|---|---|');
push('| `rc_lowpass_mag` | `1/sqrt(1+(f/fc)^2)` | RC 低通幅频 |');
push('| `rc_lowpass_phase_deg` | `-atan(f/fc)*180/pi` | RC 低通相频 |');
push('| `rc_step_v` | `Vinf*(1-exp(-t/tau))` | RC 阶跃 |');
push('| `rl_step_v` | `Vinf*exp(-t/tau)` | RL 阶跃（v_L） |');
push('| `rlc_R_gain` | `R/sqrt(R^2+(wL-1/(wC))^2)` | RLC 带通幅频 |');
push('| `rlc_f0` | `1/(2*pi*sqrt(L*C))` | RLC 谐振频率 |');
push('| `divider_v` | `Vin*R2/(R1+R2)` | 分压 |');
push('| `inv_gain` | `R2/R1` | 理想反相放大器增益 |');
push('| `sk_lp_mag` | `w0^2/sqrt((w0^2-w^2)^2+(w0*w/Q)^2)` | Sallen-Key 低通 |');
push('');
push('### 限制（必读）');
push('');
for (const limitation of data.limitations ?? []) push(`- ${limitation}`);
push('- TINA 未参与：见 §7；TINA 数值全部为 null。');
push('- 交叉参考不是"真值"：非线性电路用 LTspice 作参考时，LTspice 自身的模型/收敛误差也会计入对比；三方分散度同时给出。');
push('- 历史数据里的瞬态 mean 是各保存样本的算术平均；不同时间网格会改变数值，不能当时间平均真值。');
push('- 结果只在本机/本版本成立：CPU、求解器版本、编译选项、系统负载都会影响速度与收敛；跨机/跨版本不可直接外推。');
push('');

push('## 9. 复现');
push('');
push('```bash');
push('npm ci && npm run build');
push('node bench/solver-comparison/run.mjs            # 全量（5 样本 + 20 点扫描，约数分钟）');
push('node bench/solver-comparison/report.mjs         # 从 results.json 重新生成 report.md');
push('node bench/solver-comparison/run.mjs --quick    # 3 样本、跳过扫描');
push('```');
push('');
push(`原始数据：\`${path.relative(path.resolve(HERE, '..', '..'), RESULTS).replace(/\\/g, '/')}\`（${(data.rawRuns ?? []).length} 条逐次样本记录）。`);

await writeFile(OUT, `${lines.join('\n')}\n`, 'utf8');
console.log(`wrote ${OUT}`);

function tinaReason(doc) {
  const tina = doc.solvers?.tina;
  if (!tina) return 'TINA 信息缺失';
  if (tina.available) return null;
  return tina.reason ?? '不可用（原因未记录）';
}
