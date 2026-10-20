# SpiceHappy 架构与决策

> 本文回答"**为什么这样设计**"与"**模块之间怎么接线**"。
> 操作步骤见各 playbook；开发规范见 [DEVELOPMENT.md](DEVELOPMENT.md)；现状见 [../HANDOVER.md](../HANDOVER.md)。

## 1. 定位

多求解器 SPICE agent 工具链：驱动外部求解器做无头仿真、交叉验证、参数扫描与模型库管理，
经 MCP 暴露给 LLM agent。**不自研求解内核。**

```
模型来源 ──► 模型库管理 ──► 仿真引擎 ──► 测量/交叉验证 ──► 外壳
(TINA挖矿      (加密状态      (LTspice      (测量语义层      (CLI
 spice-crypt    索引/标记)     ngspice       比对引擎         HTTP API
 TINA解密)                     QSPICE)                        MCP[待做])
```

**四条核心价值**（与同类工具链的差异点）：
1. **模型解密闭环**——TI/LTspice/PSpice 加密模型 → 明文 → 任意开源求解器可用
2. **跨求解器交叉验证**——捕捉"收敛但结果错"（LM4562 案例：ngspice 能跑但结果偏）
3. **求解器无关的扫描/MC**——ngspice 无 `.step`，由工具层做参数展开
4. **多层外壳共享同一核心**——CLI / HTTP / MCP 都只是 `core/` 的薄壳

## 2. 分层与依赖规则

```
┌──────────────────────────────────────────────────────────┐
│ 外壳层  cli/  ·  server/  ·  mcp/(待做)                    │
│   职责：参数解析、输出排版、协议适配                          │
│   规则：不含业务逻辑；逻辑一律委托 core                     │
├──────────────────────────────────────────────────────────┤
│ 驱动层  solvers/                                          │
│   职责：定位可执行文件、拼命令行、探测版本、声明能力           │
│   规则：只跟"一个具体求解器"打交道；不做结果解析              │
├──────────────────────────────────────────────────────────┤
│ 核心层  core/                                             │
│   职责：纯逻辑——解析、测量、统计、比对、展开                  │
│   规则：输入数据（Buffer/文本/结构），输出结构；不 spawn 进程  │
│        （例外：core/sim 是唯一的进程运行器，被 core 调用）     │
└──────────────────────────────────────────────────────────┘
```

**依赖方向严格单向**：`外壳 → 驱动 → 核心`。核心层不 import 外壳或驱动。

**判断新代码放哪**：
| 特征 | 落位 |
|---|---|
| 能被 CLI 和 HTTP 同时用 | `core/` |
| 命令行拼装、版本探测、能力声明 | `solvers/<id>.ts` |
| 纯参数解析、输出格式化 | `cli/` 或 `server/` |
| 新外部工具集成（Python 子进程等） | `tools/` + 在 core 里写调用 | 

## 3. 模块地图

```
src/
├── config.ts               路径解析（6 个 resolve* 函数，每个返回 {path, source}）
├── core/
│   ├── sim/run.ts          唯一进程运行器：spawn 求解器、超时、临时目录、产物定位
│   ├── sim/workdir.ts      workDir 所有权登记表 + cleanupWorkDir（生命周期，§5.5）
│   ├── sim/manifest.ts     run manifest：buildManifest/readRunManifest（§5.5）
│   ├── raw/parse.ts        raw 解析器入口 parseRaw(buf, dialectHint)：四方言自动识别
│   ├── raw/types.ts        RawFile / RawPlot / Series 数据结构
│   ├── measure/measure.ts  测量语义层：measureAc / measureTran / findCrossing（时间加权）
│   ├── validate/
│   │   ├── metrics.ts      规范化指标提取（跨求解器可比的中间表示）
│   │   ├── compare.ts      compareSolverMetrics()：四类容差判定（纯函数）
│   │   ├── request.ts      请求参数校验共享层：solver 列表/超时/容差/sweep 规格（§5.6）
│   │   └── run-compare.ts  runOne() / crossValidateByRun()：编排（跑 or 读 raw → 比对）
│   ├── sweep/
│   │   ├── sweep.ts        expandSweep / expandMonteCarlo / parseSpiceValue / 注入器
│   │   ├── run-sweep.ts    runSweep()：双模式编排（native-step / external）
│   │   └── stats.ts        parseSweepLog() / statsOf()：双格式日志解析 + 统计量
│   ├── compat/hspice.ts    HSPICE 方言探测 + 路由预处理（simulate() 接入；§5.6.1）
│   └── tina/
│       ├── tsc.ts          .TSC 二进制里提取内嵌 SPICE 文本
│       └── (tld 索引)       .tld 库索引
├── solvers/
│   ├── types.ts            Solver 接口 + SolverCapabilities + RawFormat
│   ├── registry.ts         SOLVERS 表：id → Solver 实现
│   ├── ltspice.ts          -Run -b；nativeStep=true；raw 可能 f32/f64 混排
│   ├── ngspice.ts          -b -r -o；nativeStep=false（我们外部展开）；.control 支持
│   └── qspice.ts           -r -o；.qraw 格式
├── cli/                    12 个命令（见 README）
└── server/server.ts        HTTP：GET /health / ，POST /sim /run /compare /compare-raw
```

## 4. 求解器后端选型（2026-09-28 定）

**策略：LTspice 主力，ngspice 交叉验证，QSPICE 备选。**

| 维度 | LTspice | ngspice | QSPICE |
|---|---|---|---|
| PSpice 方言（TI 模型） | 原生宽容，无需开关 | 需 `set ngbehavior=ps`（.spiceinit） | 原生（与 LTspice 同源血统） |
| 收敛鲁棒性 | 最强（自动 gmin/source stepping） | 一般；"翻译通过≠结果正确"（LM4562 案例） | 强（新内核） |
| 批处理 | `-Run -b` | `-b -r -o` | `-r -o` |
| raw 格式 | 二进制可变长（f32→f64 自动升级） | ASCII（`\r\n`）/二进制 | .qraw（f64+complex128） |
| 平台 | Windows/macOS | 全平台 | 仅 Windows |
| 原生 `.step` | ✓（扫描用它最快） | ✗（必须外部展开） | ✓ |

### 选型实测依据：TPS62130（12V→3.3V buck，2.4MHz）

用 TINA-TI 加密库解密产物（`TPS62130_TRANS.lib`，762 行 34 子电路）做同一仿真：

- **ngspice**（`ngbehavior=ps`）：全库解析零错误，`.op` 工作点正常（内部逻辑门翻转、
  PG/VOS 动作）；瞬态 2ms 内软启动未完成——**模型能跑但慢**。
- **LTspice**（无任何兼容开关）：同库直接仿真，5ms 瞬态 875 万点 **611 秒**完成，
  **VOUT 稳定 2.37~2.41V、FB 围绕 0.85V 基准 ±1.5% 纹波——闭环调节正确**
  （2.4V 而非 3.3V 是测试电路分压电阻选择，模型行为完全正确）。

结论：解密后的 TINA 加密模型在免费求解器上**完全可用**；LTspice 收敛与速度显著更优，
作为默认后端；ngspice 作为第二意见（两引擎失败集合不重叠，交叉验证有真实价值）。

## 5. 关键接口契约

### 5.1 Solver 接口（`src/solvers/types.ts`）

```ts
interface Solver {
  readonly id: SolverId;              // 'ltspice' | 'ngspice' | 'qspice'
  readonly name: string;
  capabilities: SolverCapabilities;   // 能力声明，编排层据此选策略
  detect(config?): Promise<SolverInfo>;  // 定位可执行文件 + 探版本；永不抛异常
}

interface SolverCapabilities {
  batchMode: boolean;      // 支持无头批处理
  nativeStep: boolean;     // 支持 .step（决定扫描走 native 还是 external）
  controlBlock: boolean;   // 支持 .control（ngspice 独有）
  asciiRaw: boolean;       // 可输出 ASCII raw
  rawFormat: RawFormat;    // 'ltspice-binary'|'ltspice-ascii'|'ngspice'|'qraw'
  analyses: readonly ('.op'|'.tran'|'.ac'|'.dc'|'.noise'|'.tf'|'.pz')[];
}
```

