# SPICE 现状调研与 SpiceHappy 错误复盘（2026-10）

> 目的：把 2026 年主流 SPICE 的工程实践与 SpiceHappy 本轮暴露的问题对齐，说明哪些错误是
> "实现 bug"，哪些是"验证方法/产品边界"问题，以及下一步应该怎么改。
> 本文引用公开资料与仓库内审计证据；对未取得原文的页面只做概括，不臆测内部算法。

## 1. 主流 SPICE 的现状（2026）

### 1.1 ngspice：开源参考实现仍在快速演进

ngspice 官方 NEWS 显示（截至 2026-10）：

- **47（2026-08-11）**：Pyplot（matplotlib 绘图）、Paranoia parallel（Valgrind 并行检查，50+ 例子）、
  VDMOS 软恢复模型、读写 WAV、code model 小信号噪声、PSS 周期稳态修正。
- **46（2026-03-29）**：`vec()`/`var()` 函数、`astate` code model、m3avg/mtimeavg 滤波、
  **voltage-based truncation error correction**、二极管软恢复、`linearize` 对 FFT 的更好支持、
  **CIDER 启用 KLU**。
- **45（2025-09-01）**：d_cosim 支持 GHDL VHDL 混合信号、BSIM 4.8.3、VBIC 改进、`.dc` 错误检查等。
- **43（2024-07-14）**：**KLU、OSDI、readline、OpenMP、XSPICE 成为标准配置**；VBIC/JFET/二极管模型更新。
- **42（2023-12-27）**：**KLU 矩阵求解器加入**；OpenVAF 编译的 Verilog-A 模型支持小信号噪声；
  d_process/d_cosim 数字协仿真。
- **39（2023-01-31）**：**OSDI 接口 + OpenVAF**，可访问现代短沟道/FinFET/双栅/SiGe/III-V 紧凑模型。

