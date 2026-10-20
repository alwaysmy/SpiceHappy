/**
 * HSPICE 方言探测器 + 路由预处理（仅在 `sim -s hspice` 显式请求时使用）。
 *
 * 检测 6 类 HSPICE 独有语法特征（启发式，均为行首锚定）：
 *  - `.lib '<file>' <corner>` 角选择语法（tt/ss/ff）
 *  - AGAUSS/AGAUSSN/GOOGLE/AVERAGE/SD= 蒙特卡洛分布关键字
 *  - `.ALTER`、`.PROT/.UNPROT`、单数 `.OPTION`、`.TRAN` 里的 `SWEEP`
 *
 * `$` 行内注释/`.PROBE`/`.WIDTH` **不是**检测信号：只有已判定为 HSPICE 方言后，
 * 整行 `$` 注释才转成 `*` 注释、`.PROBE`/`.WIDTH` 才被剔除（见 routeHspiceToNgspice）。
 *
 * 路由语义是"HSPICE 方言 → 单引擎 ngspice"的方言映射（不是模型混合仿真）：
 * 模型 / `.include` / `.lib` 原样交给 ngspice 解析；不可安全映射的构造 fail-closed。
 * 支持矩阵、量化与静默风险见 `docs/hspice-coverage.md`。
 */

export interface HspiceCheck {
  isHspice: boolean;
  confidence: 'high' | 'medium' | 'low';
  signals: string[];
  /** 若检测到 .lib 角度选择，返回默认推荐角（tt 优先） */
  suggestedCorner?: string;
}

export function detectHspiceDialect(netlistText: string): HspiceCheck {
  const signals: string[] = [];
  let corner: string | undefined;

  // .lib '<file>' <corner> —— HSPICE 角度选择（LTspice 的 .lib 无第二参数）
  const libCorner = /\.lib\s+\S+\s+(tt|ss|ff|sf|fs|typ|fast|slow)\b/i.exec(netlistText);
  if (libCorner && libCorner[1]) {
    signals.push(`.lib corner selection (${libCorner[1]})`);
    corner = /^(tt|typ)$/i.test(libCorner[1]) ? 'tt' : libCorner[1].toLowerCase();
  }

  // 蒙特卡洛分布关键字（HSPICE 独有大小写惯例）
  for (const kw of ['AGAUSS', 'AGAUSSN', 'GOOGLE', 'AVERAGE', 'SD=']) {
    if (new RegExp(`\\b${kw}`, 'i').test(netlistText)) {
      signals.push(`Monte-Carlo distribution keyword: ${kw}`);
    }
  }

  // .ALTER（HSPICE 重跑指令）
  if (/^\.ALTER\b/im.test(netlistText)) signals.push('.ALTER re-run directive');

  // .PROT/.UNPROT（HSPICE 保护段）
  if (/^\.PROT\b/im.test(netlistText) || /^\.UNPROT\b/im.test(netlistText)) {
    signals.push('.PROT/.UNPROT protected section');
  }

  // .OPTION（HSPICE 拼写；LTspice 用 .OPTIONS，但单数更常见于 HSPICE 文件）
  if (/^\.OPTION\b/im.test(netlistText) && !/^\.OPTIONS\b/im.test(netlistText)) {
    signals.push('.OPTION (HSPICE singular spelling)');
  }

  // .TRAN ... SWEEP（HSPICE 参数扫描后缀）
  if (/^\.TRAN\b[^\n]*\bSWEEP\b/im.test(netlistText)) signals.push('.TRAN ... SWEEP');

  const strong = signals.filter(
    (s) => s.includes('corner') || s.includes('AGAUSS') || s.includes('.ALTER'),
  ).length;

  const confidence: HspiceCheck['confidence'] =
    strong >= 1 ? 'high' : signals.length >= 2 ? 'medium' : signals.length === 1 ? 'low' : 'low';

  return { isHspice: signals.length >= 1, confidence, signals, ...(corner ? { suggestedCorner: corner } : {}) };
}

/**
 * 生成 ngspice 角度选择包装：把 HSPICE 的 .lib corner 调用改写为 ngspice 语法
 * （ngspice 同样支持 `.lib '<file>' <corner>`，但主网表里的 HSPICE 专有指令需剔除）。
 */
export function makeNgspiceCornerWrapper(libPath: string, corner: string): string {
  return `.lib '${libPath}' ${corner}`;
}

/**
 * HSPICE → ngspice 路由结果（`simulate()` 在请求 solver=hspice 时使用）。
 *
 * 实测依据（本机 ngspice-46，`-b -r raw`，2026-10-20）：
 *  - ngspice 对含 `.option`/`.probe`/`$` 注释的 HSPICE 风格网表会自动选择
 *    "Compatibility modes selected: hs" 并正常出 raw；`$` 注释会被 ngspice
 *    自己替换为 `*` 并给出 warning；
 *  - `.ALTER` 是 "unimplemented dot command"，`.PROT/.UNPROT`（加密保护段）
 *    无法展开，`.TRAN ... SWEEP` 无 ngspice 对应语义 → 这三类必须 fail-closed，
 *    不能"假装跑通"；
 *  - `.OPTION`（单数）在 hs 模式下可运行，但统一改写为 `.OPTIONS` 减少歧义；
 *    `.PROBE` 是输出选择，SpiceHappy 用 raw 波形代替，直接剔除；
 *    `.WIDTH` 是 HSPICE 打印格式，剔除并记 warning。
 */
