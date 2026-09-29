# GPT 讨论：SpiceHappy MCP 工具面设计（2026-09-29）

<!-- chatgpt-discuss: session=spicehappy-mcp-design conv=https://chatgpt.com/c/6abb9ff1-4f44-83ea-96d2-d1f9ffd7bddd updated=2026-09-29T19:36:23 rounds=1 -->
- 会话: spicehappy-mcp-design | 链接: https://chatgpt.com/c/6abb9ff1-4f44-83ea-96d2-d1f9ffd7bddd

## Q1 2026-09-29 19:24
**Q:** 我在设计一个多求解器 SPICE 仿真工具的 MCP server，想请你从 MCP 工具设计的角度给建议。

背景：工具叫 SpiceHappy，TypeScript 写的 SPICE 工具链。核心能力：
1. 驱动外部求解器仿真（LTspice / ngspice / QSPICE 三个引擎）
2. 跨求解器交叉验证（同一网表跑多个引擎，比对测量值，捕捉"收敛但结果错"）
3. 参数扫描 / 蒙特卡洛（求解器无关，ngspice 没有 .step 所以工具层展开）
4. 模型解密（TI/LTspice/PSpice 加密模型 → 明文，供任意求解器使用）
5. 测量语义层（AC 增益/带宽/相位裕度、瞬态过冲/上升时间、噪声谱积分等，服务端算好返回结构化值）

我已调研的同类项目结论：
- Cognitohazard/ltspice-mcp 从 49 个工具收敛到 6-8 个，作者明说"工具 schema 无论是否被调用都要消耗模型上下文，工具选择准确率在约 15 个之后下降"。收敛手法是判别式参数（jobs.action = status/wait/cancel/list/runs；analyze_results.metric = 21 个 recipe；inspect.kind = 8 个分支）
- oniondas/SpiceMCP 有 26 个工具，其中 13 个是 get_* 状态查询，命名高度相似（get_candidate/get_previous_candidates/get_similar_candidates），我判断这是反面教材
- KiCAD MCP 项目曾试图用 execute_tool 路由器藏工具（只暴露名字不给 schema），实测导致模型凭空编造 tool schema，已回滚删除。作者现在的立场是"discovery 不减少 context，每个 schema 仍会发给客户端，这是 correctness over token savings 的取舍"
- 有项目用配置级 tool profile（core|experiment|optimization|full）限制可见工具
- 共识：测量值 inline 返回、原始波形走 artifact handle、warning 与 error 分离不用打"可信度分"

我的候选工具面：
方案 A（8 个工具）：
- sim_run（跑仿真，返回测量值）
- sim_compare（交叉验证）
- sweep（扫描/MC）
- decrypt（解密模型）
- tina_extract（从 TINA 原理图提取内嵌模型）
- jobs（任务状态）
- inspect（查询能力/模型状态）
- measure（对已有结果做后处理测量）

方案 B（5 个工具，更激进的判别式）：
- simulate（含 mode: run | compare | sweep 三个分支）
- models（含 action: decrypt | extract | inventory | find）
- jobs（任务管理）
- inspect（能力探测）
- measure（后处理）

我的疑问：
1. 应该选方案 A 还是 B？判别式参数（把 run/compare/sweep 合成 simulate(mode=...)）在什么情况下反而有害？我担心的是这三个操作的参数差异较大（compare 需要多引擎选项、sweep 需要参数规格），强行合并会不会让 schema 变成难以理解的大杂烩。
2. 三个求解器的选择应该作为工具参数（solver: "ltspice"|"ngspice"|"qspice"）还是启动时配置？我倾向参数化因为交叉验证需要在一次调用里用多个引擎，但担心每次都传会不会是冗余。
3. 渐进式披露（progressive disclosure）在这个场景下值得做吗？具体用哪种形式——判别式参数、compact listing（剥掉参数描述但保留结构）、还是配置级 profile？考虑到 KiCAD 的 execute_tool 失败案例。
4. 关于返回粒度：我的测量层能算出"AC -3dB 带宽""瞬态过冲百分比""噪声积分 RMS"这类值。应该全默认返回，还是让模型用 metric 参数指定要什么？返回全部会不会太冗长，只返回指定的会不会让模型不知道该问什么？
5. 有没有我没想到的 MCP 设计陷阱？

