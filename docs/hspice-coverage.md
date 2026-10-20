# HSPICE 兼容范围（实测说明）

> 结论先行：**`sim -s hspice` 不是"HSPICE 模型混合仿真"**。它是**单一后端 ngspice** 执行
> 整张网表：SpiceHappy 先把 HSPICE 方言网表做**指令行级**预处理（必要时 fail-closed），
> 再交给 ngspice 以 `-b` 批处理模式跑完；模型/子电路/库文件按网表里的 `.include`/`.lib`/
> `.model`/`.subckt` 原样交给 ngspice 解析。没有 HSPICE 引擎参与、没有模型转换、
> 没有逐模型选择引擎，也没有"一部分器件用引擎 A、另一部分用引擎 B"的混合求解。
>
> 本文是 HSPICE 范围的**唯一权威清单**（矩阵 + 实测证据 + 限制），与
> [`architecture.md`](architecture.md) §5.6.1、[`patches-and-convergence.md`](patches-and-convergence.md)
> 的 HSPICE 小节互相引用。原始实验数据在 `audit/exec/hspice-coverage-audit.md`（含逐样例
> ngspice 日志摘录）。

## 1. 真实链路（代码级）

```
用户网表（HSPICE 方言）
  │  sim/HTTP/MCP 的 solvers 显式包含 "hspice"（可选性：默认 ltspice，不自动检测）
  ▼
loadCircuit()                    core/sim/execute.ts
  │  - netlist-path：记录 baseDir；netlist-text：若含相对 .include/.lib 直接拒绝
  ▼
routeHspiceToNgspice()           core/compat/hspice.ts（纯函数，无 IO）
  │  1) detectHspiceDialect()：6 类 HSPICE 信号
  │  2) 不可映射构造 → routed=false + errors（fail-closed，不静默换后端）
  │  3) 可安全映射的指令行重写：.OPTION→.OPTIONS、剔除 .PROBE/.WIDTH、整行 $→*
  ▼
planSimulation(预处理后文本)      core/sim/split.ts
  │  按分析卡拆成多个 run（.op/.tran/.ac/.dc...）；注入 .meas；.control 块整体单任务
  ▼
executeTask()                    core/sim/execute.ts
  │  写预处理后的网表到 workDir；相对 .include/.lib 依赖随行复制（core/sim/run.ts）
  ▼
runNetlist('ngspice', ...)       core/sim/run.ts
  │  ngspice_con -b -o log -r raw <netlist>（无 .meas）
  │  含 .meas/.measure 时改写为 .control 控制流：-b -o log（一次产出波形+测量）
  ▼
raw/log 解析 → SimRunResult
  │  solver="ngspice"，routedFrom="hspice"；路由 warning/错误进 warnings/error
```

关键事实（可对照 `src/core/sim/execute.ts`）：

- **只有一个执行后端**：`ExecuteTask.solver` 在 `hspice` 请求下被固定为 `ngspice`
  （`execute.ts` L357-359），`run.solver` 只可能是 `"ngspice"`；
  HSPICE 请求不会把任务拆给多个引擎。
- **没有 HSPICE 可执行文件**：`src/solvers/` 只有 ltspice / ngspice / qspice（+ native 独立
  后端），不存在 hspice solver；`hspice` 只是 `SimRequestedSolverId` 里的**路由请求 id**
  （`core/sim/contract.ts` L20-22）。
- **native 不参与**：只有 `solvers` 显式包含 `native` 时才会加载 native TS 引擎；那是**另一个
  独立的 run**（同一份网表各自跑），不是与 ngspice 混合求解。HSPICE 路由 run 与 native run
  之间没有数据或模型交换。
- **模型来源 = 网表自身的引用**：`.include` / `.lib` / `.model` / `.subckt` 文件原样交给
  ngspice；SpiceHappy 只搬运相对路径依赖（复制进 workDir 保持相对路径），不做模型格式
  转换、不做 PSpice/TINA 模型转换、不替换 `.model` 参数。`docs/patches-and-convergence.md`
  里的 PSpice/LTspice 方言补丁是**人工/离线模型预处理知识**，不在 hspice 路由运行时链路里。
