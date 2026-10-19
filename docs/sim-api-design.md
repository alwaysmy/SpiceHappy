# 仿真 API 契约（v1，已实现）

> 状态：已实现（M1）。`SimRequest/SimResult` 在 `src/core/sim/contract.ts`，
> 拆分/执行在 `split.ts` / `execute.ts`；CLI `sim` 与 HTTP `POST /sim` 共用同一契约。
> 原生后端（`solvers: ["native"]`）见 `docs/native-engine.md`。
>
> 核心决策：
> - 输入仍以 **SPICE 网表文件路径**为主；不做 stdin。
> - `.cir` / `.net` / 任意文本网表可用；`.asc` 不支持；`.tsc` 整图仍需 TINA 导出。
> - 仿真类型：网表内已有分析语句**不替换**；外部 `--analysis` 以原始卡透传追加。
> - 多个分析语句 → **拆成多个网表并行跑**，最后合并结果。
> - `.meas` 留在网表里，或外部原始卡透传；v1 不做跨方言抽象。
> - 先做契约与执行模型，类型化 AST / 测量抽象后面再说。

---

## 1. 现状与差距

### 1.1 已有入口

| 层 | 入口 | 输入 | 输出 |
|---|---|---|---|
| core 低层 | `runNetlist(solverId, exePath, netlistPath, opts)` | 网表路径 | `RunResult`（workDir/raw/log/stdout/stderr/deps） |
| core 高层 | `runOne(netlistPath, solverId, config, opts)` | 网表路径 | `SolverRunSummary & { metrics }` |
| core 交叉验证 | `crossValidateByRun(netlistPath, solverIds, config, opts)` | 网表路径 | `CrossValidationReport` |
| core 扫描 | `runSweep(netlistPath, opts)` | 网表路径 + sweep/MC | `SweepRunResult` |
| CLI | `run` / `compare` / `sweep` | 网表路径 | 三套不同的 JSON |
| HTTP | `POST /run` / `/compare` / `/compare-raw` | `netlist` 为路径字符串 | 两套不同结果 |

### 1.2 差距

1. **没有统一契约**：CLI `run` 返回 raw 元数据，HTTP `/run` 返回 `runOne` metrics；
   MCP 若直接接会继承分叉。
2. **输入只有路径**：没有网表文本入口；stdin 明确不做，但 API/MCP 仍可能需要
   `netlist-text`。
3. **仿真类型只能写在网表里**：没有外部 `--analysis`；`tina-run --analysis`
   是 TINA GUI 命令 ID，不属于 core。
4. **多分析没有并行**：当前整份网表交给求解器，多个 `.ac/.tran` 由求解器
   顺序处理；无法按分析拆开并行，也无法给每个分析单独计时/失败归因。
5. **`.meas` 语义不统一**：`run` 的 measures 是从 raw 算的，`sweep` 依赖
   网表里的 `.meas` 并从 log 解析，`compare` 用 raw 派生 metrics。
6. **产物路径默认失效**：默认临时 workDir 会被清理，但 JSON 里仍返回
   `rawPath/logPath`；调用方容易把路径当可用文件。

---

## 2. 输入模型

### 2.1 CircuitSource

```ts
type CircuitSource =
  | { kind: 'netlist-path'; path: string }
  | { kind: 'netlist-text'; text: string; name?: string };
```

v1 只实现这两种。`.asc` / `.tsc` 不进入 core 的电路输入，理由见下。

### 2.2 输入矩阵

| 输入 | 支持 | 说明 |
|---|---|---|
| `.cir` / `.net` / `.sp` / 任意文本 SPICE 网表 | ✅ | 扩展名不参与判定；内容必须匹配目标求解器方言 |
| `netlist-text`（HTTP/MCP） | ✅（P1） | 写入本次 workDir 的临时网表，hash 原文 |
| stdin | ❌ | 明确不做 |
| LTspice `.asc` | ❌ | 原理图不是网表；需先在 LTspice 导出网表 |
| TINA `.tsc` | ⚠️ 先 `tina-export` | 整图需 TINA 导出；产出每分析一份可跑网表，见 §2.3 |
| TINA `.tsm` | ❌（电路） | 宏容器，`decrypt` 只提取 `.SUBCKT..ENDS` |
| 加密/明文 `.lib` | ✅ | 通过网表内 `.include/.lib`；相对依赖随行复制 |
| `.raw` | ❌（仿真） | 只用于 `compare-raw` 离线比对 |
| 多网表 / 目录 | ❌ | 一次一个电路；参数组合由 sweep 展开 |

相对 `.include/.lib` 的解析规则保持现状：默认相对网表目录，随行复制到
workDir；绝对路径原样保留。