**设计要点**：
- `detect()` **永不抛异常**——不可用时返回 `available:false` + `problems[]`，
  让编排层能一次检查全部求解器并给出完整诊断（而不是第一个失败就中断）。
- **能力声明驱动策略**：`nativeStep` 决定扫描模式；`rawFormat` 决定解析方言。
  新增求解器 = 实现接口 + 注册 + 声明能力，编排层不改。
- **版本探测子进程必须带超时**（审计 §7）：ngspice `-v` 15s；LTspice 读 PE
  VersionInfo 用 `pwsh -NoProfile`（PS 5.1 禁用，见 DEVELOPMENT.md §1）10s。
  探测失败只降级 `version: null`，不阻塞可用性判定；探测执行器可注入（测试无子进程）。

### 5.2 路径解析链（`src/config.ts`）

所有外部依赖路径走统一的**三级解析**，且**返回来源标注**：

```
优先 config（spicehappy.json / --config）
  → 次之 env（SPICEHAPPY_* 环境变量）
  → 兜底 bundled（项目内默认位置 / 系统默认安装路径）
```

```ts
interface ResolvedPath {
  path: string | null;
  source: 'config' | 'env' | 'bundled' | 'missing';
}
```

**为什么返回 source**：`doctor` 要能回答"这个路径是从哪来的"——排查"配置没生效"
类问题时，只报路径不够，必须能看出是哪一级提供的。`resolveXxxDetailed()` 返回详情，
`resolveXxx()` 是其便捷包装（只取 path）。

### 5.3 进程运行契约（`src/core/sim/run.ts`）

`runNetlist(solverId, exePath, netlistPath, opts)` 是所有求解器调用的**唯一入口**：

| 职责 | 实现 |
|---|---|
| 超时 | `opts.timeoutMs`，超时杀进程并标记 `timedOut: true` |
| 临时工作目录 | `opts.workDir` 指定（调用方拥有，永不清理）；不指定则创建临时目录（默认清理，见 §5.5） |
| 产物定位 | 返回 `.raw` / `.log` 的绝对路径（找不到则为 null） |
| 退出码 | 原样返回 `exitCode` + stdout + stderr |
| run manifest | 每次运行（含失败/超时/中止）写 `spicehappy-run.json`（见 §5.5） |
| 依赖随行 | 相对 `.include/.lib` 按解析根（`opts.includeRoot`，默认网表所在目录）复制进 workDir |

**为什么收敛到单一入口**：三个求解器的命令行差异封装在各自的 `Solver` 实现里，
但"如何安全地跑一个子进程"是共通的——超时/清理/产物定位只写一次。

### 5.4 错误模型

| 层 | 策略 |
|---|---|
| `detect()` | 不抛；返回 `problems[]` |
| `core/` 纯函数 | 抛 `Error`，消息含上下文（哪个文件、哪个阶段） |
| `runNetlist()` | 不抛；返回 `ok: false` + 诊断（求解器失败是**预期内的正常结果**） |
| 编排层 | 失败附输出尾部（stdout/stderr 最后几行）便于诊断 |
| CLI | 捕获后打印可读消息 + 非零退出码 |
| MCP（待做） | 结构化 error `{code, message, stage, retryable}`，见 §9 |

**原则**：可预期的失败（求解器不收敛、文件不存在）用返回值；不可预期的
（编程错误、IO 异常）用异常。不要把"求解器不收敛"当异常。

### 5.5 workDir 生命周期与 run manifest（2026-10-08，审计 §5.5）

**问题**（2026-10-03 审计 §5.5）：`keepWorkDir` 被层层传递但无消费逻辑，注释声称
默认临时目录会清理、实际从不清理（%TEMP% 无限累积）；run 无身份记录；
native sweep 把注入的 `*__sweep.cir` 与 raw/log 写进**网表所在目录**（污染输入、
覆盖同名文件、并发扫描互踩）。

**所有权模型**（`src/core/sim/workdir.ts`）：

| workDir 来源 | 登记 | 清理责任 |
|---|---|---|
| `runNetlist` 自建默认临时目录，未 `keepWorkDir` | 登记 | 产物消费方调 `cleanupWorkDir(result)` |
| `runNetlist` 自建默认临时目录，`keepWorkDir: true` | 不登记 | 无（保留给调用方，`--keep` 语义兑现） |
| 调用方 `opts.workDir` 指定 | **永不登记** | 调用方（`cleanupWorkDir` 对其恒为 no-op） |
| `runSweep` 自建的 `workRoot`（未 keep） | 登记 | 顶层调用方（CLI finally）；runSweep 抛错路径自清 |

**清理时机 = 消费完成之后，而不是 runNetlist 返回之前**。曾考虑在 `runNetlist`
内部删除，但 `RunResult.rawPath/logPath` 指向 workDir 内文件、是返回契约的一部分，
返回即删会让所有消费方（`runResultToSummary` 解析 raw、CLI 打印路径、HTTP 响应）
拿到失效路径——删除必须是消费方的显式动作。接线点：

- CLI `run`：报告产出后 finally 清理（`tests/run-lifecycle.test.ts` 锁定）
- `runOne` / `crossValidateByRun`（core 编排层，同时服务 CLI compare 与 HTTP）：
  raw 解析成指标后 finally 清理
- CLI `sweep`：报告打印后 finally 清 `workRoot`

语义后果（文档化妥协）：未 keep 时报告里的 raw/log/workDir 路径是**溯源记录**
（目录已清理）；需要留存产物用 `--keep`。HTTP `/run`、`/compare` 响应中的路径同理
（响应体已含解析出的测量/指标数据，路径非取数契约——服务器无按路径取 raw 的端点）。

**run manifest**（`src/core/sim/manifest.ts`）：每次运行在 workDir 写
`spicehappy-run.json`——`manifestVersion / createdAt / solverId / solverExe / ok /
exitCode / timedOut / aborted / durationMs / netlist{name,sha256} /
raw{log,deps}{name,bytes,sha256}`，成功/失败/超时/中止都写（失败也要可审计）；
复用 workDir 时 stale manifest 与 stale raw/log 一同预清（不把上一次记录当本次）。
读取：`readRunManifest(workDir)`；纯函数 `buildManifest` 供单测锁定字段形态。
manifest 随 workDir 生命周期存亡——持久的 run 记录属于未来的 jobs 设施，先不做。

**native sweep 隔离**（`src/core/sweep/run-sweep.ts`）：注入网表写工具临时
`workRoot`（不再写输入目录），以 `workDir: workRoot` 走 `runNetlist` 常规复制/产物
机制；新增 `RunOptions.includeRoot`（可选字段）把相对 `.include/.lib` 的解析根指回
原输入目录，依赖仍随行复制（外部展开的实例化网表同理，此前其相对 include 会静默丢失）。

**实测依据**（2026-10-08，本机 LTspice 26.0.2.1 / ngspice-46）：

- CLI 连跑 2 次 native sweep + 1 次 run + 1 次 compare：`%TEMP%` 对应前缀目录数
  不变（5→5 / 18→18 / 131→131 / 12→12），`examples/sweep/` `git status` 干净
  （修复前每次 sweep 在输入目录多出 `rc_sweep__sweep.net/.raw/.log`）
- `--keep` 保留目录含 raw/log/manifest；manifest 的 raw 哈希与实际文件一致
  （`tests/sweep-native-ltspice.test.ts` 端到端断言）
