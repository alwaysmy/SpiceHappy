# 原生引擎已知问题与限制

> 状态快照：2026-12-06（v0.13.1）。范围：`src/core/native/`（TS MNA 引擎）与 WASM 线性后端。
> 本文是**仍存在的问题**的汇总入口；能力边界（明确不做）以 [`native-engine.md`](native-engine.md) §7 为准，
> 结构性债务见 [`native-engine-architecture.md`](native-engine-architecture.md)，算法差距见 [`solver-algorithms.md`](solver-algorithms.md)。
>
> 维护约定：修好一项 → 移到 §2“已修复”并附测试/证据；新增能力或边界 → 同步更新
> [`native-engine.md`](native-engine.md) §1/§7 与本文。

## 1. 仍存在的问题

### KI-1 波形源 Monte Carlo 扰动无效且无 warning

- **现象**：对 `PULSE`/`SIN`/`PWL` 的 V/I 源做 MC 扰动时，`montecarlo.ts` 只修改
  `NativeElement.value`；而 `circuit.ts::sourceAt()` 在存在 `source` 波形时完全忽略
  `value`，因此采样结果与未扰动相同，也没有 warning。
- **影响**：波形源电路的 MC σ / 良率会被低估甚至完全失真。目前扰动只对 R/C/L 和
  DC 源（无波形）真正生效。
- **复现**：`spicehappy mc <含 PULSE 源的网表> --mc "V1:0.1" ...`
- **规避**：扰动 R/C/L，或改用 DC 源/参数化波形；必要时先手工展开波形。
- **修复方向**：检测到 `el.source` 时 fail-closed，或扰动波形参数（`v1/v2`、`vo/va`、
  `points`）；补一条“波形源扰动确实改变结果”的测试。
- **证据**：`src/core/native/montecarlo.ts`（只写 `el.value`）、
  `src/core/native/circuit.ts::sourceAt`。

### KI-2 无 `.model` 的 D/Q/M 在 native 可跑，外部求解器报错

- **现象**：native 对没有 `.model` 的 D/Q/M 使用内置默认参数（例如二极管
  `DEFAULT_IS = 1e-14`）继续计算；ngspice/LTspice 通常要求显式模型，会直接报错。
- **影响**：同一张网表并非“两边都能跑”，native↔外部对拍的可比边界比文档暗示的窄；
  结果不能直接互相验证。
- **规避**：对拍/交付网表显式写 `.model`；native 侧建议 fail-closed 或至少 warning。
- **证据**：`src/core/native/circuit.ts`（`DEFAULT_IS` 等默认参数）、
  `src/core/native/netlist.ts`（只对“引用未知模型”报错，未要求必须给模型）。

### KI-3 native 与早期 Python 原型同源双实现

- **现状**：`circuit.ts` / `montecarlo.ts` 头注写明是
  “Port of the validated Python prototype（`sim_proto.py` / `sim_mc.py`）”，
  但原型不在本仓库，也没有跨仓库一致性测试；两份算法长期并行维护。
- **历史漂移**：LHS + `normal` 曾在两边行为不同；MC 文档数字曾混用原型值
  （后者已在 [`native-engine.md`](native-engine.md) §6 加口径注记）。
- **影响**：修复不同步、数字口径混用；重构时容易把“原型行为”误当成产品契约。
- **建议**：把 native 定为唯一产品实现；原型只作研究/对拍参考。若必须保留双份，
  增加跨实现一致性测试，并在两份代码头注里写清仓库/路径。

### KI-4 TSC 导出与 native 不可组合

- **现状**：TSC 静态导出会产出 `X` 子电路、`.subckt` 块与 `{param}` 表达式；
  native 明确拒绝 `.subckt` / `.include` / 参数表达式，只能吃展平后的
  R/C/L/V/I/E/G/F/H/D/Q/M 子集。
- **影响**：`tsc-export` 生成的网表默认面向 LTspice/ngspice，不能直接
  `sim -s native`；需要先展平/替换子电路。
- **证据**：`docs/native-engine.md` §1/§7；`src/core/tina/tsc-netlist.ts`
  （生成 `.subckt` 与 `X` 行）。

### KI-5 可靠性矩阵仍有覆盖缺口

这些不是单点 bug，而是“没有测试/门禁固定住”的风险：

- **非线性 AC**：v0.13 起支持 D/Q/M 在 DC 工作点线性化后的**低频**小信号，
  但器件没有电荷/电容模型，高频滚降与寄生不建模；对拍样本仍少。
- **振荡器**：只有外部 LC/RC + 理想源的 `.ic` 频率对拍；真实晶体管振荡器
  （Colpitts/皮尔斯/环形等，依赖器件寄生）仍不可信，幅度也不参与对拍。
- **守恒性 / fuzz / 性能回归**：无电荷守恒 property test、无随机网表 fuzz、
  CI 无 bench 回归阈值。
