# SpiceHappy 架构与决策

## 定位

多求解器 SPICE agent 工具链：驱动外部求解器做无头仿真、交叉验证、参数扫描与模型库管理，经 MCP 暴露给 LLM agent。不自研求解内核。

```
模型来源 ──► 模型库管理 ──► 仿真引擎 ──► 测量/交叉验证 ──► MCP / CLI
(TINA挖矿      (加密状态      (LTspice      (测量语义层
 spice-crypt    索引/标记)     ngspice       比对引擎
 TINA解密)                     QSPICE)
```

## 求解器后端选型（2026-09-28 定，依据见下）

**策略：LTspice 主力，ngspice 交叉验证，QSPICE 备选。**

| 维度 | LTspice | ngspice | QSPICE |
|---|---|---|---|
| PSpice 方言（TI 模型） | 原生宽容，无需开关 | 需 `set ngbehavior=ps`（.spiceinit） | 原生（与 LTspice 同源血统） |
| 收敛鲁棒性 | 最强（自动 gmin/source stepping，容差更紧） | 一般；"翻译通过≠结果正确"风险（LM4562 案例） | 强（新内核） |
| 批处理 | `-Run -b` | `-b -r -o` | `-r -o` |
| raw 格式 | 二进制可变长（f32→f64 自动升级）；大仿真用 `-ascii` + 流式扫描 | ASCII（`\r\n`）/二进制 | .qraw（已解析，f64+complex128） |
| 平台 | Windows/macOS | 全平台 | 仅 Windows |

### 选型实测依据：TPS62130（12V→3.3V buck，2.4MHz）

用 TINA-TI 加密库解密产物（`TPS62130_TRANS.lib`，762 行 34 子电路，来自
`tina-decrypt` 管道，详见 [tina-research.md](tina-research.md)）在两个求解器做同一仿真：

- **ngspice**（`ngbehavior=ps`）：全库解析零错误，`.op` 工作点正常（内部逻辑门
  翻转、PG/VOS 动作）；瞬态 2ms 内软启动未完成——模型能跑但慢。
- **LTspice**（无任何兼容开关）：同库直接仿真，5ms 瞬态 875 万点 611 秒完成，
  **VOUT 稳定 2.37~2.41V、FB 围绕 0.85V 基准 ±1.5% 纹波——闭环调节正确**
  （2.4V 而非 3.3V 是测试电路分压电阻选择，模型行为完全正确）。

结论：解密后的 TINA 加密模型在免费求解器上**完全可用**；LTspice 收敛与速度
显著更优，作为默认后端；ngspice 作为第二意见捕捉"收敛但结果错"类风险
（两引擎失败集合不重叠，交叉验证有真实价值）。

### raw 解析注意事项（本机实测）

- LTspice raw 是**可变长记录**：时间步不均匀处 f32 自动升级 f64，固定 stride
  读取必错位。对策：大仿真一律 `-ascii` 输出 + 逐行流式扫描（数据从
  `Values:\r\n` 后开始，每点 `idx\t\ttime` + N 值行）。
- ngspice-46 Windows 默认 ASCII raw（探针多时必然），`\r\n` 换行。
- LTspice AC 频率轴以复数形式存储（虚部 0），测量层已归一化。
- QSPICE .qraw：文本头 + 二进制（AC: freq f64 + complex128 值）。

## 组件现状

| 组件 | 状态 | 位置 |
|---|---|---|
| 求解器驱动（3 引擎批量+超时） | ✓ | src/core/sim |
| raw 解析（LTspice/ngspice/qraw 方言） | ✓ | src/core/raw |
| 测量语义层（AC/瞬态结构化测量） | ✓ | src/core/measure |
| TINA .TSC 模型提取 / .tld 索引 | ✓ | src/core/tina |
| TINA 加密库解密（Frida 无头管道） | ✓ 单库验证 | tools/tina-decrypt |
| CLI：doctor / run / tina-* | ✓ | src/cli |
| 交叉验证比对引擎（M2） | 未开始 | — |
| 参数扫描 / Monte Carlo（M2） | 未开始 | — |
| PSpice 兼容层收尾（M3）：数字 IO 小模型补齐 | 未开始 | — |
| MCP server（M4） | 未开始 | — |