### 2.3 为什么 `.tsc` 还需要 TINA

`.TSC` 是 OBSS 记录流，当前能静态提取的是**内嵌的 PSpice 宏文本**
（`.SUBCKT/.MODEL`），不是完整电路网表：

- `tina-extract` 的定位是“模型来源”，会保留 `.SUBCKT..ENDS` 块和指令/注释；
  当前提取器没有稳定恢复顶层器件连接和分析设置的路径。
- 实测一个 TSC 的文本记录只有 184 条，能找到模型内部器件，但**没有顶层
  `.ac/.tran/.op` 指令**和完整电路连接。
- 完整 `.TSC → 网表` 目前走 TINA 的编译/导出路径；`tina-run` 已验证用 GUI
  自动化完成（Frida 辅助导出）。没有证据表明可以纯静态恢复整图。

补充实测（2026-10-19）：TINA 9.3.150 的 PSpice 导出**会带出电路的分析卡**。
`Cload Compensation_3.TSC` 导出得到 `.AC DEC 16 10 10MEG`、`.TRAN 80U 40M`、
`.DC LIN Vin 0 2.5 25M` 三条。因此“TSC 是否存分析指令”不影响导出契约——
导出后的网表才是准绳；这些分析还要按 §3 拆分（LTspice 拒绝一份网表多个分析）。

结论：**v1 不把 `.tsc` 直接作为 `sim` 的输入**，而是两步：

```bash
spicehappy tina-export circuit.tsc -o outdir   # -> outdir/circuit.ac1.cir ...
spicehappy sim outdir/circuit.tran1.cir ...
```

`tina-export` 已实现：原始导出 + 规范化 + 每分析一份网表 + manifest。
如果以后做 `.tsc` 静态解析，必须先证明顶层连接/分析可恢复，不能只靠模型文本。

### 2.4 为什么 `.asc` 不做解析

LTspice `.asc` 是原理图格式，包含符号库、层次图、器件属性；自己解析成本高且
容易静默错。v1 明确报错：

```
.asc is an LTspice schematic, not a netlist.
Export the netlist from LTspice (View -> SPICE Netlist / Save As) and pass the .cir.
```

以后若 LTspice CLI 的导出能力实测可用，再加一个 adapter；不写 `.asc` parser。

---

## 3. 分析与并行模型

### 3.1 分析卡：透传，不替换

分析语句一律是**原始 SPICE 卡**，v1 不做类型化 AST：

```text
.ac dec 10 1 10Meg
.tran 0 10m 0 1u
.dc V1 0 5 0.1
.noise V(out) V1 dec 10 1 1Meg
.op
.tf V(out) V1
.pz 1 0 1 0
```

来源有两类：

1. **网表内已有**：原样保留。
2. **外部追加**：`--analysis "<card>"`（可重复）或 HTTP `analyses: string[]`。

语义：**追加，不替换**。网表已有 `.ac`，外部再给 `.tran`，最终有两个分析；
外部再给一个 `.ac`，则有两个 AC 运行（`ac#1` / `ac#2`）。

### 3.2 拆分为独立运行

对每个分析卡生成一份派生网表：

1. 读取原始网表文本。
2. 移除所有顶层分析卡（`^\s*\.(ac|tran|dc|noise|op|tf|pz)\b`），保留其它行。
3. 插入当前这一张分析卡（位置建议在原第一张分析卡处；没有则在 `.end` 前）。
4. 保留 `.end`、`.param`、`.include`、`.lib`、`.model`、器件行、注释。
5. 生成 `analysisId`：`ac#1`、`tran#1`、`ac#2`……按出现顺序编号。

示例：

```spice
* base.net
V1 in 0 AC 1
R1 in out 1k
C1 out 0 1u
.ac dec 10 1 10Meg
.tran 0 10m
.meas ac f3db WHEN mag(v(out))=0.7079
.meas tran vmax MAX v(out)
.end
```

拆成：

```spice
* ac#1
V1 in 0 AC 1
R1 in out 1k
C1 out 0 1u
.ac dec 10 1 10Meg
.meas ac f3db WHEN mag(v(out))=0.7079
.end
```

```spice
* tran#1
V1 in 0 AC 1
R1 in out 1k
C1 out 0 1u
.tran 0 10m
.meas tran vmax MAX v(out)
.end
```

### 3.3 并行执行

任务矩阵 = `solvers × analyses`。例如 LTspice+ngspice、AC+TRAN：
4 个任务并行。

- `maxConcurrency` 默认 `min(4, cpuCount)`，CLI `--jobs N` 覆盖。
- 每个任务独立 workDir（同一个 run root 下），失败隔离；一个分析失败不影响
  其它分析继续跑。