请给出具体的工具面建议（含工具名与参数设计），并说明每个决策的理由。回答用中文。

**A:**
结论先给：**不要选纯 A，也不要选纯 B。建议采用“6 到 7 个顶层工具 + 少量领域内判别式”的折中方案。** `run / compare / sweep` 保持独立，模型相关操作可以合并。你的工具数已经足够小，再继续压缩会开始牺牲 schema 可判别性。

我建议最终工具面：

| 工具 | 作用 |
|---|---|
| `sim_run` | 单求解器单次仿真 |
| `sim_compare` | 多求解器交叉验证 |
| `sim_sweep` | 参数扫描 / Monte Carlo |
| `models` | decrypt / extract / inventory / find |
| `measure` | 对既有 run/artifact 做语义测量 |
| `jobs` | status / wait / cancel / list |
| `inspect` | solver、analysis、metric、model capability 查询 |

也就是 **7 个工具**。

## 1. A/B 怎么选

### `run / compare / sweep` 不建议合并

你担心的点成立。

这三个操作虽然都属于 simulation，但它们的**调用意图和参数拓扑已经明显不同**：

`sim_run`：

```ts
{
  input: NetlistInput,
  solver?: Solver,
  analysis?: AnalysisOverride,
  measurements?: MeasurementSpec[],
  options?: RunOptions
}
```

`sim_compare`：

```ts
{
  input: NetlistInput,
  solvers: Solver[],
  measurements: MeasurementSpec[],
  tolerance?: ComparisonTolerance,
  normalization?: ComparisonOptions
}
```

`sim_sweep`：

```ts
{
  input: NetlistInput,
  solver?: Solver,
  sweep: SweepSpec | MonteCarloSpec,
  measurements: MeasurementSpec[],
  execution?: SweepExecutionOptions
}
```

如果压成：

```ts
simulate({
  mode: "run" | "compare" | "sweep",
  solver?,
  solvers?,
  sweep?,
  tolerance?,
  ...
})
```

最终会出现大量条件字段：

```text
mode=run       -> solver 有意义，solvers/sweep/tolerance 无意义
mode=compare   -> solvers 必填，solver/sweep 无意义
mode=sweep     -> sweep 必填，solvers/tolerance 通常无意义
```

这类 schema 最大的问题并非 token 数，而是**模型必须同时解决“选工具”和“填写子协议”两个问题**。

判别式合并比较合适的条件是：

1. 输入对象主体相同；
2. 参数大部分共享；
3. operation 只是 CRUD 或生命周期动作；
4. 结果结构基本相同；
5. 错选 action 的后果较小。

所以：

```text
jobs(status|wait|cancel|list)
models(decrypt|extract|inventory|find)
```

很适合。

而：

```text
simulate(run|compare|sweep)
```

已经超过这个边界。

### 一个很好用的判断标准

不要按“业务概念是不是同一类”决定是否合工具。

看：

> **不同 action 之间 schema 的交集有多大。**

如果两个 action 只有 30% 到 50% 参数共享，拆工具通常更清楚。

因此这里我会选：

**A 的 simulation 分法 + B 的 models 分法。**

---

# 2. solver 应该是参数还是启动配置

**两层都要有。**

建议：

```ts
solver?: "ltspice" | "ngspice" | "qspice"
```

同时 server config 支持：

```yaml
default_solver: ltspice
enabled_solvers:
  - ltspice
  - ngspice
  - qspice
```

语义规定成：

```text
调用显式 solver
    ↓
使用指定 solver

调用未指定 solver
    ↓
使用 default_solver
```

千万不要让“机器上检测到哪个就偷偷选哪个”成为正常语义。

例如：

```ts
sim_run({
  input,
  solver: "ngspice"
})
```

是完全确定的。

而：

```ts
sim_run({
  input
})
```

使用服务端明确配置的 default solver。

### compare 单独设计

```ts
sim_compare({
  input,
  solvers: ["ltspice", "ngspice", "qspice"]
})
```

这里 `solvers` 应当显式要求。

不要定义：

```ts
solver: "all"
```