- **跨求解器"对比"也不是混合仿真**：`sim_compare`/`compare` 是对同一网表**分别**跑多个
  引擎再比指标；`hspice` 与 `ngspice` 同时请求会被去重为一个后端（`execute.ts` L586-592，
  自比无意义），因此 `-s hspice,ngspice` 实际只跑一次 ngspice。

**唯一可以叫"混合"的地方**是"**HSPICE 方言 + ngspice 引擎**"这一层方言→引擎映射
（HSPICE 源文件由 ngspice 的 `hs` 兼容模式解析），以及多求解器对比时多个独立引擎并排跑。
这两者都不是"混合求解/模型混合"。

## 2. 方言检测（启发式，可解释）

`detectHspiceDialect()`（`src/core/compat/hspice.ts`）只认 **6 类信号**（各占一行/一处即算），
置信度规则：命中 `.lib corner` / `AGAUSS*` / `.ALTER` 之一 → `high`；命中 ≥2 类 → `medium`；
仅 1 类 → `low`。**任一信号即 `isHspice=true`**，随后才进入路由预处理。

| # | 信号 | 正则/判定 | 备注 |
|---|---|---|---|
| 1 | `.lib '<file>' <corner>` 角选择 | `\.lib\s+\S+\s+(tt|ss|ff|sf|fs|typ|fast|slow)` | 同时给出 `suggestedCorner`（tt/typ→tt） |
| 2 | 蒙特卡洛分布关键字 | `AGAUSS` / `AGAUSSN` / `GOOGLE` / `AVERAGE` / `SD=`（单词边界、大小写不敏感） | 命中即 fail-closed（见 §3） |
| 3 | `.ALTER` 重跑指令 | `^\.ALTER`（行首） | 行首锚定；缩进写法检测不到 |
| 4 | `.PROT`/`.UNPROT` 保护段 | `^\.PROT` 或 `^\.UNPROT`（行首） | 行首锚定；缩进写法检测不到 |
| 5 | 单数 `.OPTION` | `^\.OPTION\b` 且**全文没有** `^\.OPTIONS\b` | 同时出现 `.options` 时该信号被抑制（实测假阴性，见 §6） |
| 6 | `.TRAN ... SWEEP` | `^\.TRAN\b[^\n]*\bSWEEP\b`（行首） | 行首锚定；`.DC ... SWEEP` 不在拒绝范围 |

**不列入检测**（但会影响预处理/兼容性，见 §6）：`$` 行内注释本身、`.PROBE`、`.WIDTH`、
`.MACRO`、`.FUNC`、`.STEP`、`.SENS`、复数 `.OPTIONS` 里的 HSPICE-only 选项、缩进书写的
`.ALTER`/`.PROT`/`.TRAN SWEEP`、`.DC ... SWEEP`。

> 注意：`sim` 默认 solver 是 `ltspice`，**不会自动检测并路由** HSPICE；必须显式
> `-s hspice`（HTTP/MCP 为 `solvers:["hspice"]`）。不请求 `hspice` 时，HSPICE 网表会按
> 普通网表交给所选引擎（通常 LTspice 解析失败或行为不同）。

## 3. 支持矩阵（指令/构造）

状态列含义：**R** = 路由层拒绝（fail-closed，退出前不写网表给引擎）；**P** = 路由层预处理
/改写成 ngspice 形态；**E(ok)** = 原样交 ngspice-46 实测跑通；**E(fail)** = 原样交 ngspice
但引擎非零退出（run `ok=false`，可见失败，不产假结果）；**⚠silent** = 引擎退出 0 但语义
被忽略/误解析（最危险，见 §6 限制）。

### 3.1 路由层：拒绝 / 预处理

