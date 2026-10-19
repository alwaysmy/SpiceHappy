# MCP 工具面设计

> SpiceHappy 的 MCP server 设计文档。**调研与设计决策均已定稿**（2026-09-29）。
> 外部评审记录见 `gpt_qa/spicehappy-mcp-design.md`。
>
> **2026-10-20 更新（v0.3.0）**：工具面收敛为**渐进式发现**——`tools/list` 只暴露 5 个
> 工具（4 个核心操作 + 1 个网关），其余能力进入内部 catalog，通过网关
> `action=search/describe/call` 按需发现。设计与清单见 §2.10；原 7 工具面（§2.1）
> 作为历史决策保留。

**状态**：v0.6.1 已实现 5 个暴露工具：
`sim_run` / `sim_compare` / `sim_sweep` / `inspect` / `spicehappy`（网关）；
catalog 内部 16 项能力，覆盖原设计的 `models`（inventory/decrypt/extract/find）、
`measure`、`jobs`（run/status/wait/cancel/list），以及 v0.6.1 新增的
`schematic`（`schematic_import` / `tsc_export`）。

> 实现位置：`src/mcp/registry.ts`（catalog + 网关协议）、`src/mcp/tools.ts`（sim 实现）、
> `src/mcp/schematic.ts`（asc/tsc 导入导出）、`src/mcp/models.ts`、`src/mcp/measure.ts`、
> `src/mcp/jobs.ts`、`src/mcp/server.ts`（stdio 注册，只注册 5 个工具）+ CLI `spicehappy mcp`。
> 工具返回结构化 JSON，`sim_*` 直接复用 `SimRequest/SimResult` 契约
> （`docs/sim-api-design.md`），`schematic_import`/`tsc_export` 复用
> `core/import/ltspice-asc` 与 TSC 静态导出，`models_*` 复用 CLI `decrypt` 路由与
> `core/tina`，`measure` 复用 `core/raw` + `core/validate/metrics`，不另维护一套参数语义。

> **2026-10-08 接入前置说明**：MCP 实现后置，先完成 core+CLI 的可靠性修复
> （2026-10-03 外部审计，台账见 `docs/audit-20261003.md`）。本轮已就位的前置依赖：
> run/compare/sweep 的诚实语义（`runResultToSummary`、`not_comparable` 裁决、
> 样本对账）、进程树治理与 AbortSignal、run manifest、共享校验层
> （`src/core/validate/request.ts`）。7 工具面设计维持不变；接入时以
> `docs/architecture.md` 最新契约为准，HTTP/MCP 壳直接复用校验层与
> runResultToSummary，不再各写一套（审计 §8 的教训）。

---

## 1. 调研：同类项目的工具面设计（2026-09-29）

调研方法：GitHub API + raw 源码取一手信息（工具名从 `@mcp.tool()` / `name=` 提取）。

### 1.1 工具数量分布

| 区间 | 项目 | 形态 |
|---|---|---|
| 2–8 | @zesun33/mcp-spice (2)、spicelib-mcp (4)、gtnoble/ngspice-mcp (7)、Casys-AI/mcp-spice (7)、**Cognitohazard/ltspice-mcp (8)** | 纯仿真/测量管道 |
| 20–30 | oniondas/SpiceMCP (26)、spicebridge (28)、xuio/ltspice-mcp (~30) | 带优化/设计/状态的工作流 |
| 78–140 | multisim-mcp (78)、mcp-ltspice-qucs (140) | 领域套件，靠 profile/alias 治理 |

**纯 SPICE 仿真的中位数 ≈ 7–8 个工具。**
关键经验数字（ltspice-mcp DESIGN.md 明写、多方印证）：**工具选择准确率在约 15 个之后下降。**

EDA(KiCad) 阵营是另一个量级（18 / 31 / 244），但领域本身宽（原理图+PCB+库+制造+采购）。

### 1.2 最重要的案例：ltspice-mcp 的 49 → 8 收敛

**收敛动机**（作者原话）：
> "A tool's schema costs the model context whether or not the tool is ever called,
> and MCP guidance is to prefer fewer, more capable tools (**tool-selection accuracy
> degrades past roughly 15 tools**)."

**收敛手法**——判别式参数（discriminator）：

