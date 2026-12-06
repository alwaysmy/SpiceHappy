# native 引擎结构化评审与目标架构

> 对象：`src/core/native/`（v0.12 / `release/v0.12.0`，commit `aea0fd1`）。
> 目标：给出**不改变已验证数值行为**前提下的分层方案、迁移步骤、可靠性验证矩阵，作为后续重构与 v0.12/v0.13 测试计划的依据。
> 算法基线见 [`docs/solver-algorithms.md`](solver-algorithms.md)；能力边界见 [`docs/native-engine.md`](native-engine.md)。

## 1. 现状盘点

| 文件 | 行数 | 职责 | 说明 |
|---|---:|---|---|
| `circuit.ts` | 1555 | MNA 装配（实/复）、AC 位点表与快路径、Newton 求解、瞬态驱动、源波形求值、参数覆盖、求解器缓存/释放 | **超载最严重**：一个类同时是 assembler、integrator、analysis driver、cache owner |
| `analyze.ts` | 263 | 分析卡解析、raw plot 构造、指标提取、`.meas` 调度 | 也包含 `.dc` 扫描循环（与 solver 职责重叠） |
| `netlist.ts` | 358 | 原生网表解析、器件/模型/波形校验（fail-closed） | 边界清晰，是当前最干净的一层 |
| `meas.ts` | 638 | `.meas` 子集解析与求值（tran/ac/dc） | 纯后处理，依赖 raw 数据 |
| `montecarlo.ts` | 303 | 采样（MC/LHS）、参数扰动、统计 | 在上层调用 `runNativeAnalysis`，边界尚可 |
| `backend.ts` | 76 | WASM/稠密后端选择、`SPICEHAPPY_DISABLE_WASM` 等 | 工厂层，依赖 `sim/sparse-solver` |

依赖方向（当前）：

```
netlist → circuit → sim/sparse-solver (WASM|dense)
   ↑         ↑
analyze → montecarlo（复用 runNativeAnalysis）
   ↑
runner/server/mcp（不感知 native 内部）
```

**主要数据流**：`parseNativeNetlist` → `NativeCircuit`（构造时建节点索引、器件分组）→ `runNativeAnalysisOn` 按分析卡调 `solveDc/solveTran/acSweep` → 转成 `RawFile` → `extractMetrics` + `.meas`。

## 2. 耦合点与可维护性问题（Top 5 之外的细节见 §2.6）

### 2.1 `circuit.ts` 单类承担 6 类职责（P0）

`NativeCircuit` 同时持有：节点/器件索引与参数、实矩阵装配（`assembleReal`/`assembleRhsReal`）、复矩阵装配（`assembleAc`/AC 位点表/快路径）、非线性器件求值与限幅（内联在装配循环里）、DC/瞬态 Newton 循环与积分循环、求解器缓存与释放（`realCache`/`complexCache`/`acFast`/`complexSymbolic`）。

后果：任何数值改动（新增器件、换积分器、加 LTE、改收敛判据）都要改同一个 1500+ 行文件；审查面巨大；单测只能端到端打。

### 2.2 隐式共享状态与生命周期（P0）

- `lastBranches`、`realCache`、`complexCache`、`acFast`、`complexSymbolic(Broken)` 都是可变实例状态，无统一 reset；`dispose()` 只在 `ownsSolvers` 时释放 solver，缓存语义分散。
- 同一 `NativeCircuit` 实例会被 `.dc` 循环、`.op`→`.tran`（内部先 `solveDc`）复用，状态跨分析泄漏只能靠“巧合正确”。例：`.op` 后紧接 `.tran` 时 `acFast` 不会被使用，但若后续增加“先 AC 后 TRAN”的分析组合就会踩到。
- `factorizeFastAc` 的 fallback 标记 `complexSymbolicBroken` 是典型的“补丁状态”，说明 ABI 复用与求解器缓存缺少明确的所有权模型。

### 2.3 错误边界：全是字符串异常（P0）