- 真实 native sweep 2 点 f3db 比 10.0（理论 1/R），回归 148 项全绿（127→148）

### 5.6 请求参数校验共享层（2026-10-08，审计 §8）

**问题**（2026-10-03 审计 §8）：HTTP `readJsonBody` 的 1 MB 上限与默认 loopback
值得保留，但不是完整 schema 校验；更早的根因是**校验逻辑从未有过共享层**——
CLI 三个命令各写一套，HTTP 又一套，行为已经分叉：

| 分叉点 | 修复前 |
|---|---|
| disabled solver | `run` 显式报错；`compare` 不查（硬跑）；HTTP `/run` 不查、`/compare` 静默过滤 |
| timeout | 一律 `Number()` 强转：`'abc'`→NaN、`'1e999'`→Infinity 静默放行，无范围上限 |
| tolerances | 只 `JSON.parse`：字符串值/负数/未知字段流进比对引擎 |
| MC runs/seed/distribution | `Number()` 强转深处才炸；未知 distribution 静默按 uniform |

**方案**：`core/validate/request.ts`，纯同步、无 IO 的校验/解析层，CLI 与未来
HTTP/MCP 共用同一函数（外壳层只做传输：CLI flag / JSON body）：

| 函数 | 契约 |
|---|---|
| `parseSolverList(spec, config, {context})` | 逗号列表 **或 JSON 字符串数组**（HTTP body）大小写/空白宽容；`all`=所有 enabled；未知 id 报错列全合法值；**显式 disabled 报错**；去重保序；结果为空报错 |
| `parseSimSolverList(spec, config, {context})` | `/sim` 专用：在上一行语义上加内置 `native`（不参与 enabled 配置）；`native` 只允许走 `/sim` |
| `parseSolverId(raw, {flag})` | 单值（`--ref` / HTTP `reference`）：未知/非字符串报错 |
| `parseTimeoutMs(raw)` | 有限正数 ≤ 24h（`MAX_TIMEOUT_MS`）；接受 string（CLI）/number（JSON body），其他类型报错 |
| `parsePositiveInt(raw, {max})` / `parseSeed(raw)` | runs/maxConcurrency 正整数 ≤ 100k；seed ∈ [0, 2^32]（LCG 字宽） |
| `parseTolerances(raw)` | JSON 字符串或对象 → `Partial<Tolerances>`；逐字段有限正数；未知字段报错 |
| `parseStringArray(raw, {flag})` / `parseBooleanField(raw, {flag})` | HTTP body 的 `analyses`/`measures`/`keepArtifacts` 类型校验 |
| `parseSweepSpec` / `parseMcSpec` / `parseDistribution` | 自 `cli/sweep.ts` 迁入（纯函数属 core）；tol ≥ 0、distribution 未知值报错 |

**disabled solver 的统一语义**：点名要某个求解器（`-s qspice`）而它在
`spicehappy.json` 里 `enabled:false` → **报错**并指路（enable it or remove it
from the request）。静默跳过（HTTP `/compare` 旧行为）会让调用方以为跑了三个
引擎实际只跑两个，交叉验证结论失真；硬跑（CLI compare 旧行为）则无视用户的
分层部署决定。`all` 仍然只展开 enabled 集合。

**依赖方向说明**：本模块 import `config.js`（`isSolverEnabled`）与
`solvers/types.js`（id 表）——与 `run-compare.ts` import 注册表同属编排级例外，
不引入求解器实例。注意 `validate/` 目录有两个含义：`request.ts` 是**输入参数
校验**，metrics/compare/run-compare 是**结果交叉验证**。

**实测**（2026-10-08，本机）：`run -s qspice`（config 禁用）与 `compare -s
qspice,ltspice` 报同一函数产出的同形错误；`sweep --timeout abc` 入口即报
`--timeout must be a finite positive number of milliseconds`；正路径 run/doctor
输出不变（LTspice version 26.0.2.1）。回归 178 项全绿（148→178）。

**HTTP 接入（2026-10-20，审计 P2-2 修复）**：`src/server/server.ts` 的 4 个 POST
路由（`/sim`、`/run`、`/compare`、`/compare-raw`）已全部改为调用本层——壳里只剩
JSON 形状判定（`circuit`/`files`/`netlist` 结构、未知字段拒绝）与文件存在性检查；
solver 列表、`reference`、`tolerances`、`timeoutMs`、`maxConcurrency`、`keepArtifacts`
的语义与 CLI 同源。行为变化（均为审计要求）：

- disabled solver 不再静默过滤（`/compare` 旧行为），统一报错并指路 `solvers.<id>.enabled`；
- `reference` 必须是合法 solver id 且在本次比较的 solver 集合内；
- `tolerances` 逐字段有限正数 + 未知字段报错；
- `native` 只允许走 `/sim`（`/run`、`/compare` 明确指路，而不是 "unknown solver"）；
- 校验失败 → **结构化 400**：`{ error, code:"invalid_request", details:[{field,message}] }`；
  多个字段同时非法一次返回（不挤牙膏）；请求体非法 JSON/非对象 → `body` detail；
  超 1 MB → 413 `payload_too_large`；未匹配路由 → 404 `not_found`；其他异常 → 500。
- `startServer()` 导出（port `'0'` = 临时端口）供测试 in-process 起停，测试
  `tests/server.test.ts` 32 例覆盖上述全部契约；**注**：v0.3.0 不存在 `/sweep`
  HTTP 路由（扫描只在 CLI/MCP），本次未新增端点。


## 6. raw 解析注意事项（本机实测）

- LTspice raw 是**可变长记录**：时间步不均匀处 f32 自动升级 f64，
  固定 stride 读取**必错位**。对策：大仿真一律 `-ascii` + 逐行流式扫描
  （数据从 `Values:\r\n` 后开始，每点 `idx\t\ttime` + N 值行）。
- ngspice-46 Windows 默认 ASCII raw（探针多时必然），`\r\n` 换行。
- LTspice AC 频率轴以复数形式存储（虚部 0），测量层已归一化。
- QSPICE .qraw：文本头 + 二进制（AC: freq f64 + complex128 值）。
- `.options plotwinsize=0` 必须写，否则默认有损压缩导致解析错位。

### 5.6.1 HSPICE 路由（2026-10-20，task-14）

`sim`/HTTP/MCP 的 `solvers` 接受伪 id `hspice`（`SimRequestedSolverId`）。`simulate()` 的编排：

1. 读网表后调 `routeHspiceToNgspice()`（`core/compat/hspice.ts`）做方言检测；
2. 可安全映射的差异预处理：`.OPTION`→`.OPTIONS`、剔除 `.PROBE`/`.WIDTH`（raw 波形覆盖）、整行 `$`→`*`；
3. `.ALTER` / `.PROT`/`.UNPROT` / `.TRAN ... SWEEP` 无 ngspice 等价语义 → **fail-closed**（不静默剔除/换后端）；
4. 交给 **ngspice** 执行（ngspice-46 实测会自动进入 "Compatibility modes selected: hs"）；`SimRunResult.solver='ngspice'`，并带 `routedFrom:'hspice'`；路由 warning 进 `warnings`；
5. 未检测到 HSPICE 方言却请求 `hspice` → 全部 run fail-closed，`status='fail'`。

实测：最小 HSPICE 网表（`.option post`/`.probe`/`$` 注释/PULSE/`.tran`）经路由后 ngspice 正常出 raw + `.meas`；
`.ALTER` 在 ngspice 报 "unimplemented dot command"，故必须前置拦截。回归见 `tests/sim-hspice-route.test.ts`。

**边界（2026-10-20 复核，详见 [`hspice-coverage.md`](hspice-coverage.md)）**：