| 工具 | 收进去的旧工具 | 判别式 |
|---|---|---|
| `run_experiments` | 5 个 sweep/MC 工具 | 声明式 variations（sweep / corner / MC） |
| `jobs` | 4 个 job 工具 | `action` = status/wait/cancel/list/runs |
| `analyze_results` | 18 个分析工具 | `metric` = 21 个 recipe（一个 metric 一个） |
| `inspect` | 6 个查询工具 | `kind` = capabilities/symbols/net/components/... |
| `edit_schematic` | 3 个原理图工具 | `op` 枚举（wiring = `wire_pins` op） |
| `verify_circuit` | 3 个导出/校验工具 | `checks` = syntax/symbols/export/layout/quality/compare |

**直接删除、无替代**的三类（重要设计决策）：
- 库管理工具（`load_library` 等）→ 改为网表里写 `.lib`/`.include`
- **全部网表文本编辑工具** → 明说"用宿主 agent 自己的文件工具写"
- 无 undo 工具 → 靠逐次 `expected_sha256` 修订守卫代替

### 1.3 反面教材（必读）

| 案例 | 问题 | 教训 |
|---|---|---|
| **KiCAD MCP 的 `execute_tool` 路由器** | 只暴露工具名不给 schema，实测**模型凭空编造 schema**，2026-03 禁用、2026-05 彻底删除 | **不做隐藏式 dispatcher。** 作者原话："discovery does not reduce context: every tool schema is still sent to the client... a considered trade — correctness over token savings" |
| **SpiceMCP 的 26 工具** | 13 个是 `get_*` 状态查询，命名高度相似（get_candidate / get_previous_candidates / get_similar_candidates / get_failed_candidates / get_best_candidate） | 对 LLM 是选择困难区；作者的 docstring 甚至专门写 "Use this instead of replaying history"——说明他知道模型会乱用 |
| **spicelib-mcp 的错误处理** | `return f"ERROR: {e}"` 字符串 | 必须走 `isError` + 结构化 error——"那是模型读到并自我纠正的地方" |
| **gtnoble / spicelib 的返回粒度** | 全回原始向量 / 只回 `.npz` 路径让 agent 自己 np.load | 没有测量层；对无代码执行能力的客户端不可用 |

### 1.4 渐进式披露：三种已验证形态 + 一种已证伪

| 形态 | 案例 | 效果 |
|---|---|---|
| **① 少入口 + 判别式参数**（主流） | ltspice-mcp 的 `metric`(21)/`action`(5)/`op`(11)/`kind`(8)；blwfish/kicad-mcp 的 `operation=` 路由器 | 有效；input schema 用 discriminator 声明为独立分支，**每个分支只接受自己的字段** |
| **② 清单压缩 + 按需查参数** | ltspice-mcp `[tools] listing = "compact"`：**剥掉参数描述但保留结构/enum/default/required**，省约 **45%** 启动负载；再用 `inspect(kind="reference")` 按需取回字段表 | 有效，但有代价：22 次请求里 1 次因 compact 导致参数不匹配（靠错误信息挽回） |
| **③ 配置级 tool profile** | multisim 的 `core\|experiment\|optimization\|full` | 有效但被视为过渡；ltspice-mcp 0.5 的 `full(49)/agentic(41)` 在 0.6 被删——**收敛后的固定面才是终局** |
| **④ 隐藏式 dispatcher** | KiCAD `execute_tool` | ❌ **已证伪**（模型编造 schema） |

### 1.5 返回粒度的共识

- **测量值 inline、原始数据 out-of-band**——已形成行业共识：
  - ltspice-mcp 21 个 recipe 默认回 scalar（引用 arXiv:2507.10639：给模型 scalar 结果，
    o3 在电源基准上 solve rate 从 25.4% → **84.9%**）
  - spicebridge 单独设 `measure_*` 工具（run 出数据、measure 出数）
  - Casys 的 tran 只回 min/max/final + 时间戳，**明确拒绝暴露 raw**
- **波形三通道三保真度**：内联（有界 decimation，必须声明 `points_returned`/`points_total`）／
  artifact handle（`{path, sha256, content_type, bytes}`）／给人看的图
- **warning 与 error 分离，不打"可信度分"**：
  - ltspice-mcp 三通道：`observations`（数据可信度事实）≠ `warnings`（测量假设）≠ `failures`
  - **显式禁止** `confidence`/`unreliable`/`suspect`/`degraded` 字段——"surface facts, let the model judge"
  - SpiceMCP 的 `.meas` 陷阱 lint 与值同行返回（AC 的 dB 二次转换、WHEN vs FIND-AT 大小写）