export interface HspiceRouteResult {
  /** 请求的伪 solver id（固定 hspice）。 */
  requested: 'hspice';
  /** 实际执行后端（固定 ngspice）。 */
  target: 'ngspice';
  /** true = 检测到 HSPICE 方言且预处理后可以交给 ngspice。 */
  routed: boolean;
  /** 预处理后的网表（routed=false 时等于原始文本）。 */
  netlist: string;
  /** 检测到的 HSPICE 信号（来自 detectHspiceDialect）。 */
  signals: string[];
  /** 预处理/兼容性警告（成功路径）。 */
  warnings: string[];
  /** fail-closed 原因（routed=false 时非空）。 */
  errors: string[];
}

/** HSPICE 中无法映射到 ngspice 的指令（出现即 fail-closed，不静默剔除）。 */
const HSPICE_FAIL_CLOSED: Array<{ re: RegExp; reason: string }> = [
  { re: /^\.PROT\b/im, reason: '.PROT protected section cannot be expanded by ngspice (source body is encrypted/obfuscated)' },
  { re: /^\.UNPROT\b/im, reason: '.UNPROT protected section cannot be expanded by ngspice' },
  { re: /^\.ALTER\b/im, reason: '.ALTER re-run semantics are not implemented in the ngspice routing layer' },
  { re: /^\.TRAN\b[^\n]*\bSWEEP\b/im, reason: '.TRAN ... SWEEP (HSPICE parameter sweep suffix) has no ngspice equivalent; use sweep/mc instead' },
];

/**
 * 把 HSPICE 方言网表预处理为 ngspice 可运行形态；不可安全映射时返回 routed=false。
 * 纯函数、无 IO，便于单测与在 `simulate()` 中按请求复用。
 */
export function routeHspiceToNgspice(netlistText: string): HspiceRouteResult {
  const check = detectHspiceDialect(netlistText);
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!check.isHspice) {
    return {
      requested: 'hspice',
      target: 'ngspice',
      routed: false,
      netlist: netlistText,
      signals: [],
      warnings: [],
      errors: [
        'requested hspice but the netlist is not HSPICE dialect (no HSPICE-only syntax detected: .lib corner / .ALTER / .PROT / .OPTION singular / AGAUSS / .TRAN SWEEP / $ comments)',
      ],
    };
  }

  for (const rule of HSPICE_FAIL_CLOSED) {
    if (rule.re.test(netlistText)) errors.push(rule.reason);
  }
  // HSPICE 蒙特卡洛分布关键字（AGAUSS/GOOGLE/AVERAGE/SD=）没有确定性的 ngspice
  // 映射：静默交给 ngspice 可能被忽略或报 unknown parameter，因此路由层直接拒绝，
  // 由 SpiceHappy 自己的 mc/sweep 提供可复现的采样机制。
  if (check.signals.some((s) => s.startsWith('Monte-Carlo distribution keyword'))) {
    errors.push(
      'HSPICE Monte-Carlo distribution syntax (AGAUSS/GOOGLE/AVERAGE/SD=) has no deterministic ngspice mapping; use SpiceHappy mc/sweep with explicit tolerances instead',
    );
  }
  if (errors.length > 0) {
    return {
      requested: 'hspice',
      target: 'ngspice',
      routed: false,
      netlist: netlistText,
      signals: check.signals,
      warnings,
      errors,
    };
  }

  const outLines: string[] = [];
  let strippedProbe = 0;
  let strippedWidth = 0;
  let optionSingular = 0;
  let dollarComments = 0;
  for (const line of netlistText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^\.PROBE\b/i.test(trimmed)) {
      strippedProbe++;
      continue;
    }
    if (/^\.WIDTH\b/i.test(trimmed)) {
      strippedWidth++;
      continue;
    }
    if (/^\.OPTION\b(?!S)/i.test(trimmed)) {
      optionSingular++;
      outLines.push(line.replace(/^(\s*)\.OPTION\b(?!S)/i, '$1.OPTIONS'));
      continue;
    }
    // 整行 `$` 注释在 ngspice hs 模式会被自动转成 `*`；我们显式转，避免依赖启发式。
    if (/^\s*\$/.test(line)) {
      dollarComments++;
      outLines.push(line.replace(/^(\s*)\$/, '$1*'));
      continue;
    }
    outLines.push(line);
  }

  if (check.signals.some((s) => s.includes('corner'))) {
    warnings.push(
      'HSPICE .lib corner selection kept as-is: ngspice requires the library to expose matching .lib <corner> sections',
    );
  }
  if (strippedProbe > 0) warnings.push(`stripped ${strippedProbe} .PROBE line(s) (raw waveform output covers all vectors)`);
  if (strippedWidth > 0) warnings.push(`stripped ${strippedWidth} .WIDTH line(s) (HSPICE print formatting has no ngspice equivalent)`);
  if (optionSingular > 0) warnings.push(`rewrote ${optionSingular} .OPTION to .OPTIONS`);
  if (dollarComments > 0) warnings.push(`converted ${dollarComments} full-line $ comment(s) to * comments`);
  warnings.push(
    `HSPICE dialect detected (${check.signals.join('; ')}) — routed to ngspice (compatibility mode hs)`,
  );

  return {
    requested: 'hspice',
    target: 'ngspice',
    routed: true,
    netlist: outLines.join('\n'),
    signals: check.signals,
    warnings,
    errors: [],
  };
}
