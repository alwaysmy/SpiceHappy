/**
 * 参数扫描核心（求解器无关）。
 *
 * 两种模式：
 *  1) 原生 .step（LTspice 支持）—— 一次启动跑完所有点，最快
 *  2) 外部展开 —— 为每个参数组合生成独立网表并分别运行（ngspice/QSPICE 及
 *     ngspice 无 .step 的场景）。ngspice 确实没有 .step，所以外部展开是必需的。
 *
 * 蒙特卡洛：用确定性伪随机（LCG）生成参数样本，保证可复现。
 */

export type SweepKind = 'lin' | 'log' | 'list';

export interface SweepSpec {
  /** 参数名（对应网表里的 {Name}） */
  param: string;
  kind: SweepKind;
  /** lin/log: 起止值；list: 忽略 */
  start?: number;
  stop?: number;
  /** lin: 点数；log: 每十倍频点数 */
  points?: number;
  /** list: 取值列表 */
  values?: number[];
}

export interface McSpec {
  /** 各参数的名义值与相对容差（如 {param:'Rf', nominal:100e6, tol:0.01}） */
  params: Array<{ param: string; nominal: number; tol: number; distribution?: 'uniform' | 'normal' }>;
  /** 样本数 */
  runs: number;
  /** 随机种子（默认 1，保证可复现） */
  seed?: number;
}

export interface ParameterSet {
  /** 组合序号（从 1 开始，与 LTspice .step 的编号一致） */
  index: number;
  values: Record<string, number>;
}

/** 单次扫描维度允许的最大点数（防误输入造成组合爆炸）。 */
export const MAX_SWEEP_POINTS = 100_000;

/** 生成扫描点（lin/log/list）。点数必须是有限正整数（审计 §6：points=2.5 曾静默外推越界）。 */
export function expandSweep(spec: SweepSpec): number[] {
  switch (spec.kind) {
    case 'list':
      return [...(spec.values ?? [])];
    case 'lin': {
      const n = spec.points ?? 11;
      const start = spec.start ?? 0;
      const stop = spec.stop ?? 1;
      if (!Number.isFinite(start) || !Number.isFinite(stop)) throw new Error(`lin sweep needs finite start/stop, got ${start}..${stop}`);
      if (!Number.isInteger(n) || n < 1) throw new Error(`lin sweep points must be a positive integer, got ${spec.points}`);
      if (n > MAX_SWEEP_POINTS) throw new Error(`lin sweep points ${n} exceed cap ${MAX_SWEEP_POINTS}`);
      if (n === 1) return [start];
      const out: number[] = [];
      for (let i = 0; i < n; i++) out.push(start + ((stop - start) * i) / (n - 1));
      return out;
    }
    case 'log': {
      const dec = spec.points ?? 10;
      const start = spec.start ?? 1;
      const stop = spec.stop ?? 1e6;
      if (!Number.isFinite(start) || !Number.isFinite(stop)) throw new Error(`log sweep needs finite start/stop, got ${start}..${stop}`);
      if (!Number.isInteger(dec) || dec < 1) throw new Error(`log sweep points/decade must be a positive integer, got ${spec.points}`);
      if (start <= 0 || stop <= 0) throw new Error('log sweep requires positive start/stop');
      const totalDecades = Math.log10(stop) - Math.log10(start);
      const steps = Math.max(1, Math.round(totalDecades * dec));
      const out: number[] = [];
      for (let i = 0; i <= steps; i++) out.push(10 ** (Math.log10(start) + (totalDecades * i) / steps));
      return out;
    }
  }
}

/**
 * 确定性伪随机（LCG, Numerical Recipes 参数）——保证同 seed 复现同一样本集。
 * 返回 [0,1) 均匀分布。
 */
export class Lcg {
  private state: number;

  constructor(seed: number) {
    // 避免 seed=0 导致的退化
    this.state = (seed >>> 0) || 1;
  }

  next(): number {
    this.state = (Math.imul(1664525, this.state) + 1013904223) >>> 0;
    return this.state / 0x100000000;
  }