- **envelope 形状统一**：`outcome` ∈ complete/partial/failed/in_progress；
  MCP 的 `isError` 只留给 call 级失败，单 item 失败用 `outcome:"partial"`

### 1.6 其他反复出现的模式

- **服务端持有状态**：SQLite/spool + `circuit_id`/`job_id`/内容 hash 三选一
- **内容寻址 + 幂等**：`request_id` + payload fingerprint（同 id 同 payload 重放，
  不同 payload 报 `idempotency_conflict`）
- **多求解器 = 每次调用的参数，不是启动配置**：ltspice-mcp 的
  `execution.simulator: "ltspice"|"ngspice"|"qspice"`；
  **结果解析跟随 job 记录的求解器方言**，不跟 session 默认
  （spicelib-mcp 的"环境变量选一个引擎"直接排除交叉验证需求）

---

## 2. 设计决策（2026-09-29 定稿）

**外部评审**：与 GPT 的讨论（记录见 `gpt_qa/spicehappy-mcp-design.md`）+ 同类项目调研，
两项结论一致收敛到同一点。

### 2.1 工具面草案：7 个（历史决策，已被 §2.10 取代）

> 保留此节作为决策演进记录：7 工具面是"每个能力一个工具"的方案；
> §2.10 在其上叠加了渐进式发现（暴露 5 个，其余收进 catalog）。

| 工具 | 参数轮廓 | 对应 core |
|---|---|---|
| `sim_run` | `input`, `solver?`, `analysis?`, `measurements?`, `options?`, `execution?` | `runOne()` |
| `sim_compare` | `input`, `solvers[]`, `measurements[]`, `tolerances?`, `options?`, `execution?` | `crossValidateByRun()` |
| `sim_sweep` | `input`, `solver?`, `sweep`(SweepSpec\|MonteCarloSpec), `measurements[]`, `options?`, `execution?` | `runSweep()` |
| `models` | `action` = `decrypt` \| `extract` \| `inventory` \| `find` | `decrypt` 路由 / `core/tina` |
| `measure` | `run_id`\|`artifact`, `measurements[]` | `measureAc` / `measureTran` |
| `jobs` | `action` = `status` \| `wait` \| `cancel` \| `list`, `job_id?` | （新增，任务表） |
| `inspect` | `kind` = `solvers` \| `metrics` \| `models` \| `limits` | `detect()` / 注册表 |

### 2.2 run / compare / sweep **不合并**（否决方案 B 的 simulate(mode=...)）

三个操作的**参数拓扑已经不同**，压成 `simulate(mode=...)` 会产生大量条件字段
（`mode=run` 时 solvers/sweep 无意义；`mode=compare` 时 solver/sweep 无意义）。
真正的问题不是 token 数，而是**模型必须同时解决"选工具"和"填子协议"两个问题**。

**判别式合并的适用条件**（GPT 给的判据，很实用）：
1. 输入对象主体相同 2. 参数大部分共享 3. operation 只是 CRUD/生命周期动作
4. 结果结构基本相同 5. 错选 action 的后果较小

`models(action=...)` / `jobs(action=...)` 全部满足 → 合并。
`simulate(mode=...)` 只满足部分 → 拆分。

**可操作标准**：不看"业务概念是否同类"，看**不同 action 之间 schema 的交集**。
交集只有 30~50% 时，拆开更清楚。

### 2.3 求解器：参数 + 配置默认（两层都要）

```
调用显式 solver → 用它
调用未指定     → 用服务端配置的 default_solver
```

- **绝不允许"检测到哪个就偷偷选哪个"成为正常语义**（不确定性来源）
- `sim_compare` 要求**显式 `solvers: [...]` 数组**；不设 `solver: "all"` 这类魔法串
  （"所有"的语义很快会分裂：installed / enabled / compatible / 含 experimental？）
- `sim_sweep` 只接受单个 `solver?`——它本质是 N 次仿真执行，不是交叉验证；
  **不提前把 solver × sweep 二维组合塞进去**（真有需要时用 compare 的批量能力或后续 DSL）

### 2.4 渐进式披露：分层做，但**不做激进 PD**（历史决策，见 §2.10 更新）

7 个工具离"工具爆炸"很远，不需要激进手段。优先级：