- 结果按 `solver 顺序 × analysis 顺序` 排序，不按完成顺序，保证可复现。
- 默认任务超时沿用 `--timeout`；总超时 = 单任务超时（不做全局 deadline，避免
  一个慢求解器拖死全部）。
- 资源提示：LTspice 多实例会吃内存/许可证；默认并发不要开太大。

### 3.4 `.meas` 的归属

`.meas` 也分两类来源：

1. **网表内已有**：原样保留。
2. **外部追加**：`--meas "<card>"`（可重复）或 HTTP `measures: string[]`。

归属规则：

- 按 `.meas` 后的第一个 token 分类：`ac|tran|dc|noise|op|tf|pz`。
- 匹配到某类分析 → 只放进该类分析的派生网表。
- 没有类型 token / 无法分类 → 放进**所有**派生网表，并给
  `warning: untyped measure attached to all analyses`。
- 不翻译方言；LTspice 的 `.meas` 原样给 LTspice，ngspice 的原样给 ngspice。
  跨求解器对比时，调用方负责使用各方言都支持的写法。

### 3.5 预检查（在跑之前）

| 检查 | 行为 |
|---|---|
| 外部分析卡不是已知类型 | 报错并列出合法类型 |
| 求解器 `capabilities.analyses` 不包含该类型 | 报错：哪个 solver 不支持哪个分析 |
| 网表内没有任何分析卡，且外部也没给 | warning：`no analysis directive`，仍按原网表跑（由求解器决定行为） |
| `.control` 块存在（ngspice） | **不拆分**；整份网表作为单个 run，warning |
| `.step` 存在（LTspice native） | 允许拆分；`.step` 保留在每个派生网表里；warning 提示会与分析数相乘 |
| `.meas` 引用的分析类型不存在 | warning（不阻断；求解器可能忽略或报错） |
| 没有任何 `.end` | warning；分析卡追加到文件末尾 |
| 同一 `.meas` 名称重复 | warning；原样透传，由求解器决定覆盖行为 |

预检查只做“语法/能力”层面，不试图判断电路是否收敛、模型是否兼容。

---

## 4. 输出模型

### 4.1 SimRequest

```ts
interface SimRequest {
  circuit: CircuitSource;
  solvers: SolverId[];
  /** 原始分析卡，追加到网表；不替换网表内已有分析 */
  analyses?: string[];
  /** 原始 .meas 卡，追加到网表；按类型归属到分析 */
  measures?: string[];
  timeoutMs?: number;
  maxConcurrency?: number;
  keepArtifacts?: boolean;
}
```

### 4.2 SimResult

```ts
interface SimResult {
  schemaVersion: 1;
  status: 'ok' | 'partial' | 'fail';
  circuit: {
    kind: 'netlist-path' | 'netlist-text';
    name: string;
    sha256: string;
    inlineAnalyses: string[];
    inlineMeasures: number;
    externalAnalyses: string[];
    externalMeasures: number;
  };
  runs: SimRunResult[];
  measurements: SimMeasurement[];
  comparisons?: CrossValidationReport['comparisons'];
  artifacts?: {
    root: string | null;       // 仅 keepArtifacts=true 时非 null
    persisted: boolean;
  };
}

interface SimRunResult {
  solver: SolverId;
  solverVersion: string | null;
  analysisId: string;          // ac#1 / tran#1 / ...
  analysis: string;            // 原始分析卡
  ok: boolean;
  durationMs: number;
  exitCode: number | null;
  warnings: string[];
  error?: string;
  metrics?: SolverMetrics;     // 从 raw 派生的指标
  artifacts?: {
    workDir: string;
    rawPath: string | null;
    logPath: string | null;
  };
}

interface SimMeasurement {
  solver: SolverId;
  analysisId: string;
  name: string;
  value: number;
  unit?: string;
  source: 'inline-meas' | 'external-meas' | 'derived';
  plot?: string;
  variable?: string;
}
```

### 4.3 status 与退出码

| status | 条件 | CLI 退出码 |
|---|---|---|
| `ok` | 所有 run 成功 | 0 |
| `partial` | 部分 run 成功、部分失败 | 1（有失败） |
| `fail` | 全部失败或预检查失败 | 1 |

`partial` 是新增语义：当前 `run` 只要有一个 solver 失败就整体 1；新契约仍返回
其它成功结果，方便 agent 判断“哪个分析/求解器坏了”。

### 4.4 产物策略

- 默认 `keepArtifacts=false`：workDir 清理，`artifacts.root=null`，
  `runs[].artifacts` 不返回可用路径。
- `keepArtifacts=true`：保留本次 run root，返回每个 run 的 raw/log/workDir。
- `measurements` 始终内联，不依赖 raw 文件；agent 不需要读 raw 才能拿结果。

