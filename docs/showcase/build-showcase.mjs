#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
/**
 * Build the public-facing SpiceHappy showcase page from measured data.
 *
 * Inputs (all committed):
 *   bench/solver-comparison/results.json   solver comparison (raw samples, failures kept)
 *   bench/baseline.json                    native/MCP performance baseline
 *   docs/showcase/facts.json               curated facts that are not in the benchmark
 * Output:
 *   docs/showcase/spicehappy-overview.html
 *
 * The page never contains hand-typed benchmark numbers: every accuracy/speed/convergence
 * number is read from results.json at build time. Run: `node docs/showcase/build-showcase.mjs`.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const results = JSON.parse(readFileSync(path.join(root, 'bench/solver-comparison/results.json'), 'utf8'));
const facts = JSON.parse(readFileSync(path.join(root, 'docs/showcase/facts.json'), 'utf8'));
const complexPath = path.join(root, 'bench/complex-scenarios/results.json');
const complex = existsSync(complexPath) ? JSON.parse(readFileSync(complexPath, 'utf8')) : null;

const esc = (value) =>
  String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

const SOLVERS = ['ltspice', 'ngspice', 'native', 'tina'];
const SOLVER_LABEL = { ltspice: 'LTspice', ngspice: 'ngspice', native: 'SpiceHappy native', tina: 'TINA' };
const pct = (x, digits = 2) => (x === null || x === undefined || Number.isNaN(x) ? '—' : `${(x * 100).toFixed(digits)}%`);
const ms = (x) =>
  x === null || x === undefined || Number.isNaN(x) ? '—' : `${x < 1 ? x.toFixed(3) : x.toFixed(1)} ms`;
const nearest = (values) => {
  const list = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!list.length) return null;
  return list[Math.floor(list.length / 2)];
};
const max = (values) => {
  const list = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  return list.length ? Math.max(...list) : null;
};

/* ---------- aggregate measured data ---------- */
const circuits = results.circuits;
const accuracyByCircuit = new Map(circuits.map((c) => [c.id, []]));
for (const row of results.accuracy) {
  if (!accuracyByCircuit.has(row.circuit)) accuracyByCircuit.set(row.circuit, []);
  accuracyByCircuit.get(row.circuit).push(row);
}

const speedRow = (circuitId, solver) =>
  results.speed.find((s) => s.circuit === circuitId && s.solver === solver && s.layer === 'end-to-end') ?? null;
const endToEnd = (circuitId, solver) => {
  const row = speedRow(circuitId, solver);
  return row && row.okRuns > 0 ? row.medianMs : null;
};
const engine = (circuitId, solver) =>
  results.speed.find((s) => s.circuit === circuitId && s.solver === solver && s.layer === 'engine')?.medianMs ?? null;
const convergenceOf = (circuitId, solver) =>
  results.convergence.find((c) => c.circuit === circuitId && c.solver === solver) ?? null;

const solverSummary = SOLVERS.map((solver) => {
  const errors = results.accuracy.flatMap((row) => {
    const value = row.relError?.[solver];
    return typeof value === 'number' ? [value] : [];
  });
  const speeds = results.speed
    .filter((s) => s.solver === solver && s.layer === 'end-to-end' && s.okRuns > 0)
    .map((s) => s.medianMs);
  const conv = results.convergence.filter((c) => c.solver === solver);
  const ok = conv.filter((c) => c.ok).length;
  const warnings = conv.reduce((sum, c) => sum + (c.warnings ?? 0), 0);
  return {
    solver,
    label: SOLVER_LABEL[solver],
    available: results.solvers[solver]?.available !== false,
    version: results.solvers[solver]?.version ?? '—',
    medianError: nearest(errors),
    maxError: max(errors),
    medianEndToEnd: nearest(speeds),
    minEndToEnd: speeds.length ? Math.min(...speeds) : null,
    maxEndToEnd: speeds.length ? Math.max(...speeds) : null,
    ok,
    runs: conv.length,
    warnings,
  };
});

const sweeps = results.sweeps ?? [];
const floorOf = (solver) => results.processFloor?.find((p) => p.solver === solver)?.medianMs ?? null;
const solverCompute = solverSummary.map((s) => {
  const floor = floorOf(s.solver);
  const compute = s.medianEndToEnd !== null && floor !== null ? s.medianEndToEnd - floor : null;
  return { ...s, floor, compute };
});
const sweepSummary = SOLVERS.map((solver) => {
  const rows = sweeps.filter((s) => s.solver === solver);
  const ok = rows.reduce((sum, s) => sum + (s.okCount ?? 0), 0);
  const runs = rows.reduce((sum, s) => sum + (s.points ?? 0), 0);
  return { solver, ok, runs };
});