| 层 | 做法 | 说明 |
|---|---|---|
| ① | **清晰的小工具面** | 就是上面 7 个——这是最有效的 disclosure |
| ② | `inspect` 做**能力发现** | `kind=solvers` 返回可用求解器+版本+能力；`kind=metrics` 返回可用指标。**不做 schema 发现**（KiCAD `execute_tool` 的反证：schema 换成运行时协议后模型开始编造接口） |
| ③ | **compact 描述** | 压 description，**不压 JSON Schema**；enum 值自描述（`ac.bandwidth_3db`）让描述可以很短 |
| ④ | **profile：先不做** | 7 个工具省 2 个 schema 收益太低却引入隐含状态。等扩到 12~20 个（optimize/fit_model/convert/schematic/plot/export）再引入 `core/modeling/full` 三档 |

> **2026-10-20 更新**：用户明确要求"不要暴露过多工具"（tools/list ≤5）。
> 第 ③ 层进一步做成 **search 只给短描述、describe 给完整 schema** 的运行时发现；
> 第 ② 层"不做 schema 发现"的限制被 **describe 返回完整 JSON Schema** 解锁
> （不是 KiCAD 式"只给工具名"）。细节见 §2.10。

### 2.5 返回粒度：三层结果（关键设计）

| 层 | 内容 | 时机 |
|---|---|---|
| ① execution summary | `run_id` / `solver` / `status` / `analysis` / `warnings[]` / `artifacts` | **始终返回** |
| ② native measurements | `.meas` 原生值（`gain: 19.98`, `ugbw: 1034200`） | **始终返回**（成本低，是仿真直接产物） |
| ③ semantic measurements | `measurements: MeasurementSpec[]` 指定的语义指标 | **按请求计算** |

**为什么第三层不能默认全算**（GPT 的关键洞察，与工程现实一致）：
很多指标的"无参数自动计算"根本没有严格语义——

- **bandwidth**：哪个 transfer function？相对 DC gain 还是 peak gain？第一个还是最后一个 crossing？
- **overshoot**：哪个信号？目标值或稳态推断方式？时间窗口？
- **phase margin**：哪个 loop gain？正负反馈符号约定？哪个 0 dB crossing？多 crossing 怎么办？

"AC 仿真默认把所有 AC 指标算出来"会制造**貌似精确但语义未经指定的数字**——
这比 token 成本严重得多。

```ts
type MeasurementSpec =
  | { metric: 'ac.bandwidth_3db'; signal: string; reference?: string }
  | { metric: 'ac.phase_margin'; loop_gain: string }
  | { metric: 'tran.overshoot_pct'; signal: string; target?: number; window?: TimeRange }
  | { metric: 'noise.integrated_rms'; signal: string; from_hz: number; to_hz: number }
```

若客户端对复杂 `oneOf` 支持不稳，退化为扁平 `{metric, signal?, reference?, from?, to?, options?}`
——但常用字段仍要显式化。

### 2.6 `measure` 独立保留（与 sim_run.measurements 不重复）

两者生命周期不同：

```
sim_run.measurements  = eager measurement（跑仿真时顺便算）
measure(run_id, ...)  = post-hoc measurement（对已有 artifact 反复做不同分析，免重跑）
```

典型场景：`sim_run` 看完结果才想起"再算一下 10Hz~20kHz 的积分噪声"。

### 2.7 `jobs` 严格限定为生命周期

只保留 `status | wait | cancel | list`。**不扩成** results/logs/retry/clone/compare/export。
结果读取属于对应资源（`sim_run` / `measure` / artifact）。
这样 `jobs` 始终只是 execution control plane。

### 2.8 六个易漏的陷阱（设计时就要处理）

