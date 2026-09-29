/**
 * HSPICE 方言探测器 —— 决定模型路由（HSPICE-only → ngspice，其余 → LTspice）。
 *
 * 依据 HSPICE 独有语法特征识别（2026-09 调研结论）：
 *  - `.lib '<file>' <corner>` 角度选择语法（tt/ss/ff）
 *  - AGAUSS/GOOGLE/AVERAGE蒙特卡洛分布关键字
 *  - `.ALTER`、`.PROT/.UNPROT`、`.OPTION`（HSPICE 拼写）、`.TRAN` 里 `SWEEP`
 *  - `$` 行内注释（HSPICE 惯例，与 LTspice 的 `;` 不同）
 *
 * 检测到 HSPICE 方言时建议路由 ngspice（原生支持 .lib 角度选择与多数 HSPICE
 * 构造），LTspice 无角度选择语义、蒙特卡洛分布不支持。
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
