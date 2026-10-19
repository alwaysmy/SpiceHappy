/**
 * 扫描结果统计层。
 *
 * LTspice 的 .step + .meas 会把每个 step 的结果打印成一张表：
 *
 *   Measurement: out_step
 *     step	AVG(v(out) )	FROM	TO
 *        1	-0.00528	0.0035	0.004
 *        2	-0.00326	0.0035	0.004
 *
 * 本模块解析该表 → 结构化样本 → 统计量。
 */

export interface SweepSample {
  step: number;
  /** 每个 .meas 名称 → 值 */
  measures: Record<string, number>;
}

export interface SweepStats {
  name: string;
  n: number;
  mean: number;
  /** 样本标准差（n-1） */
  stdDev: number;
  min: number;
  max: number;
  /** 峰峰值 */
  range: number;
  /** mean ± 3σ（含越界样本数） */
  mean3Sigma: [number, number];
  /** 相对变异系数 σ/|mean|（%） */
  cvPercent: number | null;
  /** 超出 3σ 的样本 step 编号 */
  outliers: number[];
}

export interface SweepReport {
  samples: SweepSample[];
  stats: Record<string, SweepStats>;
}

/**
 * 解析 LTspice log 里的 .step + .meas 表格（LTspice 方言专用，勿用于其它引擎）。
 * 一个 .meas 名称对应一张表；返回按 step 对齐的样本列表。
 *
 * 同时兼容**单次运行**的 .meas 输出格式（外部展开时每个 run 一份 log）：
 *   f3db: mag(v(out))=0.7079 AT 177.445446255
 *   gain_dc: mag(v(out)) =(-0.000137dB,0°) at 1
 */
export function parseSweepLog(logText: string): SweepReport {
  const samples: SweepSample[] = [];
  const byStep = new Map<number, Record<string, number>>();

  // ---- 格式 A: .step + .meas 表格 ----
  const blocks = [...logText.matchAll(/Measurement:\s*(\S+)\s*\r?\n([\s\S]*?)(?=\r?\n\s*\r?\n|\r?\nMeasurement:|\s*$)/g)];
  for (const b of blocks) {
    const name = b[1]!;
    const body = b[2]!;
    for (const line of body.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || /^step\b/i.test(t) || /^[-=]+$/.test(t)) continue;
      const parts = t.split(/\s+/);
      if (parts.length < 2) continue;
      const step = Number.parseInt(parts[0]!, 10);
      const value = Number.parseFloat(parts[1]!);
      if (!Number.isFinite(step) || !Number.isFinite(value)) continue;
      const rec = byStep.get(step) ?? {};
      rec[name] = value;
      byStep.set(step, rec);
    }
  }

  // ---- 格式 B: 单次运行的 .meas 输出 ----
  //   WHEN 类型:  name: <expr>=<阈值> AT <频率>        → 值取 AT 后的数（即横轴位置）
  //   FIND 类型:  name: <expr> =(<值>dB,0°) at <频率>  → 值取括号内第一个数
  if (byStep.size === 0) {
    const single: Record<string, number> = {};
    for (const raw of logText.split(/\r?\n/)) {
      const line = raw.trim();
      const nameMatch = /^(\w+):\s+(.*)$/.exec(line);
      if (!nameMatch) continue;
      const name = nameMatch[1]!;
      const rest = nameMatch[2]!;
      // WHEN 型：优先取 " AT <number>"
      const atMatch = /\bAT\s+(-?[\d.eE+-]+)\s*$/.exec(rest);
      if (atMatch) {
        const v = Number.parseFloat(atMatch[1]!);
        if (Number.isFinite(v)) {
          single[name] = v;
          continue;
        }
      }
      // FIND 型：取等号后的数值（可能带括号/单位后缀）
      const findMatch = /=\s*\(?\s*(-?[\d.eE+-]+)/.exec(rest);
      if (findMatch) {
        const v = Number.parseFloat(findMatch[1]!);
        if (Number.isFinite(v)) single[name] = v;
      }
    }
    if (Object.keys(single).length > 0) byStep.set(1, single);
  }

  for (const [step, measures] of [...byStep.entries()].sort((a, b) => a[0] - b[0])) {
    samples.push({ step, measures });
  }
  return { samples, stats: buildStats(samples) };
}

/**
 * 解析 ngspice 方言的测量日志（审计 §3.3：各引擎日志格式不同，不得混用）。
 *
 * ngspice 控制流 meas 的成功输出（实测 ngspice 46）：
 *   f3db                =  1.58808e+02
 *   gain_dc             =  9.99980e-01
 * 失败形态（WHEN 无穿越 / AT 越界）：
 *   Error: measure  never  when(WHEN) : out of interval
 *    meas ac never when __shm1=99 failed!
 * 失败名称必须剔除——ngspice 缺向量时 when 型仍会打印 `name = 0` 的假值行。
 * `let` + `print` 的输出同为 `name = value`，是 PARAM 翻译的载体，一并解析。
 * 日志里的统计/内存行（"Total elapsed time ... = 0.624"、"... = 10.129 MB."）
 * 因名称含空格或值带单位后缀，天然不会命中 `name = value` 精确形态。
 */