| # | 陷阱 | 对策 |
|---|---|---|
| ① | **同步/异步边界不确定** | `execution.mode: auto\|sync\|async`；**返回形态明确区分** `state:"completed"` vs `state:"queued", job_id`——不能出现"同一字段有时是结果有时是 job handle" |
| ② | **run identity 不是一等公民** | `job_id` / `run_id` / `artifact_id` 三者语义分开；compare/sweep 是父 job 带 child runs（`job_123 → run_lt_001 / run_ng_001`），必须能定位单个 child |
| ③ | **compare 只返回 pass/fail** | 必须返回结构化差异：每引擎的值 + spread（绝对/相对）+ tolerance + status ∈ `within_tolerance`/`outside_tolerance`/`not_comparable`。**不给 confidence 分数** |
| ④ | **warning 只有自然语言** | 机器可读 code：`{code, severity, solver, message, location}` |
| ⑤ | **把仿真失败当 MCP error** | 分离：不收敛是**正常领域结果**（`status: "simulation_failed"` + `failure.kind: "convergence"`）；MCP 错误只留给 schema 错/文件不存在/内部异常 |
| ⑥ | **artifact handle 成垃圾桶** | 原则：**几十 KB 内且直接决定下一步推理的数据 inline；高维数组/波形/日志/二进制走 artifact** |
| ⑦ | **缺 provenance** | 记录 `solver_version` / `netlist_hash` / `model_hashes` / `effective_options`（回答"昨天和今天为何不同"）；解密产物额外记 source hash + 方法版本 + output hash |

### 2.9 三个最值得坚持的原则

1. **工具数量只压到"意图容易选"的程度**，不追求数学最少
2. **判别式只用于同一资源上的操作**，不用于 schema 差异大的业务流程
3. **仿真执行 / 执行管理 / 后处理 / artifact 四个生命周期概念保持分离**

### 2.10 渐进式发现（v0.3.0 最终实现）

**用户要求**：`tools/list` 不要暴露过多工具（≤5）。MCP 客户端启动时每个工具的 schema
都要常驻上下文；能力从 7 扩到 14 后如果每个都暴露，选择准确率与 context 成本都会变差。

**最终表面：5 个工具**

| 暴露工具 | 说明 |
|---|---|
| `sim_run` / `sim_compare` / `sim_sweep` | 仿真三件套（参数拓扑不同，不合并，见 §2.2） |
| `inspect` | 能力/边界/指标/模型来源查询（`kind` = solvers \| limits \| metrics \| models） |
| `spicehappy` | **网关**：`action` = `search` \| `describe` \| `call` |

**内部 catalog：16 项**（每项一个 zod object schema，是参数的唯一权威）

| name | category | 一句话 |
|---|---|---|
| `sim_run` / `sim_compare` / `sim_sweep` / `inspect` | sim | 同暴露工具（网关也可 call，保持单一实现） |
| `schematic_import` | schematic | `.asc` → 网表 + 结构化 `ImportReport`（器件/网络/指令/符号来源/warnings/sha256），fail-closed |
| `tsc_export` | schematic | `.tsc` → 每分析一个网表 + manifest（纯静态，无 TINA/Frida；缺模型可显式放行） |
| `models_inventory` | models | 扫描模型目录：格式统计 + TINA `.tld` 索引（型号/引脚/加密标记） |
| `models_decrypt` | models | 按文件头路由解密（TINA 静态 / `.TSM` / PSpice/LTspice / 明文），可带结构校验 |
| `models_extract` | models | 提取 `.TSC` 内嵌 PSpice 文本，或 `.TSM` 宏容器里的 `.SUBCKT` 网表 |
| `models_find` | models | 按名字在模型库中找 `.SUBCKT/.MODEL`（TINA 加密库先静态解密） |
| `measure` | measure | 对已有 `.raw` 后处理，指标与 `sim_run` 同源（`core/validate/metrics`） |
| `jobs_run` / `jobs_status` / `jobs_wait` / `jobs_cancel` / `jobs_list` | jobs | 异步执行控制面（进程内任务表） |

**原理图导入/导出（v0.6.1 新增，回应 agent 化交付）**：

- `schematic_import`：与 CLI `schematic` 同一入口（`core/import/ltspice-asc.ts`），
  返回 `{source, netlist, netlistPath, report}`；`out` 给出时落盘，便于随后把同一路径
  交给 `sim_run`（`circuit.path` 支持 `.asc`，结果带 `circuit.importedFrom="asc"`）。
  失败语义与 CLI 一致：未知符号 / 层次 / 总线 / 多页 / 未连接引脚 → 报错（fail-closed），
  仅 `allowUnconnected:true` 才把未连接引脚降级为 warning。
- `tsc_export`：与 CLI `tsc-export` 同一套静态导出（不启动 TINA/Frida），
  返回 `{manifest, manifestPath, netlistFiles}`；未支持记录 / 0 组件 / 外部模型缺失
  （未显式 `allowMissingModels:true`）一律拒绝写出网表。