- **器件寄生**：D/Q/M 无结电容、扩散电荷、`RS/RD/RSH`、Early、体效应；
  开关电源定量、通用 FFT 频谱、时域 FRA 不在可信范围。
- 详见 [`native-engine-architecture.md`](native-engine-architecture.md) §5、
  [`solver-algorithms.md`](solver-algorithms.md)、
  [`native-engine.md`](native-engine.md) §1.2/§7。

### KI-6 固定步长瞬态误差

- **现状**：`.tran` 固定步长（首步 BE、后续 trap），无 LTE/自适应控制；
  误差量级约 `1e-4`，取决于用户给的 `tstep`/`tmax`。
- **影响**：开关/振荡/高 Q 电路要么手动拍小步长，要么精度不可控；
  native↔外部比较必须使用专用容差（[`native-engine.md`](native-engine.md) §4）。
- **性质**：这是当前设计边界，不是 bug；改进路径是 LTE/自适应步长与收敛
  continuation（见 [`solver-algorithms.md`](solver-algorithms.md) §12）。

### KI-7 收敛失败样例仍存在

- `mos_inverter/tran`、`mos_diffpair/op` 在基准中仍失败（matrix singular /
  不收敛），失败样本保留在 `bench/solver-comparison/results.json`。
- **影响**：不是所有 MOS 电路都能跑；失败是显式的，不会静默给假结果。
- **证据**：[`../bench/solver-comparison/report.md`](../bench/solver-comparison/report.md)、
  [`../CHANGELOG.md`](../CHANGELOG.md) 的 native 条目。

## 2. 已修复（保留历史，避免旧文档/旧结论误导）

| 问题 | 修复 | 验证/位置 |
|---|---|---|
| `.dc` 指标被误判为 AC（`includes('ac')` 命中 “DC transfer characteristic”） | 先匹配 `dc transfer`/`dc sweep` | `src/core/validate/metrics.ts`；`.dc` 回归 |
| `.tran ... UIC` 的 t=0 采样不满足电路约束 | t=0 用满足源/网络约束的一致性初值 | [`native-engine.md`](native-engine.md) §1；`tests/native-ic.test.ts` |
| native 比较容差对固定步长过紧 | native 专用容差档（绝对 1e-4 + series scale） | [`native-engine.md`](native-engine.md) §4；`tests/compare-native-tolerance.test.ts` |
| WASM 求解器零自动化测试 / 构建不可复现 | `wasm/PINS.json` + `verify-pins.mjs` + 测试 + CI pin 校验 | `wasm/verify-pins.mjs`；`.github/workflows/ci.yml` |
| LHS 忽略 `normal` 分布 | LHS 按 `normal` 采样 | `src/core/native/montecarlo.ts` |
| 未实现 SPICE “首行=标题” | `.title` 跳过；未识别行给 warning | `src/core/native/netlist.ts` |
| `.tran tstart` 静默忽略 / `tmax` 仅 warning | `tstart` 裁剪输出窗口、`tmax` 钳制步长 | [`native-engine.md`](native-engine.md) §1 |
| MC 文档数字混用 tina-re 原型值 | 改为本引擎实测 + 口径注记 | [`native-engine.md`](native-engine.md) §6 |
| LTspice 24 `.meas` 返回 `999999` 哨兵被当有效值 | 哨兵/回退表/`FAIL'ed` 剔除并 warning | [`measurement-playbook.md`](measurement-playbook.md)；[`architecture.md`](architecture.md) §5.5 |
| 模型参数白名单外“warning 后继续按简化模型算” | 默认 fail-closed；离线 override 标 `NON-DELIVERABLE` | [`native-engine.md`](native-engine.md) §1.3；`tests/native-model-params.test.ts` |
| CI 只检查 WASM 文件存在 | `verify-pins.mjs` 校验大小/sha256/exports | `.github/workflows/ci.yml` |

## 3. 明确不做（能力边界）

以 [`native-engine.md`](native-engine.md) §7 为准，包括：层次化子电路 /
`.include/.lib`、`.noise/.tf/.pz`、`.control`、自适应步长/LTE、传输线/开关/JFET/
耦合电感/行为源、器件寄生、`.ic` 的高级形式。这些路径全部 fail-closed，不会静默近似。

## 4. 相关文档

- [`native-engine.md`](native-engine.md) —— 能力清单、模型参数白名单、对拍与容差
- [`native-engine-architecture.md`](native-engine-architecture.md) —— 分层/职责/迁移步骤/可靠性矩阵
- [`solver-algorithms.md`](solver-algorithms.md) —— 与 LTspice/ngspice 的算法差距（LTE、continuation、电荷积分、并行）
- [`../bench/solver-comparison/report.md`](../bench/solver-comparison/report.md)、
  [`../bench/complex-scenarios/report.md`](../bench/complex-scenarios/report.md) —— 实测失败与可信度
- [`../CHANGELOG.md`](../CHANGELOG.md) —— 逐版本修复记录