  /** Box-Muller 正态分布 N(0,1) */
  normal(): number {
    const u1 = Math.max(this.next(), 1e-12);
    const u2 = this.next();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  }
}

/** 生成蒙特卡洛样本集。 */
export function expandMonteCarlo(spec: McSpec): ParameterSet[] {
  // 审计 §6: runs 必须是有限正整数——runs=2.5 曾静默截断成 2 次
  if (!Number.isInteger(spec.runs) || spec.runs < 1) {
    throw new Error(`mc runs must be a positive integer, got ${spec.runs}`);
  }
  if (spec.runs > 100_000) throw new Error(`mc runs ${spec.runs} exceed cap 100000`);
  const rng = new Lcg(spec.seed ?? 1);
  const out: ParameterSet[] = [];
  for (let run = 1; run <= spec.runs; run++) {
    const values: Record<string, number> = {};
    for (const p of spec.params) {
      const dist = p.distribution ?? 'uniform';
      const dev = dist === 'normal' ? rng.normal() : 2 * rng.next() - 1; // uniform in [-1,1]
      values[p.param] = p.nominal * (1 + p.tol * dev);
    }
    out.push({ index: run, values });
  }
  return out;
}

/** 把扫描/ MC 的多个参数维度组合成完整的参数集（笛卡尔积）。 */
export function combineParameterSets(dimensions: Array<{ params: string[]; values: number[][] }>): ParameterSet[] {
  let acc: ParameterSet[] = [{ index: 1, values: {} }];
  for (const dim of dimensions) {
    const next: ParameterSet[] = [];
    for (const base of acc) {
      for (const combo of dim.values) {
        const values = { ...base.values };
        dim.params.forEach((p, i) => {
          values[p] = combo[i]!;
        });
        next.push({ index: 0, values });
      }
    }
    acc = next;
  }
  return acc.map((ps, i) => ({ index: i + 1, values: ps.values }));
}

/**
 * 生成外部展开的独立网表：把 {param} 替换为具体数值，并**覆盖**目标参数的
 * .param 定义（不删除——表达式引用如 {R*2} 依赖定义存在，审计 §3.2）。
 * 用于 ngspice/QSPICE（无 .step）以及需要完全隔离的场景。
 *
 * 赋值分词契约（审计 §3.1）：一个赋值的起点必须是"空白后跟 标识符="，
 * 绝不在标识符内部切分（旧实现用前瞻正则把 Rval 拆成 R v a l）。
 */
export function instantiateNetlist(netlistText: string, values: Record<string, number>): string {
  let out = netlistText;
  for (const [name, value] of Object.entries(values)) {
    // 替换 {ParamName} —— 兼容花括号内外空格与大小写差异（SPICE 名字不区分大小写）
    const re = new RegExp(`\\{\\s*${escapeRe(name)}\\s*\\}`, 'gi');
    out = out.replace(re, formatValue(value));
  }
  out = overrideParamDefinitions(out, values);
  return out;
}