`src/core/native/` 共 **72 处 `throw new Error(...)`**（circuit 23 / netlist 21 / analyze 16 / montecarlo 11 / meas 1），全部是面向人的字符串，没有：

- 错误分类（**输入错误 / 不支持 / 数值不收敛 / 奇异 / 内部 bug / 资源上限**）；
- 稳定错误码（CLI/HTTP/MCP 只能靠字符串或正则区分）；
- 结构化上下文（器件名、节点、时间点、迭代次数）——只有部分消息里手写；
- 与外部 solver 错误模型的对齐（LTspice/ngspice 退出码 → SimResult.fail-closed 的映射在 runner 层另写一套）。

后果：fail-closed 的“可信范围”只能靠展示页文案维护；API 消费者无法程序化判断“该重试、该换 solver、还是输入有误”。

### 2.4 分析与数值内核耦合（P1）

- `.tran` 的积分循环内联了：步长决策（固定）、Newton 循环（100 次上限）、线性 LU 复用判定（`linearCsc`/`luReady`）、采样窗口（tstart）、初值流程（UIC/DC）、trap 状态更新（`stateIc`/`stateVl`）—— 共 1 个函数 ~200 行。
- `.dc` 扫描循环写在 `analyze.ts` 而不是 driver 层，一边调 `circuit.solveDc` 一边拼 `Float64Array`。
- 没有 `Integrator` / `NewtonSolver` 接口，因此**无法在不改 driver 的情况下**替换为 LTE 自适应步长（v0.13 计划）或 Gear。

### 2.5 器件模型的“六处修改”问题（P1）

新增/修改一个非线性器件，需要同步改 6 个位置：

1. `netlist.ts`：`NativeElementKind`、解析分支、模型参数白名单、`UNSUPPORTED` 表；
2. `circuit.ts`：构造分组（`diodes/bjts/mosfets`）、`branchList`（若有支路行）；
3. `assembleReal` 的非线性求值段（或新建循环）；
4. `assembleAc` / `acAssemblyPlan`（若支持 AC）；
5. Newton 循环里的限幅与状态数组（`stateVd/Vb/Vm`、`limit()` 调用、delta 归一）；
6. 瞬态状态推进（trap 电荷/电流历史，若涉及储能）。

任何一处漏改通常只会在某个分析组合上暴露，且现有测试以端到端为主，覆盖不到组合。

### 2.6 其它

- `assembleReal` 的 options 对象带 9 个 optional 字段（mode/dt/method/stateV/stateI/stateIc/stateVl/vd/vb/vm/sourceOverride/time），调用点靠“传对子集”的隐式契约；`exactOptionalPropertyTypes` 下容易写出 `undefined` 陷阱。
- `AcPlanEntry`/`AcFastPattern`/`AcVaryingElement` 是私有类型；AC 快路径与 builder 路径的正确性只靠首频点逐元素校验，无独立单测。
- 性能热点 `RealCscBuilder.add()`（Map + 平数组）被抽象时不能包一层虚调用——重构需保留具体类/内联。
- `docs/native-engine.md` 偏“能力清单”，缺少“层次/职责/错误语义”的架构描述（本文补齐）。
- bench 已有 `bench/scenarios.mjs` + `bench/baseline.json`，但无 CI 回归阈值（人为看数）。

## 3. 目标分层