- 推荐 agent 用法：**先 import 检查，再仿真**——`schematic_import` 拿 `ImportReport`
  核对器件/网络/悬空引脚，再把同一 `.asc` 路径交给 `sim_run`；`.tsc` 先 `tsc_export`
  看 manifest 的 `modelsMissing`/warnings，再仿真导出的 `.cir`。这两个条目仍只通过网关
  发现/调用，`tools/list` 保持 5 个不变。

**三个动作的契约**（实现：`src/mcp/registry.ts`）：

1. `search`：`{query?}` → `{entries:[{name,title,description,category}], total, hint}`。
   **不返回 schema**——这是省 context 的关键；无 query 时返回全部 16 个名字。
2. `describe`：`{name}` → `{name,title,description,category,details?,inputSchema,examples?}`。
   `inputSchema` 由同一份 zod 定义生成 JSON Schema（draft 2020-12、input 口径，含
   `required` 与字段 description）——模型不需要猜字段名/类型。
3. `call`：`{name, arguments}` → 用**同一个 zod schema** 校验后执行；成功返回
   `{name, result}`，参数错误返回 `isError:true` 且带 `issues:[{path,message}]`，
   未知条目提示先 `search`。

**为什么这次不重蹈 §1.3 的 KiCAD 覆辙**（KiCAD `execute_tool` 失败在"只给工具名、
让模型猜 schema"）：

- 必须在 `describe` 拿到**完整 schema** 才能可靠 `call`；schema 与运行时校验共用一份
  zod 定义，不存在"文档说一套、执行另一套"。
- 4 个高频操作（run/compare/sweep/inspect）**仍然显式暴露**；网关不是所有能力的唯一入口。
- 网关 description 明确 "Search first, describe before call"；`call` 的校验错误机读、
  可自我纠正（字段路径 + 原因）。

**代价与边界（如实记录）**：

- 发现多一次往返（search→describe→call）；高频 4 工具不受影响。
- `search` 只省 schema，不省"能力存在性"——无 query 时仍会列出全部 16 个名字。
- `measure` 目前返回固定指标集（AC 增益/带宽/相位、瞬态统计/上升沿、噪声 spot/积分），
  尚未实现 §2.5 的 `MeasurementSpec` 语义指标分发层。
- `jobs` 是进程内任务表：不跨 MCP 进程重启持久化；`list` 不内联结果。
- `models_find` 是有界扫描（默认 ≤600 文件），PSpice/LTspice 加密文件跳过（需 spice-crypt）。

---

## 3. 与现有 core 的对应关系（实现参考）

| MCP 概念 | 现成实现 | 缺口 |
|---|---|---|
| `sim_run` | `core/validate/run-compare.ts` 的 `runOne()` | 需把 `SolverRunSummary` 扩成带 `run_id`/provenance |
| `sim_compare` | 同文件 `crossValidateByRun()` + `compare.ts` | 报告结构需补 spread/tolerance/status（现为 pass/warn/fail） |
| `sim_sweep` | `core/sweep/run-sweep.ts` 的 `runSweep()` | 已支持直方图/统计；需接 `measurements` 规格 |
| `models` | `cli/decrypt.ts` 路由 + `core/tina/tsc.ts`/`tsm.ts` | ✅ v0.3.0 已实现（catalog `models_*`）；后续可把 `decryptModel` 下沉到 `core/decrypt/`（见 DEVELOPMENT.md §2 反例） |
| `schematic_import` | `core/import/ltspice-asc.ts` + `cli/schematic.ts` | ✅ v0.6.1 已实现（catalog `schematic_import`）；与 CLI 同一导入入口、同一 fail-closed 语义 |
| `tsc_export` | `cli/tsc-export.ts` 的静态导出核心 | ✅ v0.6.1 已实现（catalog `tsc_export`）；纯静态、无 TINA/Frida |
| `measure` | `core/raw/parse.ts` + `core/validate/metrics.ts` | ✅ 已实现固定指标集；`MeasurementSpec` 语义指标分发层待做 |
| `jobs` | 无 | ✅ 已实现 `src/mcp/jobs.ts`（内存任务表，见 §2.10）；持久化/结果 out-of-band 待做 |
| `inspect(kind=solvers)` | `solvers/detect()` | ✅ 直接可用 |
| `inspect(kind=metrics)` | `core/validate/metrics.ts` | ✅ 已实现指标键清单 |
| `inspect(kind=models)` | `config.ts` 路径解析 | ✅ 已实现（TINA 安装/解密目录/modelDirs） |