---

## 5. CLI / HTTP 映射

### 5.1 CLI（建议新增 `sim`）

```bash
spicehappy sim circuit.cir \
  -s ltspice,ngspice \
  --analysis ".ac dec 10 1 10Meg" \
  --analysis ".tran 0 10m" \
  --meas ".meas ac f3db WHEN mag(v(out))=0.7079" \
  --jobs 4 --json
```

- `--analysis` / `--meas` 可重复；值按原始卡透传。
- `--jobs` 控制并发；默认 `min(4, cpuCount)`。
- `--keep` 保留 artifacts。
- `--json` 输出 `SimResult`。
- 旧的 `run` 保留为兼容薄壳：内部转成 `SimRequest`，但输出格式暂时不变；
  后续可加 `run --json-v2` 或逐步迁移。

### 5.2 HTTP

```http
POST /sim
{
  "circuit": { "kind": "netlist-path", "path": "C:/work/rc.cir" },
  "solvers": ["ltspice", "ngspice"],
  "analyses": [".ac dec 10 1 10Meg", ".tran 0 10m"],
  "measures": [".meas ac f3db WHEN mag(v(out))=0.7079"],
  "maxConcurrency": 4,
  "keepArtifacts": false
}
```

`POST /run` / `/compare` 保持兼容；内部改为调用 `sim`，响应逐步迁移。

### 5.3 MCP

MCP 的 `sim_run` / `sim_compare` 直接接 `SimRequest/SimResult`：

- `sim_run`：一个 circuit + solvers + analyses/measures。
- `sim_compare`：同一 circuit 的多个 solver，按 `analysisId` 对齐比较。
- `sim_sweep`：参数展开后复用 `SimRequest`。
- 不把 raw 文件路径作为必读产物；measurements 内联。

---

## 6. 实施顺序

1. **契约层**：`SimRequest/SimResult` 类型 + 预检查 + 分析拆分器（纯函数，可单测）。
2. **执行层**：并行任务池 + 每任务独立 workDir + 结果合并；先接 `runOne`，
   再接 `runNetlist`。
3. **CLI `sim`**：`--analysis/--meas/--jobs/--json`；旧 `run/compare/sweep`
   保持可用。
4. **`.meas` 解析**：复用/抽取现有 log 解析，填 `measurements[].source`。
5. **HTTP `/sim`**：与 CLI 共用契约。
6. **源适配**：`.tsc` 已有 `tina-export`（每分析一份网表）；后续可让
   `sim` 直接接 `tina-export`。`.asc` 只做明确报错，不写 parser。
7. **抽象层（最后）**：类型化 AnalysisSpec / MeasureSpec，若确实需要再做。

---

## 7. 开放问题

1. `sim` 是否替代 `run`，还是长期并存？建议新命令 `sim`，`run` 做兼容。
2. 多分析并行时，`.op` 作为其它分析的初始条件是否会改变结果？v1 按独立运行
   处理；如果实测有差异，再决定是否让 `.op` 串行前置。
3. `.control` 块内也可能有分析命令；v1 不拆分，只 warning，是否够？
4. 同一分析类型多张卡（两个 `.ac`）是否允许？建议允许，用 `ac#1/ac#2` 区分。
5. `measures` 的外部卡如果引用了不存在的分析类型，是 warning 还是 error？
   建议 warning（透传优先），但 MCP 可以把 warning 作为结构化 observation。
6. 并发默认值：`min(4, cpuCount)` 是否适合 LTspice？需要实测内存/稳定性。

---

## 附录 A：与当前 `run` 的差异

| 维度 | 当前 `run` | 设计稿 `sim` |
|---|---|---|
| 输入 | 路径 | 路径 / 文本 |
| 分析 | 网表内 | 网表内 + 外部追加 |
| 多分析 | 求解器顺序处理 | 拆分并行 |
| `.meas` | 不直接返回 | 内联 `measurements`（含 source） |
| 输出 | `SolverRunReport[]` | `SimResult` |
| 产物 | 默认清理但返回路径 | 默认不返回可用路径；`keepArtifacts` 才返回 |
| 失败 | 整体 ok/exit 1 | per-run + `partial` |

## 附录 B：`.tsc` / `.asc` 的明确边界

- `.tsc`：`tina-extract` 只提取内嵌模型文本；完整电路/分析需 TINA 导出。
  `sim` v1 不接受 `.tsc`，先 `tina-export` 生成每分析一份网表。
- `.asc`：`sim` v1 不接受；错误信息指向 LTspice 导出网表。
- `.tsm`：不是电路，`decrypt`/`tina-inventory` 处理。
- `.raw`：`compare-raw` 处理，不进入 `sim`。