```
┌────────────────────────────────────────────────────────────────────┐
│ orchestration: backend.ts / analyze.ts / montecarlo.ts / runner     │
│  (solver selection, analysis card routing, result → RawFile/metrics)│
└───────────────▲────────────────────────────────────────────────────┘
                │ AnalysisRequest / SimResult / NativeError
┌───────────────┴────────────────────────────────────────────────────┐
│ analysis drivers: OpDriver · DcDriver · TranDriver · AcDriver       │
│  (只负责窗口/采样/初值/迭代推进；不直接装配矩阵)                     │
└──────▲──────────────▲──────────────▲──────────────▲────────────────┘
       │              │              │              │
┌──────┴─────┐ ┌──────┴─────┐ ┌──────┴─────┐ ┌──────┴──────┐
│ integrator │ │ nonlinear  │ │  post-     │ │  ac driver  │
│ BE/trap/   │ │ solver     │ │ processing │ │  (linearize │
│ gear + LTE │ │ Newton +   │ │ .meas/FFT  │ │   at OP)    │
│ + step ctl │ │ continuation│ │            │ │             │
└──────▲─────┘ └──────▲─────┘ └────────────┘ └──────▲──────┘
       │              │                            │
┌──────┴──────────────┴────────────────────────────┴─────────────────┐
│ mna assembler (real / complex) + pattern / position-table            │
│  · device registry: 每个器件实现 stamp/eval/limit/trunc/state        │
└──────────────▲─────────────────────────────────────────────────────┘
               │ CSC + RHS / complex CSC + RHS
┌──────────────┴─────────────────────────────────────────────────────┐
│ linear backend: SparseSolver / ComplexSparseSolver (WASM Eigen /    │
│ dense fallback / future KLU)，含 symbolic reuse 与错误码            │
└──────────────▲─────────────────────────────────────────────────────┘
               │
┌──────────────┴─────────────────────────────────────────────────────┐
│ netlist: parse + validate (fail-closed) + model registry            │
└────────────────────────────────────────────────────────────────────┘
```

**依赖规则**：内层不 import 外层；`netlist` 不依赖任何数值类型；`assembler` 只依赖 `linear backend` 接口；`drivers` 只依赖 `assembler/solver/integrator` 接口；`analyze` 只做“分析卡 → driver 选择 → RawFile”。

### 3.1 关键接口草案

```ts
// device registry
interface DeviceModel {
  readonly kinds: NativeElementKind[];
  /** DC/瞬态线性化印记（含 RHS 项） */
  stamp(ctx: StampContext, e: NativeElement): void;
  /** 非线性器件：在给定迭代点上求 g/Id 与限幅建议 */
  evaluate?(ctx: EvalContext, e: NativeElement, v: NodeVector): DeviceEval | undefined;
  /** 器件级 LTE 估计（自适应步长用；返回允许的最大步长） */
  lte?(ctx: LteContext, e: NativeElement, state: DeviceState): number;
  /** 储能器件的电荷状态（电荷守恒骨架） */
  charge?(state: DeviceState): number;
  /** 器件状态向量布局（每器件若干个 double） */
  readonly stateSlots?: number;
}

interface LinearBackend {
  factorize(csc: Csc): void;            // 或 analyze + numeric 两段（复用）
  solve(rhs: Float64Array, out: Float64Array): void;
  readonly supportsSymbolicReuse: boolean;
}

interface NewtonSolver {
  solve(asm: Assembler, opts: NewtonOptions): NewtonResult; // converged/iterations/residual
}

interface TransientIntegrator {
  readonly method: 'be' | 'trap' | 'gear';
  step(ctx: IntegrationContext): StepResult;     // 含 LTE 允许步长、拒绝/接受
}

interface AnalysisDriver<Req, Res> {
  run(circuit: PreparedCircuit, req: Req, env: NumericEnv): Res;
}
```

`NumericEnv` 统一存放 solver 实例、缓存与错误上下文，替代当前散落的实例字段。

## 4. 迁移步骤（行为不变优先，每步独立可验证）

> 原则：**不重写已验证的数值内核**；每步先加测试再搬代码，验收标准固定：
> `npm run check` 全绿；现有 native 对拍（`tests/native-engine.test.ts` / `compare-native-tolerance.test.ts`）结果**逐位或 ≤1e-12 不变**；`bench` 的 native AC/OP 场景不回归（±5%）；每步单独 commit。