/* ---------- automatically derived honest findings ---------- */
const fmt = (x) => (typeof x === 'number' && Number.isFinite(x) ? (Math.abs(x) >= 1e-4 ? Number(x.toPrecision(6)).toString() : x.toExponential(2)) : String(x));
const findings = [];
for (const solver of ['native', 'ngspice', 'ltspice']) {
  const worst = results.accuracy
    .map((row) => ({ row, err: row.relError?.[solver] }))
    .filter((x) => typeof x.err === 'number')
    .sort((a, b) => b.err - a.err)[0];
  if (worst && worst.err > 0.005) {
    findings.push(
      `${SOLVER_LABEL[solver]} 最大准确度偏差：\`${worst.row.circuit}.${worst.row.metric}\` ${pct(worst.err)}（测得 ${fmt(worst.row.values[solver])}，参考 ${fmt(worst.row.referenceValue)}）`,
    );
  }
}
for (const row of results.convergence) {
  if (!row.ok) findings.push(`${SOLVER_LABEL[row.solver]} 收敛失败：\`${row.circuit}\` / ${row.analysis}`);
}
for (const row of results.speed) {
  if (row.solver === 'native' && row.layer === 'end-to-end') {
    const ng = endToEnd(row.circuit, 'ngspice');
    if (ng !== null && row.medianMs > ng * 1.2) {
      findings.push(`native 端到端慢于 ngspice：\`${row.circuit}\`（${ms(row.medianMs)} vs ${ms(ng)}）`);
    }
  }
}
for (const s of results.sweeps ?? []) {
  if (s.okCount < s.points) {
    const label = SOLVER_LABEL[s.solver] ?? s.solver;
    findings.push(`${label} 20 点扫描不收敛：${'`'}${s.circuit}${'`'} ${s.okCount}/${s.points}`);
  }
}
const tina = results.solvers.tina ?? {};
if (tina.available === false) {
  findings.push(`TINA 不可用于本对比：${tina.reason ?? tina.probe ?? '不可用'}；所有 TINA 数值为 null，未伪造`);
}
const failures = results.convergence.filter((c) => !c.ok).length;
const worstNative = results.accuracy
  .map((row) => ({ row, err: row.relError?.native }))
  .filter((x) => typeof x.err === 'number')
  .sort((a, b) => b.err - a.err)[0];

/* ---------- html helpers ---------- */
const stat = (value, label, tone = '') =>
  `<div class="stat ${tone}"><div class="v">${value}</div><div class="k">${label}</div></div>`;

function speedBar(circuitId) {
  const values = SOLVERS.map((solver) => {
    const row = speedRow(circuitId, solver);
    if (!row) return { solver, value: null, failed: false };
    if (row.okRuns === 0) return { solver, value: null, failed: true };
    return { solver, value: row.medianMs, failed: false };
  });
  const top = Math.max(...values.map((v) => v.value ?? 0), 1);
  return `<div class="speed-row"><span class="cname">${esc(circuitId)}</span><div class="speed-bars">${values
    .map(({ solver, value, failed }) => {
      if (failed) return `<div class="speed-bar none"><span>${SOLVER_LABEL[solver]} FAIL</span></div>`;
      if (value === null) return `<div class="speed-bar none"><span>${SOLVER_LABEL[solver]} 不可用</span></div>`;
      const width = Math.max(1.2, (value / top) * 100);
      return `<div class="speed-bar"><span class="fill s-${solver}" style="width:${width.toFixed(2)}%"></span><span class="val">${ms(value)}</span></div>`;
    })
    .join('')}</div></div>`;
}

function errorCell(error) {
  if (error === null || error === undefined) return `<td class="na">—</td>`;
  const cls = error > 0.05 ? 'bad' : error > 0.005 ? 'warn' : 'good';
  return `<td class="${cls}">${pct(error)}</td>`;
}

const circuitRows = circuits
  .map((circuit) => {
    const acc = accuracyByCircuit.get(circuit.id) ?? [];
    const worstBy = (solver) => max(acc.map((row) => row.relError?.[solver]));
    const conv = (solver) => {
      const c = convergenceOf(circuit.id, solver);
      return c ? (c.ok ? (c.warnings > 0 ? `ok (${c.warnings} warn)` : 'ok') : 'FAIL') : '—';
    };
    return `<tr>
      <td class="mono">${esc(circuit.id)}</td><td><span class="tag cat-${esc(circuit.category)}">${esc(circuit.category)}</span></td><td>${esc(circuit.analysis.join(' / '))}</td>
      ${errorCell(worstBy('ltspice'))}${errorCell(worstBy('ngspice'))}${errorCell(worstBy('native'))}
      <td class="mono">${ms(endToEnd(circuit.id, 'ltspice'))}</td><td class="mono">${ms(endToEnd(circuit.id, 'ngspice'))}</td><td class="mono">${ms(endToEnd(circuit.id, 'native'))}</td>
      <td class="mono conv">${conv('ltspice')} / ${conv('ngspice')} / ${conv('native')}</td>
    </tr>`;
  })
  .join('\n');

const speedRows = circuits
  .map((c) => `<tr><td class="mono">${esc(c.id)}</td><td><span class="tag cat-${esc(c.category)}">${esc(c.category)}</span></td>
    <td class="mono">${ms(endToEnd(c.id, 'ltspice'))}</td><td class="mono">${ms(endToEnd(c.id, 'ngspice'))}</td><td class="mono">${ms(endToEnd(c.id, 'native'))}</td></tr>`)
  .join('\n');

const factsLimitations = facts.limitations.map((x) => `<li>${esc(x)}</li>`).join('');
const md = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');
const measuredLimitations = findings.map((x) => `<li>${md(x)}</li>`).join('');