| 构造 | 状态 | 实测 | 依据 |
|---|---|---|---|
| `.ALTER`（行首） | R | 拒绝文案：`.ALTER re-run semantics are not implemented in the ngspice routing layer`；ngspice 本身报 `unimplemented dot command '.alter'` 并中断 | 矩阵 `reject-alter`、`tests/sim-hspice-route.test.ts` |
| `.PROT` / `.UNPROT`（行首） | R | 拒绝文案：保护段无法展开（源正文加密/混淆） | 矩阵 `reject-prot` |
| `.TRAN ... SWEEP`（行首） | R | 拒绝文案：无 ngspice 等价语义，改用 SpiceHappy `sweep`/`mc` | 矩阵 `reject-tran-sweep` |
| `AGAUSS`/`AGAUSSN`/`GOOGLE`/`AVERAGE`/`SD=` | R | 拒绝文案：无确定性 ngspice 映射，改用 `mc`/`sweep` 显式公差 | 矩阵 `reject-agauss`/`reject-google` |
| 请求 `hspice` 但不是 HSPICE 方言 | R | `requested hspice but the netlist is not HSPICE dialect (...)`；全部 run `ok=false`，`status=fail` | 矩阵 `base-non-hspice`、路由测试 |
| `.OPTION`（单数，未被 `.OPTIONS` 抑制） | P | 改写为 `.OPTIONS`，warning `rewrote N .OPTION to .OPTIONS` | 矩阵 `base-option-probe-dollar` |
| `.PROBE` | P | 整行剔除，warning `stripped N .PROBE line(s)`（raw 波形覆盖所有向量） | 同上 |
| `.WIDTH` | P | 整行剔除，warning | 矩阵 `base-window-width` |
| 整行 `$` 注释 | P | 转成 `*` 注释，warning | 矩阵 `base-option-probe-dollar` |
| `.lib '<file>' <corner>` | P(保留) | 原样保留；warning：ngspice 需要库内有匹配的 `.lib <corner>` 段。**不生成** `makeNgspiceCornerWrapper`（该函数当前无调用者） | 矩阵 `base-lib-corner`；探针 `lib-corner-tt/ss` |

### 3.2 原样交给 ngspice（实测）

| 构造 | 状态 | 实测结果 | 备注 |
|---|---|---|---|
| `.INCLUDE` 相对文件 | E(ok) | 跑通；依赖被复制进 workDir 保持相对路径 | 探针 `dir-include`；run.ts `collectIncludeDeps` |
| `.LIB`（无 corner） | E(ok) | 跑通 | ngspice 原生 |
| `.PARAM` + `{rv}` | E(ok) | 分压实测 0.5 V（`rv=1k`），参数生效 | 探针 `braced-param` |
| HSPICE 单引号参数值 `R1 in out 'rv'` | E(ok) | 分压实测 0.5 V，hs 模式会求值 | 探针 `quoted-param` |
| `.SUBCKT` / `.MODEL`（标准器件） | E(ok) | 原样解析 | 矩阵 model 组 |
| `.OP`（含 `.OP 27` 温度参数） | E(ok) | 跑通；hs 模式接受温度参数 | 探针 `op-with-temp-arg` |
| `.TRAN` / `.DC` / `.AC` | E(ok) | 跑通并出 raw | 矩阵 `ana-*` |
| `.NOISE` | E(ok) | 输入源需有 AC 值；否则 ngspice 报 `Noise input source ... has no AC value` 并非零退出 | 探针 `noise-with-ac-source` |
| `.FOUR` / `.TF` | E(ok) | 跑通 | 矩阵 `ana-four`/`ana-tf` |
| `.TEMP` / `.IC` / `.NODESET` | E(ok) | 跑通 | 矩阵 `dir-temp`/`dir-ic`/`dir-nodeset` |
| `.MEAS`（短拼写） | E(ok) | 产品路径改写为 `.control` 后测量生效：`vfinal = 1.99700e-03` | 探针 `measure-short-product` |
| `.MEASURE`（HSPICE 长拼写） | E(ok) | 同上（`vfinal = 1.99700e-03`）；控制流改写正则 `/\.meas/i` 前缀匹配 | 探针 `measure-long-product` |
| `.PRINT` | E(ok)+忽略 | 跑通，log 明示 `.print line ignored since rawfile was produced` | 矩阵 `dir-print` |
| `.SAVE` | E(ok) | 跑通（本工具用 `-r raw` 出全部向量） | 矩阵 `dir-save` |

### 3.3 原样交给 ngspice，但引擎失败（可见失败，不是静默）