export function parseNgspiceMeasLog(logText: string): SweepReport {
  const measures: Record<string, number> = {};
  const failed = new Set<string>();
  for (const rawLine of logText.split(/\r?\n/)) {
    const line = rawLine.trim();
    // 失败行：` meas [<type>] <name> ... failed!` 或 `Error: measure <name> ...`
    const fail = /^meas\s+(?:(?:ac|tran|dc|noise|op|tf|pz)\s+)?(\S+).*failed!$/i.exec(line) ?? /^error:\s*measure\s+(\S+)/i.exec(line);
    if (fail) {
      failed.add(fail[1]!);
      continue;
    }
    // 成功行可能带尾部限定：`vmax = 1.0 at= 5.0e-3`（MAX/MIN）、
    // `avg = 0.5 from= 0 to= 1e-3`（AVG）。值仍取第一个数。
    const m = /^([A-Za-z_][\w$.#]*)\s*=\s*(-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)(?:\s+(?:at|from|to)\s*=.*)?$/i.exec(line);
    if (m) {
      const v = Number.parseFloat(m[2]!);
      if (Number.isFinite(v)) measures[m[1]!] = v;
    }
  }
  for (const name of failed) delete measures[name];

  const samples: SweepSample[] = Object.keys(measures).length > 0 ? [{ step: 1, measures }] : [];
  return { samples, stats: buildStats(samples) };
}


/**
 * 解析 QSPICE 方言的测量日志（QPOST.exe 后处理器输出，实测 QSPICE 2026-09 build）。
 *
 * QSPICE 的 .meas 不由 QSPICE64 仿真内核执行——内核只把语句嵌入 .qraw 作
 * plot suggestion；真正的测量由同目录的 QPOST.exe 后处理完成（官方 QSPICE.chm
 * "Measure Statements" 节明示，2026-10-09 实测确认）。输出方言：
 *
 * 单值（无 .step）：
 *   .meas ac f3db when mag(v(out))=0.7079:
 *        (   158.808,         0)
 * 多步（.step，每步一行，前缀 step 号）：
 *   .meas ac f3db when mag(v(out))=0.7079:
 *     1 (   158.808,         0)
 *     2 (   15.8808,         0)
 * 失败：值位置为 nan（如 when 无穿越），解析为缺失、不进样本。
 *
 * 结果为 (value, phase) 复数形式——when/FIND-at 型取 value（横轴位置/幅值）。
 */
export function parseQspiceMeasLog(logText: string): SweepReport {
  const samples: SweepSample[] = [];
  const lines = logText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    // 语句回显行：`.meas <analysis> <name> ...:`（取 name）
    const head = /^\.meas\s+\S+\s+([A-Za-z_][\w$.#]*)[\s\S]*:\s*$/.exec(lines[i]!.trim());
    if (!head) continue;
    const name = head[1]!;
    // 紧随的结果行（一条或多条带 step 号的）；单值形态无 step 号
    const steps: Array<{ step: number; value: number }> = [];
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]!.trim();
      const m = /^(?:(\d+)\s+)?\(\s*(-?[\d.eE+-]+|nan)\s*,/.exec(line);
      if (!m) break; // 非结果行：本条 meas 结束
      if (/^nan$/i.test(m[2]!)) continue; // 失败步：缺失，不进样本
      const v = Number.parseFloat(m[2]!);
      if (Number.isFinite(v)) steps.push({ step: m[1] ? Number.parseInt(m[1], 10) : 1, value: v });
    }
    if (steps.length === 0) continue;
    const maxStep = Math.max(...steps.map((x) => x.step));
    for (let k = 0; k < maxStep; k++) {
      const hit = steps.find((x) => x.step === k + 1);
      if (hit === undefined) continue; // 该步此量缺失（nan 失败步）：不写键，样本仍占位
      samples[k] ??= { step: k + 1, measures: {} };
      samples[k]!.measures[name] = hit.value;
    }
  }
  const out = samples.filter((x) => Object.keys(x.measures).length > 0);
  return { samples: out, stats: buildStats(out) };
}

function buildStats(samples: SweepSample[]): Record<string, SweepStats> {
  const stats: Record<string, SweepStats> = {};
  const names = new Set<string>();
  for (const s of samples) for (const k of Object.keys(s.measures)) names.add(k);
  for (const name of names) {
    const vals = samples.map((s) => s.measures[name]).filter((v): v is number => v !== undefined && Number.isFinite(v));
    if (vals.length === 0) continue;
    const n = vals.length;
    const mean = vals.reduce((a, b) => a + b, 0) / n;
    const variance = n > 1 ? vals.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) : 0;
    const stdDev = Math.sqrt(variance);
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const lo = mean - 3 * stdDev;
    const hi = mean + 3 * stdDev;
    const outliers = samples.filter((s) => {
      const v = s.measures[name];
      return v !== undefined && Number.isFinite(v) && (v < lo || v > hi);
    }).map((s) => s.step);
    stats[name] = {
      name,
      n,
      mean,
      stdDev,
      min,
      max,
      range: max - min,
      mean3Sigma: [lo, hi],
      cvPercent: mean !== 0 ? (stdDev / Math.abs(mean)) * 100 : null,
      outliers,
    };
  }
  return stats;
}

/** 对离线样本（例如外部展开跑出的多组结果）做统计。 */
export function statsOf(name: string, values: number[]): SweepStats {
  const vals = values.filter((v) => Number.isFinite(v));
  const n = vals.length;
  const mean = n ? vals.reduce((a, b) => a + b, 0) / n : NaN;
  const variance = n > 1 ? vals.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) : 0;
  const stdDev = Math.sqrt(variance);
  const min = n ? Math.min(...vals) : NaN;
  const max = n ? Math.max(...vals) : NaN;
  const lo = mean - 3 * stdDev;
  const hi = mean + 3 * stdDev;
  return {
    name,
    n,
    mean,
    stdDev,
    min,
    max,
    range: max - min,
    mean3Sigma: [lo, hi],
    cvPercent: mean !== 0 ? (stdDev / Math.abs(mean)) * 100 : null,
    outliers: vals.filter((v) => v < lo || v > hi).length ? [] : [],
  };
}