- **单引擎**：`hspice` 是路由请求 id，不是后端；每个 run 只有 ngspice 执行（`run.solver` 只可能
  `ngspice`，`routedFrom='hspice'`）；native 仅在 `solvers` 显式包含时作为**独立 run**参与；
  `hspice,ngspice` 同时请求会被去重为一个后端（自比无意义）。**不是模型混合仿真**——模型
  `.model`/`.subckt`/`.include`/`.lib` 原样交给 ngspice 解析，不转换、不逐模型选引擎。
- **检测信号 6 类**：`.lib <file> <corner>`、AGAUSS/AGAUSSN/GOOGLE/AVERAGE/SD=、`.ALTER`、
  `.PROT|.UNPROT`、单数 `.OPTION`、`.TRAN ... SWEEP`（`^` 行首锚定）。`$` 注释/`.PROBE`/`.WIDTH`
  **不是**检测信号（只在已路由后做整行 `$`→`*` 转换）；`.option` 与 `.options` 同时出现会抑制
  单数信号（实测假阴性）。
- **未拦截的静默风险**：`.FUNC`（未求值，参数静默变 0）、`.MACRO`（未展开，X 调用产生奇异
  节点但 run 仍可能 `ok`）不在拒绝清单；`.STEP`、`.DC ... SWEEP`、行内 `$` 注释靠 ngspice
  非零退出暴露（可见失败，非统一 fail-closed 文案）。模型 LEVEL 由 ngspice 原生实现
  （LEVEL=49 → BSIM3.3、LEVEL=54 实测可跑；HSPICE 专有模型/`.PROT` 加密段不支持）。
- **量化**：`tests/hspice-detect.test.ts` 4 项 + `tests/sim-hspice-route.test.ts` 9 项（含 2 个真实
  ngspice e2e）；44 个合成样例矩阵 + 15 个定向探针，明细与失败清单见覆盖文档。

### 5.7 性能基线（2026-10-20，task-22）

`bench/` 是随仓库维护的性能套件（`node bench/run-bench.mjs`，只测 `npm run build` 后的 dist），
覆盖 CLI 冷启动（dist vs tsx）、native RC 1k/5k 节点的 parse/engine/analyze/simulate 分层、
外部求解器小电路（含最小 `.op` 进程启动地板）、native MC 100 样本 / ngspice 外部扫描 100 点、
MCP `initialize`+`tools/list`。每个场景校验运行成功后才计时；结果写 JSON，`bench/baseline.json`
是本机参考基线（跨机不可直接比）。

实测（本机，v0.5.0 dist；交叉 A/B 或 min-of-repeats，细节见 `audit/exec/perf-baseline.md`）：

| 项 | 优化前 | 优化后 |
|---|---|---|
| CLI `--version` 冷启动（dist） | 307 ms | **116 ms**（Node 地板 ~105 ms） |
| native 5k RC `.ac` 61 点（engine） | 536 ms | **221 ms** |
| native 5k RC `.tran` 20 步（engine） | 99 ms | **29 ms** |
| native 5k `simulate` 端到端 AC / TRAN | 627 / 135 ms | **261 / 59 ms** |
| ngspice 小电路（`-b`） | — | 59–63 ms（其中 ~57 ms 是进程启动地板） |
| LTspice 小电路（`-Run -b`） | — | ~631–648 ms（几乎全是进程启动地板） |
| MCP `tools/list` 往返 | — | 1–2 ms |

关键决策与依据：
1. **CLI 命令实现惰性加载**（`src/cli/index.ts`）：`--version`/`--help` 只加载 commander + version，
   其余命令在 action 内 `await import()`。依据：优化前冷启动的 ~200 ms 是静态 import 整条工具链
   （solver registry/HTTP server/MCP SDK+zod/TSC parser），与命令执行无关；优化后到 Node 启动地板。
2. **native 引擎热路径**（`src/core/native/circuit.ts`）：节点去重从 `Array.includes`（O(nodes²)）
   改为 Set（保持首次出现顺序）；CSC 矩阵累积改槽位 Map + 扁平数组 + 计数排序；
   AC 装配的节点/支路索引按电路缓存一次。依据：5k profile 中构造器 47%、AC 装配 50%。
   输出 CSC 结构不变，全部原生/契约/对拍测试通过。
3. **不做**：WASM 复数 LU 的每频点分解（需要扩 C ABI 复用 symbolic factorization，风险/收益不符）；
   MCP SDK 与 Node 启动成本（结构性地板）；外部求解器进程启动（第三方行为）。

#### 二阶段（2026-10-20，task-25）：AC 位置表直写 + MCP catalog 按需加载

在一阶段（221 ms）基础上继续：native 5k `.ac` engine **199.8→115.2 ms（1.73x）**、`simulate`
端到端 **222.8→161.1 ms（1.38x）**；MCP 冷 `initialize` **297.4→275.6 ms**（`tools/list` 仍 1 ms）。
细节与逐位对比证据见 `audit/exec/perf-phase2.md`。

4. **AC 装配位置表直写**（`src/core/native/circuit.ts`）：第 1 频点仍用 builder 建立 CSC，
   随后缓存 `key→data 位置` 与 `indptr/indices`；把 MNA stamp 拆成"频率无关常量"
   （R/支路/E-G-F-H 增益/V-I 源 RHS → 预计算 `baseRe/baseIm`、`zRe/zIm`）与"每频点变量"
   （只有 C/L 导纳）。每频点只做 `base 拷贝 + C/L 写入 + WASM 分解/求解`，无 Map、无 COO、无排序。
   安全兜底：用第 1 频点矩阵逐元素校验（位置缺失/数值不匹配即回退原 builder 路径）。
   实测输出与优化前**逐位相同**（5k 梯形 610,244/610,244 个样本完全相等，CSC 结构一致）。
5. **MCP catalog 工具实现按需加载**（`src/mcp/registry.ts`）：`tools/models/measure/jobs`
   从静态 import 改为 handler 内动态 import（type-only import 保留类型），`registry` 模块加载
   27.8→2.2 ms，工具实现延迟到首次调用（15.7 ms 一次性）；暴露面与 schema 不变（仍 5 工具）。
   冷启动剩余为结构性地板：Node ~100 + MCP SDK ~86 + zod ~63 ms。
6. **符号复用 ABI 已落地（v0.10.0）**：5k AC 复测中 WASM 复数 LU 占 engine 墙钟 ~74.6%。
   C ABI 增加 `slu_analyze_c`/`slu_factor_c`/`slu_pattern_*`，TS 侧
   `analyzePatternComplex?`/`factorizeNumericComplex?` + `NativeCircuit.solveAc()` 快路径，
   ABI 失败一次性回退。本机 emsdk 下载被网络阻断，改为 **GitHub Actions 构建**
   （`.github/workflows/wasm-prototype.yml` + `wasm/build-prototype-ci.sh`，runner 上
   setup-emsdk 6.0.12 + Eigen 3.4.0），产物校验后落入 `wasm/dist` 并更新 `wasm/PINS.json`。
   同机 A/B：5k `.ac` engine **121.4→82.2 ms（1.48×）**、analyze **178.8→118.6 ms（1.51×）**。
   真实产物暴露并修复了两处 ABI 问题（`info()` 需先 factorize 设置 `m_isInitialized`；
   caller→Eigen 值位置必须用 compressed-column 全局索引，`InnerIterator::index()` 是行号）。
   详见 `audit/exec/perf-wasm-lu-spike.md`、`docs/wasm-solver-design.md §9`。

#### 三阶段（2026-10-20，task-35）：MCP 冷启动 243.5→193.4 ms（−20.6%）

在二阶段（275.6 ms）基础上继续压缩 `spicehappy mcp` 的启动热路径，保持 5 个暴露工具与 16 项
catalog 不变：

6. **CJS 互操作层**（`src/mcp/interop.ts`）：用 `createRequire` 加载 SDK 与 zod 的官方 CJS 构建，
   避开 ESM 逐模块 loader 开销，并保证业务代码与 SDK 共用同一份 zod 实例（避免双份 ~50 ms）。