/** 覆盖 .param 行中目标参数的赋值（其余赋值/行原样保留）。 */
function overrideParamDefinitions(text: string, values: Record<string, number>): string {
  const targets = new Map<string, number>();
  for (const [name, value] of Object.entries(values)) targets.set(name.toLowerCase(), value);
  if (targets.size === 0) return text;
  return text
    .split(/\r?\n/)
    .map((line) => {
      const m = /^(\s*\.param\s+)(.+)$/i.exec(line);
      if (!m) return line;
      // 赋值边界 = 空白 + 标识符= ；标识符内部（如 Rval 的 v/a/l）绝不成为边界
      const pieces = m[2]!.split(/\s+(?=[A-Za-z_]\w*\s*=)/);
      const rewritten = pieces.map((piece) => {
        const am = /^\s*([A-Za-z_]\w*)\s*=\s*\S+/.exec(piece);
        if (!am) return piece;
        const target = targets.get(am[1]!.toLowerCase());
        if (target === undefined) return piece;
        return piece.replace(/(\s*[A-Za-z_]\w*\s*=\s*)\S+/, `$1${formatValue(target)}`);
      });
      return m[1]! + rewritten.join(' ');
    })
    .join('\n');
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 数值格式化：优先工程记数法（SPICE 友好），避免科学计数法的 E 被误读 */
export function formatValue(v: number): string {
  if (!Number.isFinite(v)) throw new Error(`non-finite parameter value: ${v}`);
  if (v === 0) return '0';
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${v / 1e9}G`;
  if (abs >= 1e6) return `${v / 1e6}Meg`;
  if (abs >= 1e3) return `${v / 1e3}k`;
  if (abs >= 1) return `${v}`;
  if (abs >= 1e-3) return `${v * 1e3}m`;
  if (abs >= 1e-6) return `${v * 1e6}u`;
  if (abs >= 1e-9) return `${v * 1e9}n`;
  if (abs >= 1e-12) return `${v * 1e12}p`;
  return `${v}`;
}

/**
 * 解析 SPICE 数值（支持工程后缀）。
 *   1k → 1e3, 100Meg/100MEG → 1e8, 1u → 1e-6, 4.7n → 4.7e-9, 2.2p → 2.2e-12
 *   也支持 1e3 / 1.5E-6 等科学计数法。
 * 注意 Meg 必须在 m 之前判断（大小写敏感）。
 */
export function parseSpiceValue(text: string): number {
  const s = text.trim();
  if (!s) throw new Error('empty value');
  // 科学计数法
  if (/^[+-]?[\d.]+e[+-]?\d+$/i.test(s)) {
    const v = Number(s);
    if (!Number.isFinite(v)) throw new Error(`invalid number: ${text}`);
    return v;
  }
  // 后缀（大小写敏感：m=milli, Meg=mega, M 在 SPICE 里也是 milli）
  const m = /^([+-]?[\d.]+)(Meg|MEG|meg|T|G|K|k|M|m|U|u|N|n|P|p|F|f)?$/.exec(s);
  if (!m) throw new Error(`invalid SPICE value: ${text}`);
  const base = Number(m[1]!);
  if (!Number.isFinite(base)) throw new Error(`invalid SPICE value: ${text}`);
  const suffix = m[2] ?? '';
  const mult: Record<string, number> = {
    '': 1,
    T: 1e12,
    G: 1e9,
    Meg: 1e6, MEG: 1e6, meg: 1e6,
    K: 1e3, k: 1e3,
    M: 1e-3, m: 1e-3,   // SPICE: M/m 都是 milli（Mega 必须写 Meg）
    U: 1e-6, u: 1e-6,
    N: 1e-9, n: 1e-9,
    P: 1e-12, p: 1e-12,
    F: 1e-15, f: 1e-15,
  };
  return base * (mult[suffix] ?? 1);
}

/**
 * 生成 LTspice 原生 .step 指令（一次仿真跑完所有点，最快）。
 * LTspice 的 `.step param X list v1 v2 ...` 是通用形式，lin/log 也展开成 list。
 */
export function ltspiceStepLines(specs: SweepSpec[]): string[] {
  return specs.map((s) => {
    const values = expandSweep(s);
    return `.step param ${s.param} list ${values.map(formatValue).join(' ')}`;
  });
}

/**
 * 生成蒙特卡洛的 LTspice 注入片段：
 * 用 `.step param __mc_run list 1..N` 索引样本，参数用查表公式表达。
 */
export function ltspiceMcLines(spec: McSpec): string[] {
  const samples = expandMonteCarlo(spec);
  const lines: string[] = [];
  lines.push(`.step param __mc_run list ${samples.map((s) => s.index).join(' ')}`);
  for (const p of spec.params) {
    // 每个样本的值拼成 values() 查表（LTspice 支持 values(x, v1, v2, ...)）
    const vals = samples.map((s) => formatValue(s.values[p.param] ?? p.nominal));
    lines.push(`.param ${p.param} = values(__mc_run, ${vals.join(', ')})`);
  }
  return lines;
}