因为未来很快会出现：

```text
所有 installed？
所有 enabled？
所有 compatible？
包括某个 experimental solver 吗？
```

数组语义更稳定。

### sweep

`sweep` 仍然应该接受单个 `solver?`。

因为它本质上是：

```text
N 个 simulation execution
```

而不是 cross validation。

将来如果真的需要：

> 每个 sweep point 同时跑三个 solver

我建议让用户明确调用 `sim_compare` 的 batch/workflow 能力，或者以后再增加组合执行 DSL。

不要提前把二维组合：

```text
solver × parameter sweep
```

塞进 `sim_sweep`。

---

# 3. Progressive disclosure 怎么做

你这里实际上**不需要 aggressively progressive disclosure**。

7 个工具距离“工具爆炸”还很远。

我建议优先级：

### 第一层：清晰的小工具面

就是上述 7 个。

这是最有效的 disclosure。

### 第二层：`inspect`

`inspect` 可以承担 capability discovery，但不能承担 schema discovery。

例如：

```ts
inspect({
  kind: "solvers"
})
```

返回：

```json
{
  "solvers": {
    "ltspice": {
      "available": true,
      "version": "24.1.6",
      "capabilities": ["tran", "ac", "noise", "step"]
    },
    "ngspice": {
      "available": true,
      "version": "45.2",
      "capabilities": ["tran", "ac", "noise"]
    }
  }
}
```

还可以有：

```ts
inspect({ kind: "metrics", analysis: "ac" })
inspect({ kind: "models" })
inspect({ kind: "limits" })
```

这叫**能力发现**。

不要演变成：

```text
inspect -> 返回隐藏工具名字
execute_tool(name, args)
```

KiCAD 那类失败的根因就在这里：

> tool schema 被换成运行时自然语言协议以后，LLM 开始自己补全不存在的接口。

### Compact listing

可以压缩 **description**，不要压掉 JSON Schema 本身。

好的：

```ts
solver:
  "Solver used for this run. Omit to use server default."
```

没必要：

```text
Select the simulation solver that will execute the supplied netlist.
LTspice is Analog Devices' simulator...
ngspice is...
```

这种内容放文档或 `inspect`。

尤其 enum value 尽量自描述：

```text
ac.bandwidth_3db
ac.phase_margin
tran.overshoot_pct
tran.rise_time
noise.integrated_rms
```

这样 description 可以非常短。

### Profile

我会**先不做 profile**。

七个工具为了节省两个 schema 再搞：

```text
core
models
analysis
full
```

收益很低，却增加一个隐含状态：

> 为什么这个 session 没有 models？

当工具以后扩到 12 到 20 个，例如增加：

```text
optimize
fit_model
convert
schematic
plot
export
```

再引入 profile 更合理。

届时推荐：

```text
core
modeling
full
```

不要搞很多细粒度 profile。

---

# 4. metric 怎么设计

这里不建议两个极端：

> 每次返回所有 metric

和

> 必须指定 metric 才返回任何有用值

都不理想。

建议三层结果。

## 第一层：始终返回 execution summary

例如：

```json
{
  "run_id": "run_01...",
  "solver": "ngspice",
  "status": "completed",
  "analysis": "ac",
  "warnings": [],
  "artifacts": {
    "waveform": "artifact://..."
  }
}
```

## 第二层：返回网表原生测量值

例如 `.meas`：

```json
"native_measurements": {
  "gain": 19.98,
  "ugbw": 1034200
}
```

这些成本低，也属于仿真直接产物。

## 第三层：semantic measurement 按请求计算

例如：

```ts
measurements: [
  {
    metric: "ac.bandwidth_3db",
    signal: "V(out)"
  },
  {
    metric: "ac.phase_margin",
    loop_gain: "V(loop)"
  }
]
```

然后：

```json
"measurements": {
  "ac.bandwidth_3db": {
    "value": 101230,
    "unit": "Hz"
  }
}
```

这点很重要，因为很多 metric 根本不存在“无参数自动计算”的严格语义。

例如：

### bandwidth

必须知道：

```text
哪个 transfer function？
相对 DC gain 还是 peak gain？
寻找第一个 crossing 还是最后一个？
```