| 构造 | 状态 | ngspice-46 实测 | 失败形态 |
|---|---|---|---|
| `.STEP`（HSPICE 参数扫描） | E(fail) | `unimplemented dot command '.step'`，退出 1 | run `ok=false`，`status=fail`；建议用 `sweep`/`mc` |
| 行内 `$` 注释（非整行） | E(fail) | 解析报错，退出 1（`Simulation interrupted due to error!`） | 可见失败 |
| 缩进的 `.ALTER` | E(fail) | 检测不到 → 路由通过 → ngspice `unimplemented dot command '.alter'`，退出 1 | 可见失败（若期望 fail-closed 文案则不到） |
| 缩进的 `.TRAN ... SWEEP` | E(fail) | `Error: unknown parameter on .tran - ignored`，退出 1 | 可见失败 |
| `.DC ... SWEEP` | E(fail) | 解析报错，退出 1 | 可见失败 |
| `.SENS` | E(fail/部分) | 与 `.tran` 同跑时产生额外分析列；单独配 `.op` 时报 `no data saved for Sensitivity analysis; analysis not run` | 引擎相关，不可依赖 |
| HSPICE-only `.OPTIONS`（如 `accurate`） | E(fail) | 与 `.lib` 角选择共同出现时退出 1（`incomplete or empty netlist`）；不同选项行为不一 | 不建议依赖 |

### 3.4 引擎退出 0 但语义有风险（⚠silent，重点限制）

| 构造 | 实测行为 | 风险 |
|---|---|---|
| `.MACRO` / `.EOM` 定义 + `X` 调用 | ngspice **不展开宏**；`X1 ...` 被当作未知子电路处理，log 出现 `singular matrix: check node x1.a` 等 warning，但**退出 0、run 仍 `ok=true`** | 结果不可信；必须人工检查 warning |
| `.FUNC` 定义 + 在 `.PARAM` 中使用 | ngspice 忽略 `.FUNC`；实测 `rv=myf(1k)` 未求值（分压 0.999 V ≙ rv≈0，而期望 0.5 V），**无任何 warning/error** | 静默错误结果；HSPICE 函数表达式不可依赖 |
| 未知 `.OPTIONS` 参数 | 有的报 warning/退出 1，有的静默忽略（hs 兼容模式行为不一） | 精度/行为可能与 HSPICE 不同 |
| `.PRINT` | 忽略（有 log note） | 输出选择由 raw 接管，不影响数值 |

### 3.5 模型（LEVEL）——由 ngspice 自己的模型实现处理

hspice 路由**不改变** `.model` 行，也不做模型转换；LEVEL 的可用性完全等于 ngspice-46 的模型
支持。合成探针（最小 NMOS `.op`）实测：

| `.model ... LEVEL=` | ngspice 实际行为 | 证据 |
|---|---|---|
| 1 / 2 / 3 / 6 | 跑通（Shichman-Hodges / 改进 MOS 等 ngspice 原生模型） | 矩阵 `model-level-1/2/3/6`，exit 0 |
| 49 | **BSIM 3.3**：log 明示 `Checking parameters for BSIM 3.3 model`；`Warning -- Version not specified on line "level=49"` | 矩阵 `model-level-49`、探针 `bsim3-level49` |
| 49 + `VERSION=3.24` | 跑通（HSPICE 的 BSIM3 版本参数被接受） | 矩阵 `model-level-49-version` |
| 54 | 跑通；`Warning -- Version not specified on line "level=54"`（BSIM4 需显式版本更稳妥） | 矩阵 `model-level-54` |
| HSPICE-only 模型参数（如 `LMIN=`） | ngspice warning `unrecognized parameter (lmin) - ignored`，仍跑通 | 探针/矩阵 `model-level-1-lmin` |

**结论**：模型级不是"混合"——所有模型都由 ngspice 的本地模型实现解析；HSPICE 专有模型
（无公开 SPICE 定义的宏模型、`.PROT` 加密模型、HSPICE 特有器件）**不在支持范围**，可能出现
解析错误或被静默忽略。没有 HSPICE 原厂模型库参与。

## 4. 量化（可核对）

### 4.1 测试

| 文件 | 用例数 | 内容 |
|---|---|---|
| `tests/hspice-detect.test.ts` | **4** | 角选择 high、AGAUSS、`.ALTER` high、普通 LTspice 网表不误报 |
| `tests/sim-hspice-route.test.ts` | **9** | 7 个纯函数/路由用例（预处理、非 HSPICE 拒绝、`.ALTER`/`.PROT`/`.TRAN SWEEP`/AGAUSS fail-closed、corner 信号一致）+ **2 个真实 ngspice e2e**（路由跑通 `solver=routedFrom` 标注；非 HSPICE 请求 fail-closed） |
| **合计** | **13** | 2 个 e2e 在无 ngspice 的机器上自动 skip（`describe.skip`） |