## 环境事实（本机）

- LTspice 26.0.2：`%LOCALAPPDATA%\Programs\ADI\LTspice\LTspice.exe`
- ngspice-46：`tools/ngspice/Spice64/bin/ngspice_con.exe`
- QSPICE：`C:\Program Files\QSPICE\QSPICE64.exe`
- TINA-TI 9.3.150：`C:\Program Files (x86)\DesignSoft\Tina 9 - TI\`
- spice-crypt：项目根 `spice-crypt/`（uv 管理，v3 CLI 名 `uv run spice-crypt`）
- Frida venv：项目内 `.venv-frida/`（由 `spicehappy setup` 创建，Python 3.12；解析链 config > env > bundled）
- 所有路径可被 `spicehappy.json` / 环境变量覆盖（见 spicehappy.example.json），`doctor` 会显示每条路径的**来源**

补丁账本与收敛手册见 [patches-and-convergence.md](patches-and-convergence.md)。

测量闭环流程经验见 [measurement-playbook.md](measurement-playbook.md)。

## GWL 宏模型架构通用性调研（2026-09-29）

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

### 原语清单（BUF634A 解剖，典型 GWL 构成）

核心通用原语（Berkeley SPICE，任何求解器都支持）：R×76、G(VCCS)×25、C×20、
E(VCVS)×7、V×9、I×6、L×1、H×1、D×4；**边缘原语**：S(压控开关)×4、W(流控开关)×2
——LTspice/ngspice 原生支持。
指令层：.PARAM×29（数学表达式）、TABLE{}×2、IF()/LIMIT()/pwr() 表达式——
LTspice 原生；ngspice 需 ngbehavior=ps；QSPICE 原生。

### 收敛风险评估

- 风险点：S/W 开关 + 高增益 G 块使系统偏刚（stiff）；TABLE 语义差异
  （老 ngspice 表外推 bug 已在新版修复）；表达式中 `0^0` 类病态点
- 实测：4/4 在 LTspice 一次通过；2/2 在 ngspice 瞬态零错误秒级完成
- 已知难例：开关电源行为模型（TPS61376 等，GWL 系 BASIC_GEN 门+
  691 节点）的 `.op` 阶段难收敛——用 `.tran + uic + gminsteps=0` 绕过
  （这是开关电源模型通病，非 GWL 特有）

## M2 交叉验证引擎（已落地，2026-09-29）

**三层结构**（server/CLI 都是核心库的薄壳，MCP 后续只包一层）：

```
src/core/validate/metrics.ts     规范化指标提取（AC→增益/带宽/相位；Tran/OP→幅值/统计）
src/core/validate/compare.ts     比对引擎（四类容差判定，纯函数）
src/core/validate/run-compare.ts 编排（跑仿真 or 读已有 raw → 提取 → 比对 → 报告）
src/cli/compare.ts               CLI: spicehappy compare / compare-raw
src/server/server.ts             HTTP API: /health /run /compare /compare-raw
```

**容差四类**：dB 绝对（±0.5dB）、相位绝对（±5°）、频率相对（±5%）、
幅值相对（±1% 或绝对 1e-6）。可用 `--tolerances '{"gainDbAbs":0.3}'` 覆盖。

**两个关键实现决策**：
1. **瞬态 mean/rms 用时间加权积分**（∫v dt/∫dt）而非算术平均——
   不同求解器的存储点数不同，算术平均不可跨求解器比对（实测差 2-5%，
   时间加权后 18/18 指标全过）。
2. **空比对判 warn 不判 pass**——图种类不匹配（AC vs tran）时不能静默通过。

**用法**：
```bash
spicehappy compare circuit.net -s ltspice,ngspice        # 跑仿真+比对
spicehappy compare-raw --ltspice a.raw --ngspice b.raw   # 离线比对
spicehappy serve -p 8787                                 # HTTP API
```