### overshoot

需要知道：

```text
输出信号
目标值或者 steady-state 推断方式
时间窗口
```

### phase margin

更麻烦：

```text
哪个 loop gain？
正负反馈符号约定？
哪个 0 dB crossing？
多 crossing 怎么办？
```

所以“AC 仿真默认把所有 AC metric 算出来”在工程上会制造大量**貌似精确但语义未经指定的数字**。

这是比 token 成本严重得多的问题。

### 推荐 schema

我会使用：

```ts
measurements?: MeasurementSpec[]
```

例如：

```ts
type MeasurementSpec =
  | {
      metric: "ac.bandwidth_3db"
      signal: string
      reference?: string
    }
  | {
      metric: "ac.phase_margin"
      loop_gain: string
    }
  | {
      metric: "tran.overshoot_pct"
      signal: string
      target?: number
      window?: TimeRange
    }
  | {
      metric: "noise.integrated_rms"
      signal: string
      from_hz: number
      to_hz: number
    }
```

如果 MCP/JSON Schema 客户端对复杂 `oneOf` 支持不稳定，可以退一步：

```ts
{
  metric: string,
  signal?: string,
  reference?: string,
  from?: number,
  to?: number,
  options?: object
}
```

但最好仍然让常用字段显式化。

---

# 5. `measure` 独立保留是对的

虽然 `sim_run` 已经接受 `measurements`，我仍然建议保留：

```text
measure
```

原因是它承担完全不同的生命周期：

```text
simulation execution
        ↓
artifact
        ↓
反复做不同分析
```

例如模型先：

```ts
sim_run(...)
```

看到结果以后才意识到：

> 再帮我算一下 10 Hz 到 20 kHz 的 integrated noise。

这时：

```ts
measure({
  run_id,
  measurements: [...]
})
```

无需重跑 solver。

这是非常干净的分层。

因此：

```text
sim_run.measurements = eager measurement
measure             = post-hoc measurement
```

两者并不重复。

---

# 6. `models` 怎么设计

这里我支持 B。

建议：

```ts
models({
  action: "decrypt",
  input: ...,
  format_hint?: "ti" | "ltspice" | "pspice" | "auto"
})
```

```ts
models({
  action: "extract",
  input: ...,
  source_format: "tina"
})
```

```ts
models({
  action: "inventory",
  input: ...
})
```

```ts
models({
  action: "find",
  query: ...
})
```

因为这些操作具有共同的资源域：

> model asset

而且 action 名本身很好区分。

但我甚至会考虑把工具名字从：

```text
models
```

改成：

```text
model
```

或者：

```text
model_ops
```

MCP 工具倾向动作语义的话：

```text
model_manage
```

我更喜欢 **`model` / `models` 简短形式**，只要整个 server 命名统一即可。

`tina_extract` 没必要单独占一个顶层工具，除非未来 TINA schematic extraction 本身会成长成一整套 schematic 操作。

---

# 7. `jobs` 要严格限定职责

不要慢慢变成：

```text
jobs.action =
 status
 wait
 cancel
 list
 results
 logs
 retry
 clone
 compare
 export
...
```

建议只保留生命周期：

```ts
jobs({
  action: "status" | "wait" | "cancel" | "list",
  job_id?: string
})
```

结果读取属于对应 resource：

```text
sim_run
measure
artifact
```

这样 `jobs` 始终只是 execution control plane。

---

# 8. 我认为最容易漏掉的 MCP 设计陷阱

## ① 同步调用和 job 模式的边界必须确定

外部 SPICE 很容易出现：

```text
正常 500 ms
收敛异常 30 s
Monte Carlo 10 min
```

不要让模型猜何时会返回 job。

建议明确：

```ts
execution?: {
  mode?: "auto" | "sync" | "async"
}
```

`auto` 下由服务端根据 operation 和 workload 判定。

例如：

```text
single run     通常 sync
small compare  sync
large sweep    async
Monte Carlo    async
```

并且返回形态要明确区分：

```json
{
  "state": "completed",
  ...
}
```

和：

```json
{
  "state": "queued",
  "job_id": "job_xxx"
}
```

不要出现“同一个字段有时是结果，有时是 job handle”。