### 4.2 合成样例（本次任务新增实验）

| 组 | 样例数 | 路由通过 | 引擎运行 | 引擎 ok |
|---|---|---|---|---|
| detect-routing（基本/拒绝类） | 9 | 3 | 3 | 3 |
| directive（指令 pass-through） | 13 | 12 | 12 | 10 |
| analysis（分析卡/测量） | 9 | 9 | 9 | 8 |
| model（LEVEL 1/2/3/6/49/54 + 参数） | 8 | 8 | 8 | 8 |
| detector-edge（检测盲区） | 5 | 4 | 4 | 1 |
| **矩阵合计** | **44** | **36** | **36** | **30** |
| 定向语义探针（参数求值/角选择/宏/长拼写测量等） | 15 | — | — | 12 通过 / 3 失败或降级 |
| **合计结论点** | **59** | — | — | — |

失败清单（矩阵里 6 个引擎失败）：`.STEP`、行内 `$` 注释、缩进 `.ALTER`、缩进
`.TRAN ... SWEEP`、`.DC ... SWEEP`、`.NOISE`（该样例输入源为 PULSE 无 AC 值；换 AC 源后
通过，属样例语义问题而非语法不支持）。检测盲区（期望拒绝但实际路由通过）：缩进
`.ALTER`、缩进 `.TRAN ... SWEEP`；期望路由但被拒绝的检测假阴性：`.option`（单数）与
`.options`（复数）同时出现。

### 4.3 真实 HSPICE 网表

仓库与 `examples/`/`tests/fixtures/` 中**没有**厂商 HSPICE 网表 fixture（搜索 `HSPICE`/
`.alter`/`.prot` 仅命中源码/文档/测试文本）；因此以上全部是**合成样例**，不代表在真实
HSPICE 设计上的通过率。真实网表需要重新按 §7 流程抽样验证。

## 5. 结论：怎么回答"是不是模型混合仿真"

- **不是**。`hspice` 是路由请求 id，不是引擎；实际执行后端固定为 ngspice；每次 run 单引擎
  跑完整网表；模型文件原样交给 ngspice；native 只在显式请求时作为独立 run 参与。
- 真正发生的是**方言映射**：HSPICE 语法网表 →（少量指令行重写 + 不支持构造 fail-closed）→
  ngspice `hs` 兼容模式执行。
- 多求解器对比时会有多个引擎**并排各自跑**（独立 run，各自写自己的 raw/log），这是"交叉
  验证"，不是混合求解；`hspice` 与 `ngspice` 同时请求会被去重为一个后端。
- 若用户想要的是"HSPICE 原厂引擎的精确结果"：**本工具不提供**（没有 HSPICE 可执行文件）；
  结果是 ngspice 对 HSPICE 方言/模型的解释，精度与支持范围以本文矩阵为界。

## 6. 已知限制（如实列出）

1. **检测是启发式且只认 6 类信号**：`$` 注释/`.PROBE`/`.WIDTH` 不是检测信号；缩进书写的
   `.ALTER`/`.PROT`/`.TRAN SWEEP` 检测不到；`.option` 与 `.options` 同时出现会抑制单数信号
   （实测假阴性）→ 可能"该拒绝的网表被路由/该路由的被拒绝"。
2. **`hspice` 需显式请求**：默认 `ltspice` 不自动路由；不知道方言的用户会得到 LTspice 的
   解析错误而非 HSPICE 路由。
3. **`.FUNC` / `.MACRO` 不在拒绝清单**：ngspice 静默忽略/误解析（`.FUNC` 静默错值、`.MACRO`
   退出 0 但电路奇异）→ 必须人工检查 warning；当前路由层**不会**把它们拦下。
4. **`.STEP`、`.DC ... SWEEP`、行内 `$` 注释**不在路由层拒绝，靠 ngspice 非零退出暴露；
   错误信息是引擎原始文本，不是统一 fail-closed 文案。
5. **HSPICE-only 选项/参数**（如 `.options accurate`、模型 `LMIN`）行为取决于 ngspice：
   部分 warning 忽略、部分直接失败；不保证 HSPICE 语义。