| 步骤 | 内容 | 验收 |
|---|---|---|
| 0 | 建立基线快照：对 `examples/smoke` + `bench` 典型电路保存 raw/solution 的 sha256 或逐位 JSON（测试内嵌 golden） | 快照可复现 |
| 1 | 抽 `DeviceModel` 注册表（先从 D 开始，再 Q/M），`assembleReal` 的 switch 改为遍历注册表；保留原函数作为 façade 保证行为 | 对拍逐位一致 |
| 2 | 抽 `MnaAssembler`（Real/Complex）与 `AcPlan`：把 `assembleReal`/`assembleRhsReal`/`assembleAc`/`buildAcFast`/`factorizeFastAc` 移出 `NativeCircuit` | 对拍一致；AC 快路径仍走 symbolic-reuse 分支 |
| 3 | 抽 `NewtonSolver`：收敛判据/限幅/迭代上限进入策略对象，先接现有“0.2 V 限幅 + max|Δ|<1e-8” | 对拍一致 |
| 4 | 抽 `TransientIntegrator`（仅 `fixedStep` 实现），`TranDriver` 改为“初始化 → 循环 integrator.step → 采样”；删除内联循环 | 对拍一致；LU 复用行为不变 |
| 5 | 抽 `AnalysisDriver`：`OpDriver/DcDriver/TranDriver/AcDriver`；`analyze.ts` 只负责解析与 RawFile | CLI/HTTP/MCP 行为不变 |
| 6 | 统一错误模型：`NativeErrorCode` 枚举 + `NativeError extends Error`（code/context），所有 throw 替换；runner/server 按 code 映射 fail-closed | 现有失败用例的错误消息前缀/退出码不变 |
| 7 | 新能力按层落地：LTE/自适应（integrator）、gmin/source stepping（Newton continuation）、非线性 AC（AC driver 的 OP 线性化）、FFT（post-processing） | 新单测 + 对拍（LTspice/ngspice）|

**不建议**：一次性大重写（风险高、对拍面大）；先做 2.1/2.3（职责与错误）再谈新功能。

## 5. 可靠性验证矩阵

> 每类都要有“参考对拍 + 负例（必须 fail-closed）+ 回归阈值”。参考 solver：LTspice（`-b` 无头）/ngspice（`ngspice_con -b`），对拍用 `compare` 指标（增益/带宽/相位/均值/纹波等），瞬态波形另存 golden。

| 类别 | 参考对拍 | 负例（必须失败且可定位） | 当前覆盖 | 缺口 |
|---|---|---|---|---|
| 线性 .op / 分压 | 解析解 + LTspice/ngspice | 浮空节点、电压源环、0 电阻 | native-engine 端到端 | 矩阵级单测、错误码断言 |
| 非线性 .op（D/Q/M） | LTspice/ngspice `.op` | 不可收敛偏置（mos_diffpair） | 有对拍（v0.11 起） | 已知失败项未被当作负例固定 |
| 齐纳/击穿 | LTspice/ngspice（v0.12 已修） | 反向电压超 BV、BV=0、IBV 缺失 | `native-engine.test.ts` zener | 温度/多模型组合 |
| 开关（二极管整流） | LTspice/ngspice 波形 | 理想开关（Ron=0）、不收敛 | 展示页有对拍 | 固定步长误差无阈值 |
| 振荡器/高 Q | LTspice/ngspice（频率） | 无 UIC 的振荡器 | ✅ 外部 LC/RC + 理想源（`tests/native-ic.test.ts`） | 真实晶体管振荡器仍不可信（依赖器件寄生）；幅度不参与对拍 |
| 线性 AC | 解析解（RC/分压/滤波）+ LTspice | 非线性器件 → 必须报错 | 有 | 单频点矩阵级断言 |
| 非线性 AC | LTspice/ngspice | v0.13 起 D/Q/M 在 DC 工作点线性化；不支持项仍 fail-closed | ✅ 低频小信号（二极管/BJT/MOS 对 ngspice ≤0.05 dB） | 无器件电荷/电容模型，高频滚降不建模；对拍样本仍少 |
| 瞬态精度 | LTspice/ngspice 波形（同 tstep） | 步长过大导致误差超阈值 | 部分 | 波形 golden + 误差阈值 |
| 收敛失败 | — | `maxNewtonIterations=0`、NaN/Inf 输入 | 部分 | 错误码+上下文断言 |
| 守恒性 | 解析能量/电荷（RC 放电、电容充放电总量） | 电荷不守恒的补偿模型 | ❌ | 新增 property test |
| 数值鲁棒 | — | 极大/极小值、重复节点、空网表 | netlist fail-closed | fuzz 随机网表 |
| 测量 .meas | 手算 + LTspice `.meas` | 不存在节点/事件 → warning 省略 | native-meas | TRIG/TARG 边界 |
| 蒙特卡洛 | 统计量（均值/σ）+ 固定 seed 复现 | seed 变化、非法 variation | montecarlo.test | 大 runs 上限/性能 |
| 性能回归 | `bench` native OP/AC 5k | 超阈值即失败 | ❌ | CI 阈值（现有 baseline.json） |
| 取消/释放 | 连续多次 run 无泄漏 | dispose 后调用必须报错 | 部分 | 生命周期单测 |
| 后端一致性 | WASM vs dense（`SPICEHAPPY_DISABLE_WASM`） | dense 不支持规模时明确报错 | 有 | 两者结果一致性断言 |