7. **catalog zod schema 惰性化**（`src/mcp/registry.ts`）：16 条 schema 改为首次访问构造并缓存；
   describe 的 JSON Schema 与 call 的 `z.object` 各缓存一次；search 完全不需要 schema。
8. **轻量 protocol server**（`src/mcp/protocol-server.ts`）：直接基于 SDK `Protocol` 类实现
   initialize/initialized/tools/list/tools/call，跳过 `McpServer` 的 AJV validator 与注册开销；
   错误形态（isError/issues/code）、未知工具、tools/list JSON Schema 转换与 McpServer 对齐，
   由 34 个 MCP 测试覆盖。
9. **A/B（同机，min-of-medians）**：spawn→initialize **243.5→193.4 ms**；`tools/list` 首次
   5.5→8.4 ms（JSON Schema 延迟到首次 list 生成；后续调用缓存）；describe/call 首次持平。
   进一步压缩需自研 JSON-RPC/stdin 解析层（收益有限、协议风险高），本版不做。详见
   `audit/exec/perf-mcp-coldstart.md` 与 `bench/profile-mcp-cold.mjs`。

#### 四阶段（2026-10-20，v0.10.0）：WASM 复数 LU 符号复用落地

符号复用 ABI 从设计/patch 走向**真实产物**：本机 emsdk 网络受阻，改用 GitHub-hosted
Ubuntu runner 构建（`mymindstorm/setup-emsdk@v14` 固定 6.0.12 + Eigen 3.4.0 tag，产物经
`wasm/verify-pins.mjs` 校验）。原型产物先以 `SPICEHAPPY_WASM_DIST` A/B，确认正确性后落入
`wasm/dist` 并更新 `wasm/PINS.json`（新增 exports 与 bytes/sha256）。

- **同机 A/B（v0.9 基线 vs v0.10）**：5k RC `.ac` engine **121.4→82.2 ms（1.48×）**；
  analyze **178.8→118.6 ms（1.51×）**；全套 58 files / 623 tests 保持绿。
- **真实产物暴露的 ABI 修复**（spike 的原生 Eigen 代理未覆盖）：
  1. `SparseLU::info()` 断言 `m_isInitialized`，而该标志由 `factorize()` 设置——`analyzePattern`
     后必须先做一次 numeric factorization（首频点值）再查 `info()`，否则 abort；
  2. caller CSC 位置→Eigen value 位置必须用 **compressed-column 全局索引**
     （`outerIndexPtr()[j] + 列内 offset`）；`InnerIterator::index()` 返回的是行号，会让多列
     矩阵值错位（表现为 `f3db=NaN`、2×2 探针 x0=0.2 而非 0.25）；
  3. 首频点显式零不进入 Eigen 存储：`g_pos` 记录映射，先前零位置后变非零时 `slu_factor_c`
     返回 5，调用层一次性回退完整分解（`complexSymbolicBroken`），保证不产生错误结果。
- **构建可复现**：`.github/workflows/wasm-prototype.yml` + `wasm/build-prototype-ci.sh`；
  `wasm/build-symbolic-prototype.ps1` 保留给本机有 emsdk 的环境。

## 7. 里程碑设计与实测（M2/M3）

### 7.1 交叉验证引擎（M2）

```
core/validate/metrics.ts      规范化指标提取（AC→增益/带宽/相位；Tran/OP→幅值/统计）
core/validate/compare.ts      compareSolverMetrics()：四类容差判定（纯函数）
core/validate/run-compare.ts  runOne() / crossValidateByRun()：编排
cli/compare.ts                spicehappy compare / compare-raw
server/server.ts              POST /sim /run /compare /compare-raw（全部走 request.ts 共享校验）
```

**容差四类**：dB 绝对（±0.5dB）、相位绝对（±5°）、频率相对（±5%）、
幅值相对（±1% 或绝对 1e-6）。可用 `--tolerances '{"gainDbAbs":0.3}'` 覆盖。

**两个关键实现决策**：
1. **瞬态 mean/rms 用时间加权积分**（∫v dt/∫dt）而非算术平均——
   不同求解器存储点数不同，算术平均不可跨求解器比对（实测差 2-5%，
   时间加权后 18/18 指标全过）。
2. **空比对判 warn 不判 pass**——图种类不匹配（AC vs tran）时不能静默通过。

### 7.2 参数扫描 / 蒙特卡洛（M2）

**双模式**（自动选择，`--external` 可强制）：

| 模式 | 触发 | 机制 |
|---|---|---|
| native-step | 求解器支持 `.step` 且为纯扫描 | 注入 `.step`，**一次启动跑完** |
| external | MC / 求解器无 `.step` / `--external` | 每组合一个网表分别跑 |

**设计要点**：
- **确定性 LCG 采样**替代 LTspice `rand()`——后者每次运行结果不同，无法复现。
  Box-Muller 支持正态分布；同 `--seed` 完美复现。
- **目录隔离（2026-10-08，审计 §5.5）**：native 注入网表与 external 逐组合网表
  都写工具临时 `workRoot`，输入目录零写入；相对 `.include` 经 `includeRoot`
  按原输入目录解析随行（详见 §5.5）。
- 外部展开前**剥离网表里已有的 `.step` 与同名 `.param`**（否则冲突报错）。
- 统计量：mean / σ / CV / min / max / range / 3σ 区间 / 离群点步骤号。
- `.meas` 日志有两种格式（`.step` 表格 / 单次逐行），解析器同时支持；
  `WHEN` 型取 `AT <x>` 的值（横轴位置），`FIND` 型取表达式值。
  **2026-10-20 修正**：LTspice 24.x 的 `WHEN` 型失败时打印窗口回退哨兵 `999999`
  （exit 0 且无 warning）；带 `at` 列的 FIND 表取最后一列（横轴）。解析层把
  `999999`/FROM-TO 回退表/`FAIL'ed`/QSPICE `nan` 统一视为无效测量，不写入 samples
  并上抛 `SweepReport.warnings`（`docs/measurement-playbook.md` §`.meas` 的坑 5）。
- 实测精度：RC 扫 R 7 点与理论误差 **<0.3%**（AC 网格分辨率限制）。

### 7.3 模型解密（M3）

```
CLI: decrypt（统一入口，自动识别格式并路由）
  ├── PSpice/LTspice 加密 → spice-crypt（子进程，AGPL 隔离）
  ├── TINA 加密库        → 纯静态 Blowfish-CBC（core/tina/static-decrypt.ts）
  └── TINA .TSM 宏容器   → 网表提取（core/tina/tsm.ts）
TINA 原理图内嵌模型      → tina-extract（core/tina/tsc.ts）
```

**为什么 spice-crypt 走子进程而非移植**：它是 AGPL-3.0，进程隔离调用保持许可边界
（不传染本项目的 MIT 许可）。

**为什么 TINA 解密不再用 Frida**：2026-10-17 逆向确认加密算法是标准
Blowfish-CBC（key = RIPEMD-256(镜像内 40B 常量)，IV 常量），2026-10-19 补齐
尾部 CFB8 收尾后 388/388 库可离线解密。Frida 截获（原“每文件密钥流密码、
算法不可行”的结论）仅保留为 `tina-decrypt` 的兜底路径
（详见 [tina-research.md](tina-research.md)）。

**为什么 TINA-TI 不做仿真后端**：命令行/批处理是商业版 TINA v12+ 独有功能，
TINA-TI（引擎冻结 v9.3）无 CLI/COM/脚本接口，`.TSC` 为封闭二进制格式。

### 7.3.1 TINA 私有模型转换（v0.8.0 CLI 产品化，task-30）

