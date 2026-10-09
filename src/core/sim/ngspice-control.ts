/**
 * ngspice 控制流改写（审计 §3.3）。
 *
 * 实测矩阵（ngspice 46，2026-10-08，依据见 docs/measurement-playbook.md §ngspice 调用形态）：
 *  - `-b -o log -r raw net`：raw 完整，但 ngspice 在 log 里明示
 *    "No .measure possible in batch mode (-b) with -r rawfile set!"——.meas 全部丢弃
 *  - `.control` 控制流（分析 → write raw → meas）可同时产出波形与测量；
 *    存在 .control 时命令行 -r 被忽略；后续分析会顶掉当前 plot，meas 必须紧跟
 *    所属分析执行；write 要放在 meas 之前（meas 结果是标量向量，`write all`
 *    会把它们混进波形列，见 E7 实测）；多分析用 `set appendwrite` 拼接多 plot
 *  - netlist `.meas` 行与 `.control` 并存时两者都会执行（E10 实测，还会产出
 *    假 0 值行）——改写时必须把正文 .meas 行移除
 *
 * 表达式方言：ngspice 的 meas 命令只接受向量名，不认函数表达式（`mag(v(out))`
 * → "no such vector"，E4 实测）。改写规则：把含函数的 token 先 `let` 成临时向量
 * 再在 meas 里引用。WHEN/FIND/AVG/TRIG/TARG 等语义全部交给 ngspice 自己的
 * meas 引擎执行——工具层只做语法搬运，不重实现测量语义。
 */

const MEAS_LINE_RE = /^\s*\.meas(?:ure)?\s+(.+)$/i;
const CONTROL_PRESENT_RE = /^\s*\.(?:control|endc)\b/i;
const ANALYSIS_LINE_RE = /^\s*\.(ac|tran|dc|op|noise)\s*(.*)$/i;
const END_LINE_RE = /^\s*\.end\s*$/i;
/** .meas 的分析关键字（用于归属分组）；指令复制只做 ac/tran/dc/op/noise。 */
const ANALYSIS_KEYWORDS = new Set(['ac', 'tran', 'dc', 'op', 'noise', 'sp', 'pss']);

interface MeasCmd {
  /** 所属分析关键字；'' = 无匹配分析的（PARAM、未识别分析），追加在末尾 */
  key: string;
  lines: string[];
}

/** 含函数的 token → let 向量替换。`mag(v(out))=0.7079` → `__shm1=0.7079`。 */
function substituteExpressions(tokens: string[], lets: string[], counter: { n: number }): string[] {
  return tokens.map((tok) => {
    const eq = tok.indexOf('=');
    const lhs = eq > 0 ? tok.slice(0, eq) : tok;
    if (!/[()]/.test(lhs)) return tok;
    const v = `__shm${++counter.n}`;
    lets.push(`let ${v} = ${lhs}`);
    return eq > 0 ? `${v}${tok.slice(eq)}` : v;
  });
}

/**
 * 把含 .meas 的 ngspice 网表改写为 .control 控制流（不改动原语义语句）。
 * 返回改写后的完整网表；无 .meas 或已有 .control（用户控制流优先）时返回 null。
 */
export function buildNgspiceControlNetlist(netlistText: string, rawFile: string): string | null {
  const lines = netlistText.replace(/^﻿/, '').split(/\r?\n/);
  if (lines.some((l) => CONTROL_PRESENT_RE.test(l))) return null;

  const measLines = lines.filter((l) => MEAS_LINE_RE.test(l));
  if (measLines.length === 0) return null;

  // 分析指令按网表顺序复制为控制命令（去掉行内 ';' 注释）
  const analyses: Array<{ cmd: string; key: string }> = [];
  for (const line of lines) {
    const m = ANALYSIS_LINE_RE.exec(line);
    if (!m) continue;
    const args = (m[2] ?? '').split(';')[0]!.trim();
    analyses.push({ cmd: args ? `${m[1]!.toLowerCase()} ${args}` : m[1]!.toLowerCase(), key: m[1]!.toLowerCase() });
  }

  // .meas 行 → 控制命令
  const cmds: MeasCmd[] = [];
  const counter = { n: 0 };
  for (const line of measLines) {
    const rest = MEAS_LINE_RE.exec(line)![1]!.trim();
    const tokens = rest.split(/\s+/);
    const first = (tokens[0] ?? '').toLowerCase();
    const key = ANALYSIS_KEYWORDS.has(first) ? first : '';

    // PARAM "expr"（LTspice 双引号 / ngspice 单引号）：let 求值 + print 落 log
    // （实测 print 输出与 meas 成功行同为 `name = value` 形态）
    const paramIdx = tokens.findIndex((t) => /^param\b/i.test(t) || /^param=/i.test(t));
    if (paramIdx >= 0) {
      let nameTok = /^param\b/i.test(tokens[0] ?? '') ? (tokens[1] ?? '') : key ? (tokens[1] ?? '') : (tokens[0] ?? '');
      nameTok = nameTok.split('=')[0]!;
      const quoted = /(['"])(.*)\1/.exec(rest);
      if (nameTok && quoted) {
        cmds.push({ key, lines: [`let ${nameTok} = (${quoted[2]})`, `print ${nameTok}`] });
        continue;
      }
      // 引号缺失：透传原命令，由 ngspice 在 log 里报错（可见失败）
    }

    const lets: string[] = [];
    const mapped = substituteExpressions(tokens, lets, counter);
    // '=' 两侧空格归一（LTspice 允许 `WHEN v(out) = 0.5`，控制命令需要紧贴）
    const cmd = mapped.join(' ').replace(/\s*=\s*/g, '=');
    cmds.push({ key, lines: [...lets, `meas ${cmd}`] });
  }

  // 组装 epilogue：分析 → write → 该分析的 meas；未归属的（PARAM 等）最后执行
  const epi: string[] = ['.control', 'set filetype=ascii', 'set appendwrite'];
  const consumed = new Set<MeasCmd>();
  for (const a of analyses) {
    epi.push(a.cmd);
    epi.push(`write ${rawFile} all`);
    for (const c of cmds) {
      if (c.key === a.key && !consumed.has(c)) {
        consumed.add(c);
        epi.push(...c.lines);
      }
    }
  }
  for (const c of cmds) {
    if (!consumed.has(c)) epi.push(...c.lines);
  }
  epi.push('quit', '.endc');

  // 正文去掉 .meas 行（E10：留着会双重执行），epilogue 插在 .end 之前
  const kept = lines.filter((l) => !MEAS_LINE_RE.test(l));
  const endIdx = kept.findIndex((l) => END_LINE_RE.test(l));
  if (endIdx >= 0) kept.splice(endIdx, 0, ...epi);
  else kept.push(...epi);
  return kept.join('\n');
}