## 6. 测试基础设施建议

1. **矩阵级单测**：直接对 `RealCscBuilder`/`ComplexCscBuilder` 的输出做 golden（indptr/indices/data），覆盖每种器件、每种分析模式（dc/tran/init/ac）。
2. **解向量级 golden**：小电路（≤20 未知量）保存解向量，断言相对误差 ≤1e-12；配合 `examples/` 但不依赖外部 solver 可用性。
3. **failure golden**：每类负例保存 `{code, messagePattern, context}`，防止错误语义漂移。
4. **property tests**（fast-check 或手写随机）：随机 R/C/L 网络 vs 解析/稠密解；随机开关时刻检查能量单调性。
5. **对拍自动化**：`compare` 已有指标提取；把“参考结果”落成 golden JSON（记录 LTspice/ngspice 版本与 netlist 哈希），CI 无外部 solver 时可跳过但本地/发布前必跑。
6. **bench 阈值**：`bench/baseline.json` 已有 5k AC/OP 数据；给 `run-bench` 增加 `--assert`（相对 baseline ±x%）接入 CI（可选 job）。
7. **覆盖率门槛**：对 `src/core/native` 行覆盖率设下限（先 70%，逐步提高到 85%），防止重构期静默丢分支。

## 7. 风险与边界

- **性能**：装配热路径不能因接口抽象引入动态分派开销；`DeviceModel` 用具体函数数组/单态 switch 生成，不用 class 虚方法逐项调用（或 benchmark 门禁 ±5%）。
- **数值一致性**：任何重构先保留旧实现作为 façade，A/B 逐位比对后才删除。
- **发布节奏**：v0.13 起非线性 AC 与 `.four` 已落地，但器件寄生、通用 FFT 频谱、时域 FRA 与真实晶体管振荡器仍不在可信范围；新能力落地时同步更新展示页、`native-engine.md` 与 `known-issues.md`。
- **不做的部分**：KLU 接入、器件模型编译/查表、GPU，均在 LTE/收敛/非线性 AC 之后按需评估，不作为本轮重构目标。

## 8. 结论（给决策者的 5 句话）

1. `circuit.ts`（1555 行、6 类职责）是当前最主要的结构性债务；先拆职责再谈新功能。
2. 错误模型（72 处字符串 throw、无错误码/分类）直接限制 API 的 fail-closed 能力，应作为第一批重构。
3. 迁移按“器件注册表 → 装配器 → Newton → 积分器 → driver → 错误模型”六步走，每步以现有对拍逐位不变为门禁。
4. 可靠性矩阵补齐前，不应扩大 native 的“可信范围”；矩阵本身就是发布 gate。
5. 与算法差距对齐：P0 是 **LTE/自适应步长** 与 **收敛 continuation**（见 `docs/solver-algorithms.md` §12），它们必须在分层完成后才有干净的落点。