```
CLI: models convert（TINA 私有引擎模型 → 标准 SPICE；纯离线，无 TINA/Frida）
  ├── Python 解析：config.python > env SPICEHAPPY_PYTHON > PATH（python/python3）
  ├── bundled 工具：tools/tina-private-convert/tina_private_convert.py（子进程，stdlib-only）
  ├── 方言：pspice（默认，保留 IF/LIMIT/VSWITCH/PARAMS:）| ngspice（IF→三元、LIMIT→min/max、VSWITCH→SW）
  └── 输出：<stem>.converted[.ngspice].lib + <stem>.converted[.ngspice].report.json（blocks/rejected/warnings）
```

**fail-closed 路由**：默认 `--on-unsupported reject-file`——出现 TINA 引擎原语
（VCO/CNTN）、未知 `LOGICFUNC`、未定义子电路等不可转换块时**不写网表、退出码非零**；
`--on-unsupported warn` 才写"可转换子集"，并把 rejected/warnings 明确列在报告与 stderr
（不静默造假）。实测：`TPS61020_AVG.lib` 8/8 块完整转换且 ngspice 可跑；`TINA_SMPSM.lib`
pspice 16/21、ngspice 7/21 子集；`TPS61000.lib`/`TPS61020_TRANS.lib` 等 VCO 链
fail-closed（详见 `audit/exec/research-private-model-conversion.md`、CLI 回归
`tests/models-convert-cli.test.ts`）。

## 7b. TINA 加密库纯静态解密（2026-10-19 集成）

算法（TINA-RE 仓库 Ghidra 静态逆向 + 地面真值验证，跨 4 次独立运行一致）：

- 文件 = `<Encrypted Library>\n\r`（21B 头）+ 密文
- key = RIPEMD-256(镜像 40B 常量串 @ RVA 0x58FAD0)；IV = `864d93cd4b27e92d`
- 整块区：标准 **Blowfish-CBC**（pt_b = D(ct_b) ⊕ ct_{b-1}）
- 尾部不满 8B：DEC 引擎 **CFB8 字节流收尾**（P* = C* ⊕ E(上一密文块)[0:len]）
  ——"直通"假设曾致 22/388 库尾部 `.ENDS` 丢失，2026-10-19 实证修正

实现（`src/core/tina/`）：blowfish.ts（纯 TS，π 常数取自镜像全局 0xA1B0DC/
0xA1C0DC，与 pycryptodome 对拍逐位一致——Node 的 OpenSSL 3 已移除 bf-*）、
ripemd256.ts、static-decrypt.ts（加解密互逆）。**离线毫秒级，零 TINA 运行时依赖**
——tina-issues #9（不杀用户进程）对解密路径不再构成约束。

CLI：`decrypt <file>` 自动路由（TINA 加密 / .TSM / PSpice / LTspice）；
`tina-decrypt <model|all|file.lib>` 支持型号、全量 SPICELIB 与直接文件路径，
前两者不需要 TINA 安装，静态找不到型号时才回退 Frida 触发链。

TSM（OBSS 宏容器，tsm.ts）：明文容器无加密，提取 `.SUBCKT..ENDS` 网表；
`decrypt` 自动识别 OBSS 魔数，默认导出 `.cir`（网表），符号宏导出全部文本记录。

验证：388/388 加密库全解 + 配平 462+21、DAC882X 与运行时捕获 11626/11626
逐字节一致、ngspice 抽验零 error；`tina-decrypt --check`（`core/tina/verify.ts`）
检查长度不变式、`.SUBCKT/.ENDS` 配平与单行文本纯度，`--allow-known` 放行
TINA 9.3.150 的 4 个文件本体异常（本机 `all --check --allow-known`：485 libs /
4 warnings / 0 fail）。回归 `tests/tina-static.test.ts`（17 项，含官方/对拍向量、
CFB8 尾部往返、真实库 sha256 对账与真实 TSM 基准，均 skip-able）、
`tests/tina-verify.test.ts`、`tests/tina-cli.test.ts`（TSM 默认 `.cir` +
`tina-decrypt` 文件路径/`--check`）与 `tests/tina-safety.test.ts`（禁止 /IM 批量杀进程）。

## 7c. LTspice `.asc` 原理图导入（v1.1：平面图 + X 子电路 + 总线 + 多页，2026-10-20）

模块：`src/core/import/ltspice-asc.ts`；CLI：`schematic` 命令 + `sim/run/compare/sweep`
按扩展名自动识别（`src/cli/netlist-input.ts` 先转换并物化临时网表，命令结束清理）。
v1.1 的 X 子电路 / 总线 / 多页语义均用本机 LTspice `-netlist` 逐行 oracle 校准，
并用 `-Run -b` 直跑 vs 转换网表做 e2e 指标对拍。

### 记录解析

| .asc 记录 | 处理 |
|---|---|
| `SYMBOL <type> <x> <y> <ORIENT>` | 器件；`ORIENT` ∈ R0/R90/R180/R270/M0/M90/M180/M270；**块符号**（`.asy` 无 Prefix）→ 跨文件层次子图（v0.9） |
| `SYMATTR InstName/Value/Value2/SpiceLine/SpiceLine2` | 器件名 / 值。值 = 四者顺序拼接（Value2 既可能是 `AC 1`，也可能是长 PWL 的续行） |
| `SYMATTR SpiceModel/ModelFile` | Prefix X 子电路：模型名 / 模型库文件（v1.1） |
| `WIRE x1 y1 x2 y2` | 导线；端点/内部 T 型结点连接（正交线段，v1 语义保留） |
| `FLAG x y <name>` | 命名网络；`0` = 地；`B[0:7]`/`B[0..7]` = 总线标签；`B[i]` = 单比特成员网络（v1.1） |
| `BUSTAP x1 y1 x2 y2` | 总线分支：一端在总线图形上，另一端接成员线（v1.1） |
| `TEXT x y <align> <size> !<directive>` | SPICE 指令（去掉 `!`；字面 `\n` 拆成多条卡片；`!;`/`!*` 视为注释） |
| 多个 `SHEET` | 同文件多页 → 平面化合并（v1.1；跨页只通过 FLAG 名连接） |
| `IOPIN` | 层次子图端口（与同坐标 FLAG 配对，v0.9）；顶层原理图单独导入时仍是端口 → HIERARCHY |
| `WINDOW/LINE/RECTANGLE/CIRCLE/ARC/DATAFLAG` | 忽略（`WINDOW` 不切断属性归属） |

### 坐标与符号

- 引脚坐标 = `SYMBOL 锚点 + 朝向变换(局部 PIN 坐标)`；局部坐标取 `.asy` 的
  `PIN x y …` + `PINATTR SpiceOrder`。朝向矩阵（**对 5934 个语料实例实测**，
  导线端点/线段/FLAG 命中率）：

  | token | 变换 | 命中率 |
  |---|---|---|
  | R0 | (x, y) | 99.6% |
  | R90 | (−y, x) | 100% |
  | R180 | (−x, −y) | 100% |
  | R270 | (y, −x) | 99.8% |
  | M0 | (−x, y) | 100% |
  | M90 | (y, x) | 100% |
  | M180 | (x, −y) | 100% |
  | M270 | (−y, −x) | 100% |

- 符号查找顺序：`--symbol-dir` / 原理图同目录（含 `sym/`）→ `SPICEHAPPY_LTSPICE_SYM_DIRS`
  → 本机安装 `lib/sym`（`%LOCALAPPDATA%\LTspice`、ADI 24 安装、XVII 安装）→ 内置 pin map
  （res/cap/ind/voltage/current/diode/LED/npn/pnp/nmos/pmos/e/g/f/h/gnd）。**v1.1 起符号目录
  递归索引**（LTspice 按 basename 全树查找，例如 `SYMBOL AD4000` → `lib/sym/ADC/AD4000.asy`；
  带路径的符号名先按相对路径精确匹配，同名多份按"顶层优先 + 路径字典序"确定性选择）。