来源：[ngspice NEWS](https://ngspice.sourceforge.io/news.html)。

工程含义：
1. 主流开源实现已经把 **KLU 稀疏求解、Verilog-A/OSDI 紧凑模型、XSPICE 混合信号、CIDER、OpenMP**
   作为基础设施；"自己手写几个简化器件方程"不是现代 SPICE 的竞争方式。
2. **LTE/截断误差控制、模型 QA、收敛辅助**仍是持续投入点（46 还在改 truncation error）。
3. Verilog-A 紧凑模型（BSIM/BSIM-CMG/HiSIM/HICUM 等）通过 OpenVAF 编译为 OSDI 动态库，
   可被 ngspice/Xyce 等复用；不需要每个求解器重新实现模型。

### 1.2 ngspice 的质量保证方式（值得直接借鉴）

ngspice 官方 "Tests and quality assurance" 页面列出：

- **回归测试电路**：随发行版提供大量测试电路，覆盖多数器件；`make check` 启动回归测试，
  先做语法/功能测试，再用 **QA 仿真对比**验证 **BSIM3、BSIM4、HiSIM、HICUM** 模型实现；
  `--enable-shortcheck` 只跑 BSIM3/BSIM4。
- **Paranoia 测试**：大量 netlist 在 **Valgrind** 下运行，检查内存泄漏/非法访问；
  另有并行版，8 核约 6× 加速。
- **ISCAS85 大电路**（最多 3512 门）作为规模化基准。
- **KiCad/Eeschema 测试电路**：验证 ngspice shared library 与原理图耦合。
- 官方也明确欢迎社区贡献测试电路。

来源：[ngspice Quality](https://ngspice.sourceforge.io/quality.html)。

对照 SpiceHappy：我们的 `bench/solver-comparison` 只有 15 个自建小电路，
`npm run check` 里的 native 测试主要是 happy path；这远达不到"求解器可信"的行业最低标准。

### 1.3 Xyce：并行/大规模与 Verilog-A

Sandia 的 Xyce 是开源大规模并行 SPICE，官方页面显示 **Xyce 7.10** 已发布，
提供并行求解与 Verilog-A 模型接入教程；其定位是 HPC/大规模电路（含 HB、PCE、敏感性等）
而非"单机小电路最快"。

来源：[Xyce documentation/tutorials](https://xyce.sandia.gov/documentation-tutorials/)、[Xyce 官网](https://xyce.sandia.gov/)。

### 1.4 OpenVAF/OSDI：紧凑模型的现代做法

OpenVAF 是 Verilog-A 编译器（Rust + LLVM），把紧凑模型编译成 OSDI 动态库；
MOS-AK 2024 的 status update 明确：支持全部 CMC 模型、编译快、模型运行快、通过 OSDI 接入仿真器。

来源：[OpenVAF - status update, ecosystem, and a roadmap (Zenodo)](https://zenodo.org/records/14622027)、
[OpenVAF docs](https://openvaf.semimod.de/docs/)。

工程含义：如果目标是"真实模拟/电源设计可信"，正确的路线是 **复用标准紧凑模型（OSDI/Verilog-A）**
或明确声明只支持子集；继续手写简化 D/Q/M 方程并试图覆盖所有场景，会不断遇到本次这样的
模型/参数/收敛缺口。

### 1.5 求解器算法仍是难点

- KLU 是专门为电路矩阵设计的稀疏直接求解器（块三角、BTF），论文见
  [Algorithm 907: KLU, ACM TOMS](https://dl.acm.org/doi/abs/10.1145/1824801.1824814)。
- SPICE 的 DC 收敛问题多年未解，经典讨论见
  [Some standard SPICE dc algorithms revisited: why does SPICE still not converge?](https://ieeexplore.ieee.org/document/780151/metrics)。
- 主流做法：Newton + 器件限幅（pnjlim/fetlim）、gmin stepping、source stepping、
  pseudo-transient、LTE/自适应步长、电荷守恒积分。SpiceHappy native 目前只有阻尼 Newton +
  固定步长（见 `docs/solver-algorithms.md`），这解释了 `mos_diffpair .op` 与开关电源问题。

### 1.6 LTspice / 商业工具

LTspice 仍是 ADI 免费工具（[官方页面](https://www.analog.com/en/resources/design-tools-and-calculators/ltspice-simulator.html)），
LTspice 24 强调速度/易用与电路稳定性分析文章；其内部求解器细节未公开。
本仓库的对比只应把 LTspice 当"外部参考实现"，不能把它当算法规范。

## 2. 本会话暴露的错误复盘

### 2.1 最严重：静默语义丢失（不是"报错"，而是悄悄错）

| # | 错误 | 证据 | 根因 |
|---|---|---|---|
| 1 | TSC skip-set 把真实器件当仪器符号静默跳过（12/43/44/64/87/88/89/161 等） | `audit/exec/fix-tsc-skipset-risk.md` | 用 20 个 oracle 样本归纳"不出现=仪器"，没有真实器件白名单/负例；跳过是 warning 不是 error |
| 2 | 静态 TSC 导出**漏掉 power 源**（VPos 28V、Vps_DC 50V 不在 inventory，网表无 warning） | `audit/exec/fix-tsc-power-sources.md`、本会话 diff-top | reader 只扫描已知组件 magic，power 符号记录不在已解析 typeId；生成阶段"看不见"就无从报错 |
| 3 | 温度被静默忽略（100°C 二极管 VF 偏 21.2%） | `audit/exec/reliability-audit-v012.md` §S1 | `.temp/.options temp` 直接 `continue`，未进入模型参数 |
| 4 | PNP/PMOS 被静默当 NPN/NMOS（结果严重错误） | 同报告 §S2/§4 | 模型类型只按小写 `q/m` 匹配，`npn/pnp` 未进入白名单；未做极性校验 |
| 5 | 缺省 IBV 被静默用 IS（齐纳 +12.7%） | 同报告 §S2 | SPICE 默认 IBV=1e-3 未实现，`?? isat` 兜底错误 |
| 6 | 忽略模型参数无 warning（RS/CJO/TT/M/VAF/GAMMA 等） | 同报告 S3–S7 | 解析后未做"已支持参数集合"校验 |
| 7 | `.ic/.nodeset` 被忽略（振荡器不起振） | native 修复前 | 解析到 `.ic` 只 warning，未实现初值 |
| 8 | `.four/.fft` 不支持；`.options` 多项静默跳过 | 同报告 | 能力未实现时没有统一 fail-closed 策略 |

这些错误的共同点：**用"warning/继续"处理不确定语义**，导致最终网表/结果看起来正常但电气含义已错。
对电路仿真，静默错误比硬失败危险得多。

**Round 4 进展**：v0.12 / v0.13 已闭环 #3（温度）、#4（PNP/PMOS）、#5（默认 IBV）、#7（`.ic/.nodeset`）；
Round 4 / A2（v0.13.2 开发中）闭环 #6——native `.model`/实例参数改为默认 fail-closed
（白名单 D/Q/M + 仅离线诊断开关 `allowUnsupportedModelParams`，结果标 `NON-DELIVERABLE`）。

### 2.2 单点修复被当成"已修复"

- 齐纳第一次修复只在 `.op` 验证；`.tran` 对 BV≥2V 全部失败、`.dc` 0V 起步对 BV≥4V 失败
  （Newton 状态初值 0、limiter 0.02V×迭代上限 = 2/4V 行程）——`audit/exec/reliability-audit-v012.md`。
- 修复后独立审计又发现缺省 IBV/温度/PNP-PMOS，说明"一个 benchmark 案例 + 一个测试"不能代表
  器件/分析组合。
- 基准里的 zener 只用 `.op`，所以第一次"98.4%→0.58%"的改善掩盖了 `.tran/.dc` 不可用。

根因：没有 **模型 × 分析 × 参数** 的测试矩阵；用单一成功点外推。

### 2.3 模型保真度不足却不总是显式

- native 二极管最初只有正向 Shockley；BJT 无 Early/电容；MOS 无体效应/电荷；无 RS/CJ/TT。
- 这些在复杂场景里直接变成：buck 2.63% 偏差、boost 外部参考分歧、BJT THD 9.3% 偏差、
  开关电源不可定量。
- 后期虽加了 warning 与 trust matrix，但**运行时仍可能用简化模型给出"看似合理"的数**。
  按"整体可信"标准，这类参数在关键分析（tran/AC）出现时至少应显式声明"该参数未建模"。

### 2.4 分析与算法覆盖缺口

- 非线性 AC 直到 v0.13 才支持（低频线性化）；此前直接报错——这点是可见的，比静默错好。
- 无 LTE/自适应步长、无 gmin/source stepping、无电荷状态；固定步长导致收敛/精度问题。
- 无通用 FFT 频谱、无内置时域 FRA；`.four` 只是最后整周期谐波后处理。
- 无 `.noise/.tf/.pz`；无 PSS/HB 等。
- 这些是"能力边界"，应继续在页面/文档明确，不能靠路线图代替。

### 2.5 验证与发布流程问题

- 早期测试以 happy path 为主，缺少：负例、物理不变量（KCL/能量/连续性）、参数扫描、
  随机差分、失败样本保留、跨分析组合。
- `bench/solver-comparison` 长期不在 `npm run check` 门禁；页面数字先手写后改数据驱动，
  出现过 footer `0.12.0-dev`、TSC callout 旧句、页面"不做齐纳击穿"矛盾。
- 发布节奏出现 v0.12.0/v0.12.1/v0.13.0/v0.13.1 连续补丁；部分原因是页面/文档未纳入
  发布前自动一致性检查。
- TSC 的 fail-closed 曾被当作"已收口"，这正是用户批评的点；后续改为"实际生成或明确未完成"，
  并在 survey 中保留可见 error。

### 2.6 工程/工具问题

- PowerShell here-string/引号多次损坏脚本（如 diff-top.ts 的模板字符串），浪费一轮；
- 子代理上下文/时间上限导致"任务未完成但报告已完成"，需要 Lead 复核产物；
- 大面积并行修改（native/TSC/docs）增加了冲突与回归面；
- 版本/标签/发布需要更严格的"数据-页面-文档-验证"门禁。

## 3. 与行业实践的差距（结论）

| 维度 | 成熟 SPICE（ngspice/Xyce） | SpiceHappy 现状 | 应采取 |
|---|---|---|---|
| 器件模型 | BSIM3/4、HiSIM、HICUM、OSDI/Verilog-A 标准模型 | 手写简化 D/Q/M | 明确子集 + 引入 OSDI/标准模型，或只对已验证子集宣称可信 |
| 求解器 | KLU/Sparse、LTE、gmin/source stepping、电荷积分 | Eigen LU、固定步长、阻尼 Newton | 补 LTE/continuation/charge；继续用 Eigen 可，但算法要补 |
| 验证 | 发行版回归 + make check + 模型 QA + Valgrind + ISCAS85 + KiCad 电路 | 63 测试文件 + 15 电路 benchmark | 建标准电路/回归矩阵/QA 门禁，benchmark 进 CI |
| 失败语义 | 明确报错/诊断 | 仍有静默忽略历史 | 统一 fail-closed；未知记录/参数/分析不得静默 |
| 混合信号/Verilog-A | XSPICE/OSDI/d_cosim/CIDER | 无 | 长期可接 OSDI 或明确不做 |
| 稳定性/FFT | .stb/AC 后处理/FFT/`.four` | 非线性 AC 低频、`.four`；无 FFT/stb | 先补器件电容与 LTE，再做高频稳定性/FFT |

## 4. 建议的纠偏路线（按可信度收益排序）

### P0（先止血，1–2 天）

1. **TSC reader 对 power/未知单端符号 fail-closed**：在扩展 reader 前，先扫描并报告
   "存在未解析组件记录"；PowerSupplyLimit/CurrentSink 必须报错而不是静默缺 VPos/Vps_DC。
2. **参数语义（Round 4 / A2 已闭环）**：对未实现的模型/实例参数（CJO/CJ/TT/TR、RS/RD/RSH、
   VAF/GAMMA、LEVEL、实例 TEMP/m/area 等）默认 fail-closed（白名单之外一律 error）；仅离线诊断
   开关 `allowUnsupportedModelParams` 可降级为 `NON-DELIVERABLE` warning，benchmark/回归/发布禁用。
3. **页面/CHANGELOG/测试计数自动校验**：发布前跑 `build-showcase` 并比对提交文件哈希，
   杜绝旧句/版本标签矛盾。

### P1（模型与数值可信，1–2 周）

4. **模型覆盖矩阵**：D/Q/M 每个参数列出"支持/警告/fail-closed"；每个分析组合都有测试。
5. **器件模型**：二极管 RS/CJ/TT、BJT Early/电容、MOS 体效应/电容；若工作量大，直接接
   OSDI/Verilog-A（可复用 OpenVAF 生态）而不是继续手写。
6. **数值**：LTE/自适应步长、gmin/source stepping、收敛判据（reltol/vntol/abstol）、电荷状态；
   这是开关电源/高频稳定性可信的前提。

### P2（验证体系，持续）

7. 引入 **ngspice 回归/ISCAS85/KiCad 测试电路**作为外部基准；benchmark 进 CI（子集 + 全量夜间）。
8. 增加：解析解、跨求解器、物理不变量（KCL/能量/连续性）、负例/fuzz、随机差分、失败样本保留。
9. 每个"修复"必须同时有 `.op/.dc/.tran` + ≥2 外部求解器证据（已写入 CHANGELOG 的发布门槛）。

### P3（TSC 最后 10 文件）

10. 先修 reader 的 power 源识别；再评估符号 pin 坐标逆向（CLCF.CAT/TINA.PDB power-record）
    是否值得投入；否则**明确声明静态导入只支持已验证 typeId**，要求用户提供 TINA netlist 导出，
    不再承诺"全量导入"。

## 5. 结论

SpiceHappy 这一轮真正值得肯定的不是"又加了多少功能"，而是：
- 齐纳/温度/IBV/极性/.ic/非线性 AC/.four 等已被外部对拍；
- 复杂场景 8/4/0 与 trust matrix 把"不能信"的部分摆出来；
- TSC 43/44/64/87/88/20/161/89-IRFR222 实际生成，survey 1368/102/10。

但离"整体可信"仍有明确差距：**器件模型是简化子集、求解器缺 LTE/continuation/电荷、
TSC 静态导入受私有格式限制、验证规模远低于 ngspice/Xyce 的回归体系**。
下一步不应继续堆功能，而应按 P0→P3 把"静默错误"清零、把模型/数值/验证补齐；
否则任何单点"通过"都不能外推为整体可信。

## 6. 参考资料

- ngspice NEWS（版本与特性）：<https://ngspice.sourceforge.io/news.html>
- ngspice Tests and quality assurance：<https://ngspice.sourceforge.io/quality.html>
- ngspice manual（KLU/OSDI/XSPICE 等）：<https://ngspice.sourceforge.io/docs/ngspice-manual.pdf>
- Xyce documentation/tutorials：<https://xyce.sandia.gov/documentation-tutorials/>
- Xyce 官网：<https://xyce.sandia.gov/>
- OpenVAF status/roadmap（Zenodo）：<https://zenodo.org/records/14622027>
- OpenVAF docs：<https://openvaf.semimod.de/docs/>
- KLU, Algorithm 907, ACM TOMS：<https://dl.acm.org/doi/abs/10.1145/1824801.1824814>
- SPICE DC convergence 讨论：<https://ieeexplore.ieee.org/document/780151/metrics>
- LTspice 官方页面：<https://www.analog.com/en/resources/design-tools-and-calculators/ltspice-simulator.html>
- 仓库内证据：`docs/solver-algorithms.md`、`docs/native-engine-architecture.md`、
  `audit/exec/reliability-audit-v012.md`、`audit/exec/reliability-recheck2-v012.md`、
  `audit/exec/fix-tsc-skipset-risk.md`、`audit/exec/fix-tsc-power-sources.md`、
  `audit/exec/fix-tsc-pdb-pins.md`、`docs/tsc-static-history.md` §16–§25。