---

## ② run identity 必须一等公民

不要只返回 artifact path。

至少：

```text
run_id
job_id
artifact_id
```

三者语义分开。

例如：

```text
job_123
 ├── run_lt_001
 ├── run_ng_001
 └── run_q_001
```

特别是 `sim_compare` 和 `sim_sweep`，以后一定需要定位其中某一个 child run。

---

## ③ compare 不能只返回 `pass/fail`

你的核心卖点之一就是：

> 捕捉“都收敛了，但结果不一致”。

所以 compare 应返回结构化差异：

```json
{
  "metric": "ac.bandwidth_3db",
  "results": {
    "ltspice": 101200,
    "ngspice": 100870,
    "qspice": 101310
  },
  "spread": {
    "absolute": 440,
    "relative": 0.00436
  },
  "tolerance": {
    "relative": 0.01
  },
  "status": "within_tolerance"
}
```

服务端可以给：

```text
within_tolerance
outside_tolerance
not_comparable
```

不要给所谓：

```text
confidence: 0.87
```

你已经排除这种做法是对的。

---

## ④ `warning` 要做机器可读 code

别只返回：

```json
"warnings": [
  "Ngspice may interpret this model differently."
]
```

建议：

```json
{
  "code": "MODEL_UNSUPPORTED_DIRECTIVE",
  "severity": "warning",
  "solver": "ngspice",
  "message": "...",
  "location": {
    "line": 42
  }
}
```

LLM 和普通程序都能消费。

---

## ⑤ 错误必须区分 execution failure 和 simulation failure

例如：

```text
SPICE 不收敛
```

不能等价于 MCP tool execution error。

这是正常领域结果。

推荐：

```json
{
  "status": "simulation_failed",
  "failure": {
    "kind": "convergence",
    "solver": "ngspice",
    ...
  }
}
```

真正 MCP/tool error 留给：

```text
输入 schema 错
文件不存在
server 内部异常
权限问题
```

这是非常重要的一层。

---

## ⑥ 保留 provenance

尤其你的 cross-solver 产品必须做到：

```json
{
  "solver": "ngspice",
  "solver_version": "45.2",
  "netlist_hash": "...",
  "model_hashes": {...},
  "effective_options": {...}
}
```

否则以后：

> 为什么昨天结果和今天不一样？

很难回答。

对于 `decrypt` 后模型，更应该记录：

```text
source hash
decryption method/version
output hash
```

---

## ⑦ 不要让 artifact handle 成为逃避结构化返回的垃圾桶

正确：

```text
20 个 scalar measurements inline
500k waveform points artifact
solver log artifact
raw output artifact
```

错误：

```json
{
  "result": "artifact://everything.json"
}
```

模型随后每次都必须再取文件。

可以用一个简单原则：

> **几十 KB 内且直接决定下一步推理的数据 inline；高维数组、波形、日志和二进制走 artifact。**

---

# 我最终会实现的 schema 轮廓

```text
sim_run
  input
  solver?
  analysis?
  measurements?
  options?
  execution?

sim_compare
  input
  solvers[]
  measurements[]
  tolerances?
  options?
  execution?

sim_sweep
  input
  solver?
  sweep
  measurements[]
  options?
  execution?

models
  action = decrypt | extract | inventory | find
  ...

measure
  run_id | artifact
  measurements[]

jobs
  action = status | wait | cancel | list
  job_id?

inspect
  kind = solvers | metrics | models | limits
  analysis?
  solver?
```

其中最值得坚持的三个设计原则是：

1. **工具数量只压到“意图容易选”的程度，不追求数学上的最少工具数。**
2. **判别式主要用于同一资源上的操作，不用于 schema 差异巨大的业务流程。**
3. **仿真、执行管理、后处理、artifact 四个生命周期概念保持分离。**

所以在你的两个原方案之间，我的具体裁决是：

**保留 A 的 `sim_run / sim_compare / sweep / jobs / inspect / measure`，把 `decrypt + tina_extract + 模型查询` 收敛为一个 `models`。最终 7 个工具。**

这比 5 个工具方案更容易让模型稳定调用，同时已经避开 20 到 50 个工具那类 schema 污染问题。