- `.asy` 的 `Prefix` 决定器件字母（`QN/QP→Q`、`MN/MP→M`，其余取首字母）；支持
  R/C/L/V/I/D/E/G/F/H/Q/M，以及 **X（子电路符号）**；其它 Prefix fail-closed。
- 网表约定（与 LTspice `-netlist` 实测逐行对账）：FLAG 名称原样保留（含总线成员 `B[i]`）、
  `GND`/`0` → 节点 0、其余自动命名 N001…；Q/M 三引脚符号补衬底/体节点 `0`（四引脚符号原样）；
  D/LED/Q/M 在原理图未声明模型库时自动补 `.lib <ltspice>/lib/cmp/standard.{dio,bjt,mos}`；
  空 Value 写作 `""` 时剥离；`.asc` 为本地 ANSI 编码（µ=0xB5，UTF-8 误解码成 `Âµ` 也归一）。

### Prefix X 子电路符号（v1.1）

- 网表行：`X<InstName> <按 SpiceOrder 的节点…> <model> <SpiceLine> <SpiceLine2>`。
  `model = 实例 SpiceModel ?? 实例 Value ?? .asy SpiceModel ?? .asy Value`；
  `SpiceLine/SpiceLine2` 实例覆盖符号；`ModelFile` → 网表末尾 `.lib <ModelFile 原值>`
  （与 LTspice 一致；相对路径由 LTspice 库目录解析，`materializeAscInput` 会把解析到的
  模型文件复制进临时目录）。
- **SpiceOrder 空洞**：节点列表长度取 `max(SpiceOrder)`，空洞位置生成自动网络
  （LTspice `-netlist` 实测对 ADI 符号生成 `MP_xx/NC_xx` 自动名；名字不同但位置/数量一致）。
- Value 与 SpiceModel 不同时：LTspice 自身 `-netlist` 会多写一个 Value token（该网表**无法
  被 LTspice 重新读入**，实测报 "sub-circuit name is not defined"）。导入器**不写**这个
  display Value token，输出标准可回读的 `X… model params`；oracle 结构对比时按此归一化。
- fail-closed：符号未知；`.asy` 引脚缺 SpiceOrder / SpiceOrder 重复 / 无引脚（X_PINS）；
  没有子电路名（X_MODEL）；模型既无 `.subckt`/`.include`/`.lib` 也无 `ModelFile`（X_MODEL）；
  引脚未连接默认 UNCONNECTED_PIN。

### 总线（v1.1）

- `FLAG … B[0:7]` / `B[0..7]` 标记**总线图形**：带该标签的 WIRE 及其折线（端点/内部相连的
  WIRE）是图形总线，**不参与电连接**；`BUSTAP` 把总线接到成员线（一端在总线图形上，
  另一端接成员线/引脚）。
- 成员网络名就是成员标签 `B[i]`（LTspice `-netlist` 原样输出；ngspice 实测也接受
  `B[0]` 形式节点名），即"多比特总线 → 单比特成员网络"，不做 `B0` 式改名（保持与
  LTspice 结构对账一致）。
- fail-closed（无法确定比特，不猜）：总线标签不在导线上；引脚/普通标签直接落在总线图形上；
  BUSTAP 只接总线或两端都在总线上；成员线没有单比特标签；成员标签越界（已声明 `B[0:3]`
  却出现 `B[9]`）；对角线总线分支无法归类；总线范围超过 256 比特。`B[i]` 若没有对应的
  总线声明，则按普通网络名处理（合法）。

### 多页与跨文件层次（v0.9）

- **同文件多页**：一个 `.asc` 内多个 `SHEET` 记录 = 平面多页，按页独立坐标平面化合并；
  跨页仅通过 FLAG 网络名连接（LTspice `-netlist` 实测同行为）。`report.pages` 记录页数。
- **跨文件层次图（v0.9 起支持）**：LTspice 的层次规则（`LTspiceHelp/rulesofhierarchy.htm`）：
  子图 `child.asc` 在父图里由**同名、无属性的块符号** `child.asy` 引用；块符号引脚名 =
  子图网络名；子图用 `IOPIN <x> <y> <In|Out|BiDir>` + 同坐标 FLAG 标注端口。
  导入器递归加载子 `.asc`（相对父图目录解析，`SYMATTR SpiceModel <file.asc>` 可显式指定），
  生成与 LTspice `-netlist` 结构一致的输出：

  ```spice
  XU1 IN OUT child          ; X<InstName> <块符号引脚 SpiceOrder 顺序> <块名>

  * block symbol definitions
  .subckt child IN OUT      ; 端口 = 块符号引脚名（与 oracle 逐行一致）
  R1 IN OUT 1k
  .param CVAL=1u            ; 子图 .param/.model 留在块内
  .ends child
  ```

  - 块名 = 符号名（显式 `SpiceModel=*.asc` 时取子图文件名）；同块多实例只生成一份 `.subckt`；
    嵌套层次按"父块在前、子块随后"平铺为多个 `.subckt`（与 oracle 顺序一致）。
  - 端口映射双向校验：块符号每个引脚必须是子图 IOPIN/FLAG 端口；子图每个端口必须有块符号
    引脚（多余端口无法连接 → fail-closed）；父图引脚未连接沿用 `UNCONNECTED_PIN`。
  - 子图的分析指令（`.tran/.ac/...`）上提到顶层（SPICE 不允许 subckt 内分析卡，附 warning）；
    子图相对 `.include/.lib` 按子图目录解析并改写为顶层相对路径（materialize 会复制依赖）。
  - fail-closed：循环引用（路径栈）、嵌套超过 `maxHierarchyDepth`（默认 16）、子图缺失、
    IOPIN 无同坐标 FLAG、端口不匹配、块名冲突、块符号缺 `.asy`/引脚。

### 实测验证

- **结构对账**（our netlist vs LTspice `-netlist`）：v1 已固化 TwoTau / stepAC / MeasureBW /
  astable / SoftDiodeRecovery 等 7/7 MATCH；v1.1 新增：
  - 合成夹具 `x_subckt` / `x_modelfile` / `bus_taps` / `multipage`：与 `-netlist` 输出
    **逐行一致**（除 `X§` 实例标记与 `.backanno`）。
  - 层次夹具 `hier_divider` / `hier_nested`：与 `-netlist` 输出**逐行一致**（含 `.subckt` 块、块内 `.param`、嵌套块顺序）。
  - 真实样例 `Applications/AD4000.asc`（Prefix X + ModelFile + SpiceOrder 空洞）：
    X 行 **12 token**（`XU1` + 9 节点 + `AD4000` + `EN_Hi_Z=1`），FLAG 命名节点位置
    （IN / 0 / Vout）与 oracle 逐位一致，`.lib AD4000.sub` 一致。
- **e2e 对照**（LTspice `-Run -b` 直跑 `.asc` vs 转换网表再跑，比较 FLAG 命名网络指标）：

  | 样例 | 对照指标 | 最大相对差 |
  |---|---|---|
  | 合成 RC（v1） | v(in)/v(out) tran 指标 | 0 |
  | TwoTau / MeasureBW（真实，v1） | tran 指标 / `.meas tmp/BW` | 0 |
  | `x_subckt`（X + include 模型） | v(in)/v(out) `.op` 指标 | 0 |
  | `x_modelfile`（X + ModelFile） | v(in)/v(out) `.op` 指标 | 0 |
  | `bus_taps`（总线成员） | v(D[1]) `.op` 指标 | 0 |
  | `multipage`（同文件多页） | v(IN) `.op` 指标 | 0 |
  | **AD4000（真实 X 样例）** | v(IN)/v(Vout) tran 指标（10 项） | 0 |
  | `hier_divider`（跨文件层次） | v(IN)/v(OUT) `.op` 指标 | 0 |
  | `hier_nested`（三层 top→mid→leaf） | v(IN)/v(MID)/v(OUT) `.op` 指标 | 0 |