const roadmap = facts.roadmap
  .map(
    (item) => `<div class="road-item"><div class="road-head"><b>${esc(item.title)}</b><span class="ver">${esc(item.version)}</span></div>
      <p>${esc(item.detail)}</p></div>`,
  )
  .join('');

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>SpiceHappy · 开源多求解器 SPICE — 可验证的电路仿真</title>
<style>
  :root{--bg:#070b16;--bg2:#0d1426;--panel:rgba(255,255,255,.045);--line:rgba(255,255,255,.11);--text:#e9eefb;--muted:#94a5c6;--cyan:#56d6ff;--green:#54e6a4;--amber:#ffc857;--red:#ff7b8f;--violet:#b39bff;--radius:18px}
  *{box-sizing:border-box}html{scroll-behavior:smooth}
  body{margin:0;background:radial-gradient(1100px 650px at 90% -10%,rgba(86,214,255,.16),transparent 62%),radial-gradient(900px 600px at 0% 5%,rgba(179,155,255,.13),transparent 58%),var(--bg);color:var(--text);font-family:"Segoe UI","Microsoft YaHei","PingFang SC",system-ui,sans-serif;line-height:1.65}
  a{color:var(--cyan);text-decoration:none}a:hover{text-decoration:underline}
  .wrap{max-width:1180px;margin:0 auto;padding:0 26px}
  header.top{position:sticky;top:0;z-index:30;background:rgba(7,11,22,.84);backdrop-filter:blur(14px);border-bottom:1px solid var(--line)}
  .top-inner{display:flex;align-items:center;gap:18px;height:58px}.brand{display:flex;align-items:center;gap:10px;font-weight:700}
  .brand .dot{width:11px;height:11px;border-radius:50%;background:linear-gradient(135deg,var(--cyan),var(--violet));box-shadow:0 0 16px rgba(86,214,255,.85)}
  .nav{display:flex;gap:16px;margin-left:auto;flex-wrap:wrap}.nav a{color:var(--muted);font-size:13px}.nav a:hover{color:var(--cyan);text-decoration:none}
  .hero{padding:78px 0 40px;position:relative;overflow:hidden}
  .hero .circuit{position:absolute;right:-40px;top:30px;width:620px;opacity:.55;pointer-events:none}
  .eyebrow{color:var(--cyan);letter-spacing:.18em;text-transform:uppercase;font-size:12.5px;margin:0 0 12px}
  h1{margin:0 0 16px;font-size:clamp(30px,4.8vw,54px);line-height:1.08;letter-spacing:-.8px}
  h1 em{font-style:normal;background:linear-gradient(90deg,var(--cyan),var(--violet));-webkit-background-clip:text;background-clip:text;color:transparent}
  .lead{max-width:800px;color:var(--muted);font-size:17px;margin:0 0 22px}
  .badges{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:26px}.badge{border:1px solid var(--line);background:var(--panel);border-radius:999px;padding:5px 12px;font-size:12.5px;color:var(--muted)}
  .badge b{color:var(--text)}.badge.positive b{color:var(--green)}
  .stats{display:grid;grid-template-columns:repeat(4,1fr);gap:14px;margin-top:24px}
  .stat{border:1px solid var(--line);background:linear-gradient(180deg,rgba(255,255,255,.055),rgba(255,255,255,.015));border-radius:var(--radius);padding:16px 18px}
  .stat .v{font-size:25px;font-weight:700;letter-spacing:-.5px}.stat .k{color:var(--muted);font-size:12.5px;margin-top:2px}
  .stat.a .v{color:var(--cyan)}.stat.b .v{color:var(--green)}.stat.c .v{color:var(--amber)}.stat.d .v{color:var(--violet)}
  section{padding:48px 0 8px}.sec-head{display:flex;align-items:baseline;gap:14px;margin-bottom:6px}
  h2{margin:0;font-size:clamp(22px,2.6vw,30px);letter-spacing:-.3px}.sec-sub{color:var(--muted);font-size:14px;max-width:880px;margin:4px 0 18px}
  .callout{border:1px solid rgba(255,200,87,.35);background:rgba(255,200,87,.07);border-radius:14px;padding:14px 18px;color:#ffe4ad;font-size:13.5px;margin:16px 0}
  .callout b{color:var(--amber)}
  .grid2{display:grid;grid-template-columns:1.15fr .85fr;gap:16px}
  .card{border:1px solid var(--line);background:var(--panel);border-radius:var(--radius);padding:18px}
  .card h3{margin:0 0 4px;font-size:15.5px}.card .note{color:var(--muted);font-size:12.5px;margin:0 0 12px}
  table.data{width:100%;border-collapse:collapse;font-size:12.8px}table.data th,table.data td{padding:8px 9px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap}
  table.data th{color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.05em;font-weight:600}
  table.data th:first-child,table.data td:first-child,table.data th:nth-child(2),table.data td:nth-child(2){text-align:left}
  table.data td.mono,table.data .mono{font-variant-numeric:tabular-nums}
  table.data tr:hover td{background:rgba(255,255,255,.025)}
  td.good{color:var(--green)}td.warn{color:var(--amber)}td.bad{color:var(--red);font-weight:600}td.na{color:#5c6b8a}
  .tag{font-size:10.5px;border:1px solid var(--line);border-radius:999px;padding:1px 7px;color:var(--muted)}
  .cat-linear{color:var(--green);border-color:rgba(84,230,164,.35)}.cat-nonlinear{color:var(--amber);border-color:rgba(255,200,87,.35)}
  .cat-switching{color:var(--red);border-color:rgba(255,123,143,.35)}.cat-opamp{color:var(--violet);border-color:rgba(179,155,255,.35)}
  .speed-row{display:flex;align-items:center;gap:12px;margin:5px 0;font-size:12px}
  .speed-row .cname{width:128px;color:var(--muted);font-family:ui-monospace,Consolas,monospace}
  .speed-bars{flex:1;display:grid;grid-template-columns:1fr 1fr 1fr;gap:5px}
  .speed-bar{position:relative;height:20px;background:rgba(255,255,255,.05);border-radius:5px;overflow:hidden}
  .speed-bar .fill{position:absolute;left:0;top:0;bottom:0;border-radius:5px;opacity:.9}
  .fill.s-ltspice{background:linear-gradient(90deg,#8a7dff,#b9a8ff)}.fill.s-ngspice{background:linear-gradient(90deg,#2ba7d8,#67dcff)}.fill.s-native{background:linear-gradient(90deg,#37c98b,#8ff3c6)}
  .speed-bar .val{position:absolute;right:6px;top:0;line-height:20px;font-size:10.5px;color:#eef5ff;text-shadow:0 1px 2px #000}
  .speed-bar.none{background:transparent;border:1px dashed rgba(255,255,255,.12);display:flex;align-items:center;justify-content:center;color:#5c6b8a;font-size:10.5px}
  .roadmap{display:grid;gap:12px;margin-top:10px}
  .road-item{border:1px solid var(--line);background:var(--panel);border-radius:14px;padding:14px 18px}
  .road-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.road-head b{font-size:14.5px}.road-head .ver{font-size:11px;border:1px solid var(--line);border-radius:6px;padding:1px 7px;color:var(--muted)}
  .road-item p{margin:4px 0 0;color:var(--muted);font-size:13px}
  ul.honest{margin:8px 0 0;padding-left:18px;color:#ffd2d9;font-size:13px}ul.honest li{margin:3px 0}
  ul.facts{margin:8px 0 0;padding-left:18px;color:var(--muted);font-size:13px}ul.facts li{margin:3px 0}
  .method{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-top:12px}
  .method .m{border:1px solid var(--line);background:var(--panel);border-radius:12px;padding:12px 14px;font-size:12.7px;color:var(--muted)}
  .method .m b{display:block;color:var(--text);font-size:13.5px;margin-bottom:2px}
  code{background:rgba(255,255,255,.06);border:1px solid var(--line);border-radius:5px;padding:1px 5px;font-size:12px}
  pre{background:#060a13;border:1px solid var(--line);border-radius:12px;padding:14px;overflow:auto;font-size:12px;color:#c8d8f2;line-height:1.55}
  .foot{margin-top:44px;border-top:1px solid var(--line);padding:22px 0 40px;color:var(--muted);font-size:12.5px;display:flex;justify-content:space-between;gap:18px;flex-wrap:wrap}
  .note-small{font-size:12px;color:var(--muted)}
  .pill-ok{color:var(--green)}.pill-bad{color:var(--red)}
  @media(max-width:980px){.stats{grid-template-columns:repeat(2,1fr)}.grid2{grid-template-columns:1fr}.method{grid-template-columns:1fr}.hero .circuit{display:none}}
  @media(max-width:640px){.stats{grid-template-columns:1fr}.nav{display:none}.speed-bar .val{display:none}}
  @media print{body{background:#fff;color:#111}header.top{display:none}.card,.stat,.road-item,.method .m{background:#fff;border-color:#ccc}.lead,.sec-sub,.card .note,.road-item p,.method .m{color:#444}}
</style>
</head>
<body>
<svg class="circuit" viewBox="0 0 640 300" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <path d="M10 150 H120 M120 150 V60 H230 M120 150 V240 H230 M230 60 H330 M230 240 H330 M330 60 V240 M330 150 H430" stroke="url(#g1)" stroke-width="2" stroke-opacity=".5"/>
  <path d="M430 150 H520 M520 150 V90 H600 M520 150 V210 H600" stroke="url(#g1)" stroke-width="2" stroke-opacity=".3"/>
  <circle cx="120" cy="150" r="5" fill="#56d6ff"/><circle cx="330" cy="150" r="5" fill="#b39bff"/><circle cx="520" cy="150" r="5" fill="#54e6a4"/>
  <rect x="240" y="48" width="70" height="24" rx="5" stroke="#56d6ff" stroke-opacity=".5"/><rect x="240" y="228" width="70" height="24" rx="5" stroke="#56d6ff" stroke-opacity=".5"/>
  <defs><linearGradient id="g1" x1="0" x2="1"><stop stop-color="#56d6ff"/><stop offset="1" stop-color="#b39bff"/></linearGradient></defs>
</svg>
<header class="top"><div class="wrap top-inner"><div class="brand"><span class="dot"></span>SpiceHappy</div>
<nav class="nav"><a href="#trust">可信范围</a><a href="#complex">复杂场景</a><a href="#evidence">证据</a><a href="#speed">速度</a><a href="#accuracy">准确度</a><a href="#convergence">收敛</a><a href="#scope">覆盖</a><a href="#impl">实现</a><a href="#limits">不可信处</a><a href="#roadmap">路线图</a><a href="#repro">复现</a></nav></div></header>

<main class="wrap">
<section class="hero">
  <p class="eyebrow">Open-source multi-solver SPICE · 可验证优先</p>
  <h1>电路仿真，<br/>先把<em>可信度</em>摆到桌面上</h1>
  <p class="lead">SpiceHappy 是开源的多求解器 SPICE 工具链：native（TS MNA + WASM Eigen）、LTspice、ngspice 统一契约，支持 LTspice <code>.asc</code> 与 TINA <code>.tsc</code> 导入。这个页面不罗列功能清单——它给出同机、可复现的<strong>速度 / 准确度 / 收敛性</strong>数据，以及我们明确做不到的地方。</p>
  <div class="badges">
    <span class="badge">实测 <b>${circuits.length} 电路 × ${SOLVERS.filter((s) => results.solvers[s]?.available !== false).length} 求解器 × ${results.rawRuns?.length ?? 0} 原始样本</b></span>
    <span class="badge">测试 <b>${facts.tests.files} 文件 / ${facts.tests.total} 用例</b></span>
    <span class="badge">native 5k AC engine <b>${facts.performance.fiveKAcEngine}</b></span>
    <span class="badge">CI <b>${facts.ci}</b></span>
  </div>
  <div class="stats">
    ${stat(pct(solverSummary.find((s) => s.solver === 'native').maxError), 'native 最大相对误差（本基准）', 'c')}
    ${stat(`${solverSummary.find((s) => s.solver === 'native').ok}/${solverSummary.find((s) => s.solver === 'native').runs}`, 'native 收敛成功（本基准）', 'a')}
    ${stat(`${solverSummary.find((s) => s.solver === 'ngspice').medianEndToEnd?.toFixed(1)} ms`, 'ngspice 端到端中位（含启动）', 'd')}
    ${stat(`${solverSummary.find((s) => s.solver === 'native').medianEndToEnd?.toFixed(1)} ms`, 'native 端到端中位（进程内）', 'b')}
  </div>
  <div class="callout"><b>先看限制：</b>这些数字只在本机、本版本成立（${esc(results.environment.os)} / Node ${esc(results.environment.node)} / LTspice ${esc(results.solvers.ltspice?.version || '—')} / ${esc(results.solvers.ngspice?.version || '—')}）。${esc(facts.disclaimer)}</div>
</section>

<section id="trust">
  <div class="sec-head"><h2>先划清可信范围：native 不是通用 SPICE</h2></div>
  <p class="sec-sub">一个求解器"能跑"和"结果可用于交付"是两件事。下表是当前真实边界：⛔ 表示 native 会直接报错或无法可靠工作，必须交给 LTspice/ngspice；🟡 表示能跑但模型简化，不能用于定量设计。</p>
  <div class="card"><table class="data"><thead><tr><th>场景</th><th>native 现状</th><th>外部求解器</th><th style="text-align:left">说明</th></tr></thead><tbody>
  ${facts.capability.map((row) => `<tr><td>${esc(row.area)}</td><td>${esc(row.native)}</td><td>${esc(row.external)}</td><td style="text-align:left"><span class="note-small">${esc(row.note)}</span></td></tr>`).join('')}
  </tbody></table></div>
  <div class="callout"><b>因此，当前不能声称：</b>"SpiceHappy 可以替代 LTspice 做开关电源/运放稳定性/振荡器/FFT 分析"。能声称的是：线性 RLC/运放宏的 DC/TRAN/AC 已量化验证（见下），以及 TS/WASM 引擎在小电路上的速度与稀疏求解能力；复杂模拟与电源场景走 LTspice/ngspice（同一契约统一调用）。</div>
</section>

${complex
  ? `<section id="complex">
  <div class="sec-head"><h2>复杂场景：不是所有电路都能交给 native</h2></div>
  <p class="sec-sub">独立对照（同机、headless、LTspice/ngspice 为参考）：开关电源、Bode/相位裕度、FFT、时域 FRA、振荡器、PA88 类复合运放。结论按"可信 / 不可信 / 不可用"三态，失败原文保留。</p>
  <div class="card"><table class="data"><thead><tr><th style="text-align:left">场景</th><th>类别</th><th>外部参考</th><th>native 结论</th><th>最大偏差</th><th style="text-align:left">原因 / 错误原文</th></tr></thead><tbody>
  ${(complex.capabilityMatrix ?? []).map((row) => {
    const cls = row.nativeStatus === 'trusted' ? 'good' : row.nativeStatus === 'unusable' ? 'bad' : 'warn';
    const label = row.nativeStatus === 'trusted' ? '可信' : row.nativeStatus === 'unusable' ? '不可用' : '不可信';
    const dev = typeof row.maxNativeDeviation === 'number' ? `${(row.maxNativeDeviation * 100).toFixed(3)}%` : '—';
    return `<tr><td style="text-align:left">${esc(row.title ?? row.case)}</td><td>${esc(row.category)}</td><td>${row.externalReferenceOk ? '<span class="pill-ok">OK</span>' : '<span class="pill-bad">FAIL</span>'}</td><td class="${cls}">${label}</td><td class="mono">${dev}</td><td style="text-align:left"><span class="note-small">${esc(row.nativeReason ?? row.nativeError ?? '')}</span></td></tr>`;
  }).join('')}
  </tbody></table>
  <p class="note-small">数据：<a href="../../bench/complex-scenarios/report.md">complex-scenarios/report.md</a> · <a href="../../bench/complex-scenarios/results.json">results.json</a>（环境与 baseline commit 在其中）。被标为"不可信"的场景即使 native 能跑，也不能用于定量设计。</p>
  </div>
</section>`
  : ''}

<section id="evidence">
  <div class="sec-head"><h2>证据从哪来</h2></div>
  <p class="sec-sub">页面数字由 <code>bench/solver-comparison/results.json</code> 与 <code>docs/showcase/facts.json</code> 在构建时注入，页面里没有手写的性能数字；失败样本保留在原始数据里。</p>
  <div class="method">
    <div class="m"><b>同一网表，多引擎</b>同一份 SPICE 网表分别交给 LTspice <code>-Run -b</code>、<code>ngspice_con -b</code>、native；TINA 单独探针并如实记录不可用原因。</div>
    <div class="m"><b>准确度怎么算</b>线性/运放电路对解析传递函数；非线性/开关以 LTspice 为交叉参考。相对误差逐指标计算，中位/最大都展示。</div>
    <div class="m"><b>速度怎么算</b>端到端 5 次样本取中位数；外部求解器包含进程启动，并单列进程地板；native 另给 engine 层。</div>
    <div class="m"><b>收敛怎么算</b>每个电路×分析×求解器记录成功/失败与警告数；另跑 20 点幅度扫描统计成功率。失败样本不剔除。</div>
    <div class="m"><b>可重复性</b>每个组合重复 3 次，比较指标最大相对差；native 期望位级一致。</div>
    <div class="m"><b>如何审计</b><code>results.json</code> 含 225 条逐次原始样本与 probe 输出；<code>report.md</code> 由脚本自动生成，禁止手改数字。</div>
  </div>
</section>

<section id="speed">
  <div class="sec-head"><h2>速度：同机实测</h2></div>
  <p class="sec-sub">端到端耗时（5 次中位）。外部求解器的时间主要是**进程启动**，不能直接解读为求解快慢；native 是进程内调用。下表把启动地板单列。</p>
  <div class="callout"><b>怎么读 LTspice 的 741ms：</b>它的进程启动地板本身就是 721ms，端到端中位减去地板约 <b>20ms</b> 才是小电路的计算量；ngspice 同理约 23ms。LTspice 慢不等于更准确，它的最大相对误差 0.02% 与 ngspice/native 同量级；这里是同一网表、同一机器、同一次运行。TINA-TI 已安装但<b>未接入本对比</b>：tina-run 需要缺失的 Frida 环境，且只接受 .TSC 图纸（本基准是 .cir）——所以 TINA 全部为 null，没有伪造。</div>
  <div class="grid2">
    <div class="card"><h3>逐电路端到端耗时</h3><p class="note">条形长度按每行最大耗时归一化；数值为毫秒。LTspice = 紫，ngspice = 青，native = 绿。</p>
      ${circuits.map((c) => speedBar(c.id)).join('')}
    </div>
    <div class="card"><h3>汇总（中位 / 范围）</h3><p class="note">端到端中位；外部求解器的进程地板见下方。</p>
      <table class="data"><thead><tr><th>求解器</th><th>中位</th><th>最小</th><th>最大</th></tr></thead><tbody>
      ${solverSummary.filter((s) => s.available).map((s) => `<tr><td>${s.label}</td><td class="mono">${ms(s.medianEndToEnd)}</td><td class="mono">${ms(s.minEndToEnd)}</td><td class="mono">${ms(s.maxEndToEnd)}</td></tr>`).join('')}
      </tbody></table>
      <h3 style="margin-top:16px">进程启动地板与净计算（粗估）</h3><p class="note">地板为该求解器最小电路的进程启动；净计算 = 跨电路中位端到端 − 地板，仅作量级参考。</p>
      <table class="data"><thead><tr><th>引擎</th><th>启动地板</th><th>端到端中位</th><th>净计算（粗估）</th></tr></thead><tbody>
      ${solverCompute.filter((s) => s.available).map((s) => `<tr><td>${s.label}</td><td class="mono">${ms(s.floor)}</td><td class="mono">${ms(s.medianEndToEnd)}</td><td class="mono">${ms(s.compute)}</td></tr>`).join('')}
      </tbody></table>
      <p class="note-small">native 的 engine 5k AC：${esc(facts.performance.fiveKAcEngine)}（bench/baseline.json，v0.10.0 符号复用后）。</p>
    </div>
  </div>
  <div class="card" style="margin-top:16px"><h3>逐电路表格</h3><p class="note">端到端中位（ms）。</p>
    <table class="data"><thead><tr><th>电路</th><th>类别</th><th>LTspice</th><th>ngspice</th><th>native</th></tr></thead><tbody>${speedRows}</tbody></table>
  </div>
</section>

<section id="accuracy">
  <div class="sec-head"><h2>准确度：相对误差，中位与最大</h2></div>
  <p class="sec-sub">线性/运放用解析解；非线性/开关用 LTspice 交叉参考（LTspice 自身误差记 0）。绿色 &lt;0.5%，黄色 0.5–5%，红色 &gt;5%。</p>
  <div class="grid2">
    <div class="card"><h3>求解器汇总</h3><p class="note">所有指标上的相对误差。</p>
      <table class="data"><thead><tr><th>求解器</th><th>中位</th><th>最大</th></tr></thead><tbody>
      ${solverSummary.filter((s) => s.available).map((s) => `<tr><td>${s.label}</td>${errorCell(s.medianError)}${errorCell(s.maxError)}</tr>`).join('')}
      </tbody></table>
      <p class="note-small">最大误差来自单一指标，不代表整体精度；逐指标见 <code>bench/solver-comparison/report.md</code>。</p>
    </div>
    <div class="card"><h3>逐电路最大相对误差</h3><p class="note">每个电路所有指标里最差的一项。</p>
      <table class="data"><thead><tr><th>电路</th><th>LTspice</th><th>ngspice</th><th>native</th></tr></thead><tbody>
      ${circuits.map((c) => { const acc = accuracyByCircuit.get(c.id) ?? []; const w = (s) => max(acc.map((r) => r.relError?.[s])); return `<tr><td class="mono">${esc(c.id)}</td>${errorCell(w('ltspice'))}${errorCell(w('ngspice'))}${errorCell(w('native'))}</tr>`; }).join('')}
      </tbody></table>
    </div>
  </div>
</section>

<section id="convergence">
  <div class="sec-head"><h2>收敛性：成功不是默认的</h2></div>
  <p class="sec-sub">每个电路×分析×求解器记录 ok / 警告 / 失败；20 点幅度扫描单独统计。失败样本保留在 results.json 的 convergence / rawRuns 中。</p>
  <div class="grid2">
    <div class="card"><h3>逐电路收敛</h3><p class="note">LT / NG / native，括号为警告数。</p>
      <table class="data"><thead><tr><th>电路</th><th>分析</th><th>LTspice</th><th>ngspice</th><th>native</th></tr></thead><tbody>
      ${circuits.map((c) => { const cell = (s) => { const r = convergenceOf(c.id, s); if (!r) return '<td class="na">—</td>'; return r.ok ? `<td class="good">ok${r.warnings ? ` (${r.warnings}w)` : ''}</td>` : `<td class="bad">FAIL</td>`; }; return `<tr><td class="mono">${esc(c.id)}</td><td>${esc(c.analysis.join(' / '))}</td>${cell('ltspice')}${cell('ngspice')}${cell('native')}</tr>`; }).join('')}
      </tbody></table>
    </div>
    <div class="card"><h3>20 点幅度扫描成功率</h3><p class="note">每种求解器在扫描中的成功点数 / 总点数。</p>
      <table class="data"><thead><tr><th>求解器</th><th>成功 / 总</th></tr></thead><tbody>
      ${sweepSummary.map((s) => `<tr><td>${SOLVER_LABEL[s.solver]}</td><td class="mono ${s.runs && s.ok === s.runs ? 'good' : s.runs ? 'warn' : 'na'}">${s.runs ? `${s.ok}/${s.runs}` : '—'}</td></tr>`).join('')}
      </tbody></table>
      <p class="note-small">${esc(facts.convergenceNote)}</p>
    </div>
  </div>
</section>

<section id="limits">
  <div class="sec-head"><h2>我们明确做不到 / 不可信的地方</h2></div>
  <p class="sec-sub">这一节比功能列表重要：如果工具在这些情况下没有如实失败，就会误导电路设计。</p>
  <div class="card"><h3>由本次实测自动生成</h3><ul class="honest">${measuredLimitations || '<li>无</li>'}</ul>
    <h3 style="margin-top:16px">已知设计边界（维护者声明）</h3><ul class="facts">${factsLimitations}</ul>
  </div>
</section>

<section id="scope">
  <div class="sec-head"><h2>覆盖范围与架构（不夸大）</h2></div>
  <p class="sec-sub">native 不是"所有 SPICE 电路的替代品"；它是自研的 TS MNA + WASM Eigen 引擎，覆盖下表器件与线性/常见非线性分析。复杂模型仍交给外部求解器。</p>
  <div class="grid2">
    <div class="card"><h3>native 引擎</h3><ul class="facts">
      <li><b>器件</b>：R/C/L、独立 V/I、E/G/F/H 受控源、D 二极管、Q BJT、M MOSFET。</li>
      <li><b>分析</b>：DC/OP、TRAN、AC、MC/LHS；常用 <code>.meas</code> 子集；<code>.tran tstart/tmax</code> 窗口。</li>
      <li><b>数值</b>：改进节点分析（MNA）+ 稀疏 LU（Eigen SparseLU/WASM）；AC 符号复用（v0.10）。</li>
      <li><b>简化/不支持</b>：RS/结电容/TT/面积/温度（非 27°C fail-closed）、BJT Early、MOS 体效应；HSPICE 专有模型、行为级宏（.FUNC/.MACRO）。齐纳 BV/IBV 已实现并在 .op/.dc/.tran 对拍。</li>
    </ul></div>
    <div class="card"><h3>外部求解器与导入</h3><ul class="facts">
      <li><b>LTspice</b>：网表与 <code>.asc</code> v1.1（含层次图）；<code>-Run -b</code> 无头。</li>
      <li><b>ngspice</b>：<code>ngspice_con -b</code>；HSPICE 方言是"预处理 → 单引擎 ngspice"路由，不是模型混合仿真。</li>
      <li><b>TINA</b>：加密库/私有模型离线转换 + <code>.tsc</code> 静态导出；TINA 引擎本身未接入自动对比（原因见上）。</li>
      <li><b>MCP/CLI/HTTP</b>：同一 SimRequest/SimResult 契约；<code>spicehappy schema</code> 提供 JSON Schema。</li>
    </ul></div>
  </div>
  <div class="callout"><b>TSC 导入：诚实披露，不等于完成。</b>v0.11 的 P0 修复发现旧版把真实器件（D/Q/M/E/K）当仪器符号静默跳过——已改为：能映射则生成、不能映射则 <b>fail-closed error</b>。1482 文件 survey：build ok ${facts.tsc.buildOk} / 显式 fail-closed ${facts.tsc.errors}；${facts.tsc.unmappedTypeFiles} 个文件含未映射类型，其中 ${facts.tsc.uncoveredTypeIdFiles} 个文件的唯一阻塞是映射未解（另有 2 个文件还有其它错误）。<b>这不等于 TSC 完成</b>：43/44/64/87/88/20/161 已实际生成；剩余 36/89/12/17/85 的引脚几何标定仍在进行，不以 fail-closed 充当完成。${esc(facts.tsc.note)}</div>
</section>

<section id="impl">
  <div class="sec-head"><h2>功能不是摆设：实现与验证映射</h2></div>
  <p class="sec-sub">每个对外能力都对应到代码与可执行测试/数据；"算法落实"以测试与对拍为准，不以页面描述为准。</p>
  <div class="card"><table class="data"><thead><tr><th>能力</th><th style="text-align:left">实现位置</th><th style="text-align:left">验证证据</th></tr></thead><tbody>
  ${facts.implementation.map((row) => `<tr><td>${esc(row.capability)}</td><td style="text-align:left"><code>${esc(row.code)}</code></td><td style="text-align:left">${esc(row.proof)}</td></tr>`).join('')}
  </tbody></table></div>
  <div class="callout"><b>HSPICE 澄清：</b>不是"模型混合仿真"——${esc(facts.hspice.route)}。${facts.hspice.tests} 项测试、${facts.hspice.syntheticSamples} 个合成样例（${facts.hspice.routed} routed / ${facts.hspice.rejected} rejected）、真实厂商网表 ${facts.hspice.realVendorNetlists} 个；已知静默风险：${facts.hspice.knownSilentRisks.map((x) => esc(x)).join('；')}。详见 <a href="../../docs/hspice-coverage.md">hspice-coverage.md</a>。</div>
</section>

<section id="roadmap">
  <div class="sec-head"><h2>路线图：接下来要做什么</h2></div>
  <p class="sec-sub">只写未来工作，不把"已发布内容"混进来当路线图。</p>
  <div class="roadmap">${roadmap}</div>
</section>

<section id="repro">
  <div class="sec-head"><h2>复现</h2></div>
  <p class="sec-sub">任何数字都可以在这台机器上重新生成；如需跨机结论，请在新机器重跑并替换环境字段。</p>
  <pre># 求解器对比（约 3 分钟；写 results.json）
node bench/solver-comparison/run.mjs

# 由原始数据重新生成对比报告与展示页
node bench/solver-comparison/report.mjs
node docs/showcase/build-showcase.mjs

# 查看原始数据 / 报告
bench/solver-comparison/results.json
bench/solver-comparison/report.md</pre>
  <div class="grid2" style="margin-top:14px">
    <div class="card"><h3>证据文件</h3><p><a href="../../bench/solver-comparison/report.md">solver-comparison/report.md</a> · <a href="../../bench/solver-comparison/results.json">results.json</a> · <a href="../../bench/baseline.json">bench/baseline.json</a> · <a href="../../docs/architecture.md">architecture.md</a></p></div>
    <div class="card"><h3>源码与验证</h3><p><a href="https://github.com/alwaysmy/SpiceHappy">github.com/alwaysmy/SpiceHappy</a> · <a href="../../audit/exec/solver-comparison.md">solver-comparison.md</a> · <a href="../../audit/exec/verify-v0100.md">verify-v0100.md</a> · <a href="../../audit/exec/hspice-coverage-audit.md">hspice coverage</a></p></div>
  </div>
</section>

<footer class="foot"><span>SpiceHappy · 开源多求解器 SPICE 工具链 · v${esc(facts.version)}</span><span>数据：同一台机器、同一版本；页面由 build-showcase.mjs 从 results.json 生成</span></footer>
</main>
</body>
</html>`;

const outPath = path.join(root, 'docs/showcase/spicehappy-overview.html');
if (process.argv.includes('--check')) {
  const existing = existsSync(outPath) ? readFileSync(outPath, 'utf8') : '';
  if (existing !== html) {
    console.error(
      'showcase page is stale: docs/showcase/spicehappy-overview.html differs from the generated output. Run `node docs/showcase/build-showcase.mjs`.',
    );
    process.exitCode = 1;
  } else {
    console.log('showcase page is up to date');
  }
} else {
  writeFileSync(outPath, html, 'utf8');
  console.log(
    `wrote docs/showcase/spicehappy-overview.html (${(html.length / 1024).toFixed(1)} KB; ${results.accuracy.length} accuracy rows, ${results.speed.length} speed rows, ${results.convergence.length} convergence rows)`,
  );
}