6. **模型支持 = ngspice 支持**：BSIM3/4 可用（LEVEL 49/54 实测），但 HSPICE 专有受保护模型、
   宏模型、`.PROT` 加密段**无法展开**（路由层对行首 `.PROT` 拒绝）；没有 HSPICE 原厂模型库。
7. **测量语义差异**：`.MEAS`/`.MEASURE` 常用 `FIND/AT` 等经 `.control` 改写可用，但不保证与
   HSPICE 的全部测量语义逐项一致（`RISE/FALL/TRIG/TARG` 等未逐项验证）。
8. **角选择不生成包装**：`makeNgspiceCornerWrapper()` 目前**没有调用者**；`.lib '<file>' <corner>`
   只保留并 warning 提示库内需要对应 corner 段（实测 tt/ss 取值正确）。删除该死代码或接入
   路由层属于后续工作。
9. **依赖/路径**：相对 `.include`/`.lib` 会被复制进 workDir 保持相对路径；绝对路径/找不到的
   引用原样交给 ngspice（由引擎报错）。Windows + 本机 ngspice-46 实测；其它平台未验证。
10. **无静默假结果 ≠ 结果可信**：引擎 ok 只表示"ngspice 跑完且解析出 raw"；⚠silent 类
    （宏/FUNC/未知选项）可能给出错误数值。用 HSPICE 设计做决策前应先跑小样本对照。

## 7. 使用建议 / 复现

**建议使用**：已知 HSPICE 方言但器件模型是标准 SPICE（BSIM3/4、二极管、BJT、R/C/L）的
网表；需要 ngspice 的开放模型/角选择能力时；以及作为"先跑起来看趋势"的入口。

**不建议依赖**：HSPICE 宏/函数/`.STEP`/`.ALTER`/`.SENS`/加密保护段、专有模型、需要 HSPICE
精确测量语义/收敛算法的场景——这些要么 fail-closed，要么静默降级。

**复现**：

```powershell
# 13 个 HSPICE 回归用例（无 ngspice 时 2 个 e2e 自动 skip）
npx vitest run tests/hspice-detect.test.ts tests/sim-hspice-route.test.ts

# 最小路由样例（本机 ngspice-46）
@'
.option post
.probe v(out)
$ hspice-style comment
V1 in 0 PULSE(0 1 0 1n 1n 1u 2u)
R1 in out 1k
C1 out 0 1u
.tran 10n 5u
.end
'@ | Set-Content hspice_rc.cir
npm run spicehappy -- sim hspice_rc.cir -s hspice
```

- 原始矩阵/探针 JSON 与逐样例 ngspice 日志摘录：`audit/exec/hspice-coverage-audit.md`
  （实验脚本在 `audit/scratch/hspice-coverage/`，临时目录里的日志已归档摘录）。
- 代码：`src/core/compat/hspice.ts`（检测/路由）、`src/core/sim/execute.ts`（编排）、
  `src/core/sim/run.ts`（ngspice 批处理与控制流改写）。

## 8. 文档修正记录（本次）

| 位置 | 原表述 | 修正 |
|---|---|---|
| `README.md` HSPICE 小节 | 检测信号含 "`$` 注释" | `$` 注释不是检测信号（只在已路由后做整行转换）；补上"单引擎/不转换模型/覆盖矩阵"链接 |
| `docs/architecture.md` §5.6.1 | 只列预处理/fail-closed，未写检测信号边界与静默风险 | 补 6 类信号、行首锚定、`.FUNC/.MACRO` 静默风险、单引擎与 native 不参与、指向本文 |
| `docs/patches-and-convergence.md` HSPICE 小节 | "路由 ngspice + 自动生成角选择包装（默认 tt）" | 实际**不生成**包装：`.lib corner` 原样保留 + warning；`makeNgspiceCornerWrapper` 无调用者 |
| `docs/patches-and-convergence.md` 实现记录 | 测试 "8 项" | 13 项（4 检测 + 9 路由，含 2 真实 ngspice e2e） |
| `HANDOVER.md` HSPICE 行 | 仅状态 | 补"单引擎 ngspice（非模型混合）+ 覆盖矩阵文档"链接 |
| `docs/README.md` 文档地图 | 无 HSPICE 条目 | 新增 HSPICE 兼容范围入口 |