- **性能**：fixture 导入为毫秒级（v1 实测 15 器件 6.4 ms / TwoTau 3.5 ms / MeasureBW 3.2 ms）；
  v1.1 的递归 `.asy` 索引只在首次符号解析时建索引，见 `audit/exec/fix-asc-v11.md` 实测。
- 回归：`tests/asc-import.test.ts`（夹具/失败模式/文件级 API/真实样例/oracle 结构对账）、
  `tests/asc-e2e.test.ts`（e2e，无 LTspice 时 skip）、`tests/asc-sim.test.ts`（core/CLI/HTTP/MCP
  入口吃 `.asc`）。

### 已知限制（v1.1 明确 fail-closed 或文档化）

1. 跨文件层次图已支持（上节）；块符号缺 `.asy`、循环/深度超限、端口不匹配、块名冲突等功能性错误 fail-closed。
2. Prefix X 只覆盖 `.asy Prefix X` 符号：要求 SpiceOrder 完整、模型名可确定；加密/厂商
   模型文件可定位时按原样 `.lib` 输出（`MODEL_NOT_VERIFIED` warning，由 LTspice 解析）。
3. 自动网络名 N### 与 LTspice `-netlist` 的自动命名顺序不保证一致：跨转换稳定的是 FLAG
   命名网络；引用自动网络名的 `.meas` 在转换后可能失效（文档化，不猜测）。
4. 未连接引脚默认 fail-closed（`--allow-unconnected` 可降级为 warning 并输出独立网络）。
5. 导线 T 型结点/引脚连通只按正交线段（v1 语义保留）；对角导线不参与引脚连通。
   总线判定使用任意方向线段（含对角线）。
6. 总线不支持"成员无标签的隐式比特"（LTspice GUI 会给隐式 bit 0，这里 fail-closed 不猜）。
7. LTspice 单参 `.tran <stop>` 等方言不被 ngspice 接受（转换本身不改变卡片）；跨引擎请写
   ngspice 可接受的完整卡片。
8. 多卡片 TEXT（字面 `\n`）已拆分为独立行；`.asc` 中的纯注释 TEXT 不输出。

## 8. 环境事实（本机，2026-09-29）

- LTspice 26.0.2：`%LOCALAPPDATA%\Programs\ADI\LTspice\LTspice.exe`
- ngspice-46：`tools/ngspice/Spice64/bin/ngspice_con.exe`（vendored，Modified BSD）
- QSPICE：`C:\Program Files\QSPICE\QSPICE64.exe`
- TINA-TI 9.3.150：`C:\Program Files (x86)\DesignSoft\Tina 9 - TI\`
- spice-crypt：项目根 `spice-crypt/`（uv 管理，AGPL，CLI 名 `spice-crypt`）
- Frida venv：项目内 `.venv-frida/`（`spicehappy setup` 创建，Python 3.12）
- 路径解析：config > env > bundled（§5.2），`doctor` 显示每条的来源

## 9. MCP 设计要点（2026-09-29 调研定稿；2026-10-20 实现收敛）

**背景调研结论**（同类项目横向对比，2026-09-29）：
- 工具选择准确率在**约 15 个工具之后下降**（ltspice-mcp 作者语，多方印证）
- 纯 SPICE MCP 工具数中位数 **7~8 个**；用判别式参数收细节
- **反面教材**：KiCAD MCP 的 `execute_tool` 隐藏式路由器 → 模型编造 schema，已删除。
  结论：**不做隐藏式 dispatcher**；`discovery 不减少 context`
- 反面教材：SpiceMCP 26 个工具里 13 个 `get_*` 高度相似 → 选择困难
- 共识：测量值 inline、波形走 artifact handle、warning 与 error 分离、
  **不打"可信度分"**（surface facts, let the model judge）

**待定项**（与 GPT 讨论后定稿，讨论记录见 `docs/gpt_qa/`）：
- 工具面 A 方案（8 个）vs B 方案（5 个判别式）
- 求解器选择：参数 vs 配置
- 返回粒度：全默认返回 vs `metric` 参数指定

**已定的设计原则**：
1. 工具面 ≤ 10 个，靠判别式参数（`action` / `kind` / `metric`）收细节
2. 求解器作为**每次调用的参数**（交叉验证要在一次调用里用多引擎）
3. 结果解析**跟随 job 记录的求解器方言**，不跟 session 默认
4. 三通道分离：`observations`（数据可信度事实）/ `warnings`（测量假设）/ `failures`
5. 默认回结构化测量值；波形走 artifact handle（含 sha256）
6. 不把网表文本编辑包成工具（宿主 agent 的文件工具更合适）

### 最终实现（v0.3.0，2026-10-20）：渐进式发现

调研结论里的"不做隐藏式 dispatcher"针对的是 **KiCAD `execute_tool`（只给工具名、
让模型猜 schema）**。最终实现把暴露面压到 **5 个工具**（4 核心 + `spicehappy` 网关），
但网关 `describe` 返回**完整 JSON Schema**（与运行时 zod 校验同一份定义），
`call` 参数错误带字段级 issues——是"按需下发 schema"，不是"隐藏 schema"。

- 5 暴露：`sim_run` / `sim_compare` / `sim_sweep` / `inspect` / `spicehappy`
- 14 内部能力：上述 4 个 + `models_*`(inventory/decrypt/extract/find) +
  `measure` + `jobs_*`(run/status/wait/cancel/list)
- 启动 context 从 14 个 schema 降到 5 个；`search` 结果只含名字+短描述
- 代价：发现多一次往返；高频 4 操作仍显式暴露，不受影响
- 设计与契约：`docs/mcp-design.md` §2.10；实现 `src/mcp/registry.ts`

## 10. 附录：GWL 宏模型架构通用性调研（2026-09-29）

**GWL = Green-Williams-Lis**，TI 内部的运放/缓冲器宏模型生成架构（三位工程师姓氏；
无公开论文，只在 TI 模型文件头署名 "Green-Williams-Lis Current Sense Amp
Macro-model Architecture"）。**不是文件格式，是电路拓扑模板**——产物是标准 SPICE
原语网表，因此与 TINA-TI 无绑定关系。

### 本机 4/4 模型均为 GWL 架构，双引擎实测

| 模型 | LTspice | ngspice (ngbehavior=ps) |
|---|---|---|
| BUF634A（缓冲） | ✓ AC 通过，BW 84MHz@100pF | ✓ 瞬态 0.043s 零错误，输出跟随 ±1V 方波 |
| OPAx189 | ✓ GBW 10.8MHz（数据表 10） | ✓ 瞬态 0.26s 零错误 |
| OPA891 | ✓ GBW 325MHz（数据表 300） | — |
| OPA892 | ✓ GBW 988MHz（需 gminsteps=0） | — |

### 原语清单（BUF634A 解剖）

核心通用原语（Berkeley SPICE，任何求解器都支持）：R×76、G(VCCS)×25、C×20、
E(VCVS)×7、V×9、I×6、L×1、H×1、D×4；**边缘原语**：S(压控开关)×4、W(流控开关)×2
——LTspice/ngspice 原生支持。
指令层：.PARAM×29（数学表达式）、TABLE{}×2、IF()/LIMIT()/pwr() 表达式——
LTspice 原生；ngspice 需 ngbehavior=ps；QSPICE 原生。

### 收敛风险评估

- 风险点：S/W 开关 + 高增益 G 块使系统偏刚；TABLE 语义差异；表达式 `0^0` 类病态点
- 实测：4/4 在 LTspice 一次通过；2/2 在 ngspice 瞬态零错误秒级完成
- 已知难例：开关电源行为模型（TPS61376 等）的 `.op` 阶段难收敛——用
  `.tran + uic + gminsteps=0` 绕过（开关电源模型通病，非 GWL 特有）
