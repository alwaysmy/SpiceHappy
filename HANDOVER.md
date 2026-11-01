# 接手说明（HANDOVER）

> **新接手者从这里开始。** 本文回答三个问题：这是什么、现在到哪了、下一步做什么。
> 先读本文 + `README.md` + `docs/README.md`，再按任务查 `docs/README.md` 的入口。

**仓库**：https://github.com/alwaysmy/SpiceHappy（私有）

---

## 1. 这是什么

**SpiceHappy** —— 多求解器 SPICE agent 工具链。驱动外部求解器（LTspice / ngspice /
QSPICE）做无头仿真、交叉验证、参数扫描与蒙特卡洛，并处理加密模型的解密。

**不做什么**：不做 GUI；TINA 不做运行时依赖。v1 内置一个**可选**的原生引擎
（TS MNA + WASM 稀疏 LU），但不是唯一后端——复杂模型仍走外部求解器。

**核心价值**（与同类项目的差异）：
1. **模型解密闭环** —— TI/LTspice/PSpice 加密模型 → 明文 → 喂给任意开源求解器
2. **跨求解器交叉验证** —— 同一网表跑多个引擎，自动比对测量值（捕捉"收敛但结果错"）
3. **求解器无关的扫描/MC** —— ngspice 没有 `.step`，工具层展开
4. **多层外壳共享同一核心** —— CLI / HTTP API / MCP，都只是 core 的薄壳（MCP 为渐进式发现：5 暴露工具 + 16 项 catalog）

---

## 2. 当前状态（2026-10-20）

> **2026-10-20 集成 checkpoint（v0.3.0 → v0.7.0）**：
> v0.3.0 合入 `feat/tsc-static`（TSC 纯静态导出 beta）并按 2026-10-19 审计修复 P0/P1
> （TSC fail-closed、TINA 路径可移植、spice-crypt 分块边界、`.dc` 分类、UIC t=0、native 容差、
> LTspice 24 哨兵、解密 `--check` 强信号、QSPICE 可用性探针）。
> v0.4.0 完成剩余项：MCP 渐进式发现（5 暴露 / 14 catalog，实现 models/measure/jobs）、
> HTTP server 共享校验、native `.tran tstart/tmax`、解密 `--baseline`、WASM 构建 pin、
> HSPICE→ngspice 路由。
> v0.5.0：native `.meas` 求值（tran/ac/dc 常用子集）、TINA 私有模型转换原型、TSC PWL 多对解析
> （静态 survey error 319→206）与 oracle 比较器归一。
> v0.6.0：**LTspice `.asc` 原理图导入 v1**（CLI/core/HTTP/MCP 均可直接吃 `.asc`，e2e 指标差 0）、
> 性能基线套件 `bench/` 与低风险优化（CLI 冷启动 307→116ms、native 5k AC/TRAN 2.3–3.4x）、
> 可交付设计 `docs/deliverable-design.md` + Agent playbook/示例。
> v0.7.0：**TSC 分析属性解码**（1482 静态 survey error 206→90、periodic 116→0）与 typeId 映射
> （未覆盖文件 241→87）；native AC 装配二阶段（5k AC 199.8→115.2ms，1.73x）与 MCP 冷启动 -22ms；
> MCP catalog 新增 `schematic_import`/`tsc_export`（14→16 项，暴露仍 5）；`spicehappy schema` 输出契约 JSON Schema。
> v0.8.0：**TINA 私有模型转换 CLI 产品化**——`spicehappy models convert <file.lib>`
> （pspice/ngspice 双方言，默认 fail-closed + `--on-unsupported warn`，输出网表 + 报告；
> Python 解析 config/env/PATH）；实测 `TPS61020_AVG.lib` 8/8 块，`TINA_SMPSM.lib` 子集显式部分转换。
> 同时交付 ASC v1.1（Prefix X/总线/同文件多页）、TSC TRAN tstart/tmax/UIC 解码与 typeId 87→21。
> v0.9.0：**ASC 跨文件层次图**（IOPIN 端口 → X 实例 + `.subckt`，递归/嵌套；夹具对 LTspice
> `-netlist` 逐行一致、e2e 指标差 0）、**TSC 收官**（未覆盖 typeId 21→10；typeId36/37/85 专用
> fail-closed；0x83f2 旧布局；`.DC` 源/启用位结论固化不解码）、**MCP 冷启动 243.5→193.4ms
> （−20.6%）**、**WASM 复数 LU 符号复用 ABI 设计+调用层 patch**（本机无 emsdk 未能重编，
> 性能为原生 Eigen 代理投影 ~1.20–1.25×，PINS 未动）、合入远程 LTspice 26 输出形态健壮性测试。
> v0.10.0：**WASM 复数 LU 符号复用真实落地**——GitHub-hosted Ubuntu runner（emsdk 6.0.12 +
> Eigen 3.4.0）构建新 ABI 产物，经 PINS 校验后落入 `wasm/dist`；5k RC `.ac` engine
> **121.4→82.2ms（1.48×）**、analyze **178.8→118.6ms（1.51×）**，全套测试绿。真实产物暴露并修复
> 两处 ABI 问题（`info()` 需先 factorize；值位置须用 compressed-column 全局索引）。
> v0.11.0：**可信度优先的收口**——新增 15 电路 × 3 求解器 × 225 原始样本的量化对比
> （`bench/solver-comparison/`，含速度/准确度/收敛/重复性与负面结论），数据驱动展示页
> （`docs/showcase/`，页面数字由 results.json 生成）；HSPICE 覆盖审计（单引擎 ngspice，
> 非模型混合）；**P0 修复 TSC 跳过集误分类**：真实器件 12/43/44/64/87/88/89/161 不再静默
> 跳过，typeId64 二极管已映射（19 文件修复），其余显式 fail-closed；survey 从"ok 1380/error 90"
> 变为"ok 1285/error 185"，用可见失败替代假覆盖；TSC typeId36 Res/Percent、37 已解码。
> v0.12.0：**可信边界收口**——native 齐纳反向击穿连续模型落地（zener_clamp
> 5.04026V vs LTspice 5.0402V；基准 native 最大误差 98.4%→0.58%，20 点扫描 20/20）；补齐
> `.tran/.dc` 齐纳结构性收敛（DC OP 初值/limiter/迭代）、缺省 IBV=1e-3、温度非 27°C
> fail-closed（Round 4/A2 起未支持模型参数改为默认 fail-closed，见下方 Round 4 条目）；native `.ic`/`.nodeset` 已实现并验证两个**外部**
> LC/RC 振荡器（LC 5032.966Hz vs 解析 5032.921/ngspice 5032.966；RC 相移 38983.43Hz vs
> 解析 38984.84/ngspice 38983.54；器件仍无结电容/电荷模型，真实晶体管振荡器不在可信范围，
> 见 `docs/native-engine.md` §1.2）；复杂场景对照（开关电源/Bode/FFT/FRA/振荡器/PA88）
> 12 案例：可信 7 / 不可信 4 / 不可用 1；**TSC 43/44/64/87/88/20 已实际生成**
> （survey ok 1285→1355，error 185→115）；算法调研 `docs/solver-algorithms.md` + 引擎
> 架构/重构规划 `docs/native-engine-architecture.md` 已入库。
> v0.13.0（开发中）：**非线性 AC / .four / TSC 继续**——D/Q/M 在 DC 工作点线性化的低频
> 小信号 AC（二极管/BJT/MOS 对 ngspice ≤0.05dB），`.four` 谐波后处理（DC/h1..h9/THD，
> 测量结果可见）；复杂场景能力矩阵 **8 可信 / 4 不可信 / 0 不可用**（开关电源与 FFT/THD
> 仍因无器件电荷模型而不可定量）；TSC 161 E/G 13/13 已生成，survey ok 1355→1368、
> error 115→102、未覆盖 25→12（剩余 36/89/12/17/85）。
> TSC 最后 12 文件的路径 A（TINA 宏向导/SendInput/COM）已实测终止：`TfMacroWiz` 的“下一步”
> 始终 disabled，File/Save 不物化 pin，差分标定亦被 32 次导出证伪；下一步为路径 B：解析
> `SPMACROS.IND`（4B offset+name，OP-07C @164388）、`CLCF.CAT`（IRFR222 @2,043,835）、
> `TINA.PDB`（OP-07C @145,047）中的符号模板，或 Shaped 导出 pin 表。**不以 fail-closed 当完成**。
> 明确 native 不支持高频器件寄生/开关电源定量/时域 FRA/通用 FFT 频谱；**TSC 仍不算完成**：
> 不以 fail-closed 充当完成。
> Round 4（已完成，待独立复核）：**静默错误清零**——A1 修复 TSC `V+` 电源记录被 reader
> 丢弃（PowerSupplyLimit/CurrentSink 不再静默缺 VPos；1482 survey ok 1368/error 102 不变）；
> A2 native 未支持模型/实例参数改为**默认 fail-closed**（白名单 D(Is,N,BV,IBV)/Q(Is,Bf,Br)/
> M(Vto,Kp,Lambda)；CJO/TT/RS/RD/RSH/VAF/GAMMA/LEVEL/实例 TEMP/m/area 全部 error，错误信息含
> 模型名/参数/分析类型/外部求解器建议）；仅离线诊断开关 `allowUnsupportedModelParams`
> 降级为 `NON-DELIVERABLE` warning，benchmark/回归/发布禁用。A3 页面/版本/测试计数/旧矛盾
> 短语门禁已接入 `npm run check`。严格后 benchmark 已重跑：solver native 13/15（mos_inverter/
> mos_diffpair FAIL 如实展示）、complex 8 可信/3 不可信/1 不可用。**待 A5 独立复核；未发布。**

> 台账与验收证据见 [`docs/audit-20261020.md`](docs/audit-20261020.md)；审计原文在项目顶层
> `audit/`（不含 git）。

### 已完成的里程碑

| 里程碑 | 状态 | 关键提交 |
|---|---|---|
| M0 环境就绪 | ✅ | `e26a082` |
| M1 仿真闭环（三求解器 + raw 解析 + 测量层） | ✅ | `e26a082` |
| M2 交叉验证引擎（core/CLI/HTTP） | ✅ | `17625e5` |
| M2 参数扫描 + 蒙特卡洛 | ✅ | `d1fd15f` |
| M3 模型解密（统一入口 + TINA 无头） | ✅ | `22065f4` |
| 适配性（分层部署 + 路径配置） | ✅ | `6ac04a2` |
| TINA 挖矿与自动化研究 | ✅ | 见 `docs/tina-research.md` |
| 仿真 API 契约 + `sim`（分析拆分/并行） | ✅ | `docs/sim-api-design.md` |
| 原生引擎（TS MNA + WASM LU） | ✅ | `docs/native-engine.md` |
| 原生 `.meas` 求值（tran/ac/dc 常用子集） | ✅ | `tests/native-meas.test.ts`、`docs/native-engine.md` §1.1 |
| Round 4 / A2：native 未支持模型参数默认 fail-closed | ✅ | 白名单 D(`Is,N,BV,IBV`)/Q(`Is,Bf,Br`)/M(`Vto,Kp,Lambda`)；`CJO/CJ/TT/TR`、`RS/RD/RSH`、`VAF/GAMMA`、`LEVEL`、实例 `TEMP/m/area` 默认 error；离线开关 `allowUnsupportedModelParams` 结果标 `NON-DELIVERABLE`（CLI `sim --allow-unsupported-model-params` / HTTP / MCP）；`docs/native-engine.md` §1.3、`tests/native-model-params.test.ts`、`audit/exec/round4-model-params.md` |
| TINA 私有模型转换（`Y`/COMP/AMPLI→行为源） | ✅ **CLI 产品化**（v0.8） | `spicehappy models convert`（`src/core/models/convert.ts` + `src/cli/models.ts` + bundled `tools/tina-private-convert/`）；pspice/ngspice 双方言、默认 fail-closed、`--on-unsupported warn` 写可转换子集并列 rejected；实测 TPS61020_AVG 8/8 块、TINA_SMPSM 16/21(pspice)/7/21(ngspice) 子集；回归 `tests/models-convert-cli.test.ts`、`audit/exec/fix-models-convert.md`、`audit/exec/research-private-model-conversion.md` |
| MCP server（渐进式发现：5 暴露 / 14 catalog，stdio） | ✅ | `docs/mcp-design.md` |
| TSC 静态导出（beta，fail-closed） | ✅ 已合入主线 | `docs/tsc-static-*` |
| 2026-10-19 审计 P0/P1 修复 | ✅ | `docs/audit-20261020.md` |
| 解密可信基线（`--baseline`） | ✅ | `src/core/tina/baseline.ts`；生成脚本 `scripts/gen-tina-baseline.mjs` |
| WASM 构建可复现（`wasm/PINS.json`） | ✅ | `wasm/PINS.json`、`wasm/verify-pins.mjs`、`docs/wasm-solver-design.md` §5 |
| npm 打包安装冒烟（v0.4.1） | ✅ | `npm pack` 397 文件/11.46MB；干净目录安装后从外部 cwd 实测 CLI/MCP/native/ngspice/doctor；证据 `audit/exec/release-smoke-v041.md` |
| LTspice `.asc` 原理图导入 v1（平面图） | ✅ 已实现（v0.6） | `src/core/import/ltspice-asc.ts`；`sim/run/compare/sweep` 自动识别 + `schematic` 命令；core/HTTP/MCP 的 `SimRequest` 也可直接传 `.asc`；e2e 对照见 `audit/exec/fix-asc-import.md`、设计见 `docs/architecture.md` §7c |
| 性能基线 + 低风险优化（bench 套件） | ✅ | `bench/`（CLI/native/external/sweep/MCP，JSON+`baseline.json`）；CLI 冷启动 307→116 ms、native 5k AC/TRAN 2.3–3.4x；`docs/architecture.md` §5.7、`audit/exec/perf-baseline.md` |
| 性能二阶段：AC 位置表 + MCP 冷启动 | ✅ | native 5k AC engine 199.8→115.2 ms（1.73x）、simulate 端到端 222.8→161.1 ms，输出与优化前逐位相同（610,244 样本）；MCP 冷 initialize 297.4→275.6 ms、tools/list 仍 5 工具；`audit/exec/perf-phase2.md`、`docs/architecture.md` §5.7 |
| WASM 复数 LU 符号复用落地（v0.10） | ✅ | CI 构建新 ABI 产物（emsdk 6.0.12/Eigen 3.4.0）→ PINS 校验 → `wasm/dist`；5k `.ac` engine **121.4→82.2ms（1.48×）**、analyze 178.8→118.6ms（1.51×）；两处真实 ABI 修复（`info()` 需先 factorize、compressed-column 全局值索引）；`docs/wasm-solver-design.md` §9、`docs/architecture.md` §5.7 四阶段 |

### 未完成 / 已知问题

| 项目 | 状态 | 说明 |
|---|---|---|
| **外部审计修复（2026-10-03 报告）** | ✅ **主体全部完成** | 全台账（逐节证据提交号/测试名）见 `docs/audit-20261003.md`；修复分支 `fix/audit-regressions`（a051176..993a6b1，测试 57→178）。**如实后置项**：① ~~HTTP server 壳内校验接共享层~~ ✅ 已完成（4 个 POST 路由走 `request.ts` + 结构化 400，`tests/server.test.ts`）② 跨平台真实求解器验收仅 Windows 本机完成（QSPICE 未装未测；Linux CI 上求解器测试自动 skip）③ CI workflow 已建（`.github/workflows/ci.yml`），GitHub runner 首跑待推送验证 ④ §5.4 TINA taskkill 属 TINA 线门禁（`docs/tina-issues.md`） |
| **MCP server** | ✅ 渐进式发现 | `tools/list` 只暴露 5 个工具（`sim_run`/`sim_compare`/`sim_sweep`/`inspect`/`spicehappy` 网关）；内部 catalog 16 项：`schematic_import`/`tsc_export`/`models_inventory`/`models_decrypt`/`models_extract`/`models_find`/`measure`/`jobs_run|status|wait|cancel|list`，经网关 `action=search/describe/call` 按需发现与校验执行。设计见 `docs/mcp-design.md` §2.10 |
| **TINA 遗留问题（18 项）** | ✅ **除 #16 外全部完成** | #5~#9、#11~#15、#17~#18 已收尾（静态解密 + 结构完整性校验 + 进程安全 + 版本门禁）；仅剩 #16 TPS61376 长算力验证，见 `docs/tina-issues.md` |
| TPS61376 完整启动验证 | ⏳ | 模型可跑但计算量大（数小时），需要长算力后台任务 |
| 纯静态解密 | ✅ **已破解并集成** | 算法=Blowfish-CBC+CFB8 尾（key=RMD256(40B 常量)，TINA-RE 仓库逆向）；`decrypt` 命令 tina 路径已切纯静态（离线毫秒级，`src/core/tina/`）；.TSM 宏容器解析一并集成。388/388 库验证（详见 architecture §7b） |
| HSPICE 路由 | ✅ 已接入编排 | `sim -s hspice`（显式请求）：检测 HSPICE 方言 → 指令行预处理 → **单引擎 ngspice** 执行（非模型混合：模型/`.include`/`.lib` 原样交 ngspice，native 不参与），结果标 `routedFrom:'hspice'`；`.ALTER`/`.PROT`/`.UNPROT`/`.TRAN ... SWEEP`/MC 关键字 fail-closed。覆盖矩阵/量化/静默风险见 `docs/hspice-coverage.md`（44 合成样例 + 15 探针；测试 13 项），实现见 `docs/architecture.md` §5.6.1、`tests/sim-hspice-route.test.ts` |
| 模型兼容转换（PSpice/LTspice 方言补丁） | ✅ 已有流水线 | `docs/patches-and-convergence.md` #1–#10：`.SUBCKT` 补点/续行合并/装饰行注释、`.MODEL` 续行修复、跨库去重、PSpice `IF()`→ngspice 三元、**二极管 `Dbreak` 模型**（`IS=10f RS=.1 CJO=100f`，TI `Test.out` 溯源）、**感流源串 1mΩ**（TPS61376，C 类启发式）、HSPICE 探测。补丁有 A/B/C/D 分级与溯源流程；注意这是"模型文件预处理/兼容转换"，与下面的 TINA 私有引擎模型转换是两回事 |
| 私有模型转换工具 | ✅ **CLI 产品化（v0.8）** | `spicehappy models convert <file.lib> [-o dir] [--dialect pspice|ngspice] [--smpsm TINA_SMPSM.lib] [--on-unsupported reject-file|warn] [--json]`：子进程调用 bundled 离线 Python 工具（无 TINA/Frida），输出 `<stem>.converted[.ngspice].lib` + JSON 报告（blocks/转换/拒绝/warnings）；Python 解析 `config.python` / env `SPICEHAPPY_PYTHON` / PATH。默认 **fail-closed**（不可转换 → 非零退出且不写网表）；`warn` 才写可转换子集并明确列 rejected。实测：`TPS61020_AVG.lib` 8/8 块（双方言）、`TINA_SMPSM.lib` pspice 16/21 / ngspice 7/21 子集；VCO/CNTN 家族与 `TPS40055_TRANS` 文本损坏区 fail-closed，不产假模型。回归 `tests/models-convert-cli.test.ts`；原型研究见 `audit/exec/research-private-model-conversion.md`，本次 `audit/exec/fix-models-convert.md` |
| TSC 纯静态导出 | ✅ 主流程 / ⚠️ 覆盖有限 | 原 389 oracle 缓存已丢失，历史 MATCH/DIFF **不可复现**。1482 文件静态 survey（v0.13 映射后）：build **error 152 / ok 1318**；**87/88 BJT 已实际生成**（pin 标定表 + flags2 朝向；16 实例 15 一致）；分析卡解码 1482/1482；`.TRAN` 支持 step/stop/tstart/tmax/UIC（含旧版 0x83f2 布局）；typeId：仪器符号跳过 12 个 typeId（128 文件）、**43/44/64 二极管类已实际生成（型号名 + 内置模型卡 → D + `.MODEL`，oracle 对账）**、typeId37 纯 C 导出；36/89/12/17/85 仍 fail-closed（12 文件）：属性块无内嵌 pin，需符号库 pin 表/差分标定；89/12/17/85 样本 3/2/1/1。`.DC` 源/启用位仍无可信字段。fail-closed：0 组件旧布局、未支持记录、外部模型缺失非零退出。计划/设计/历史见 `docs/tsc-static-*`，报告 `audit/exec/fix-tsc-skipset-risk.md` 与 `audit/exec/fix-tsc-complete-mapping.md`。 |

### 代码规模

- **67 个测试文件 / 683 个测试**（`npm run check`：682 passed / 1 skipped——QSPICE beta 过期环境不可用；`tsc` + `vitest` + 文档一致性 + 页面一致性全绿）
- 测试覆盖：raw 解析 / 测量语义 / 交叉验证裁决契约 / HTTP 路由与共享校验契约（disabled solver/reference/tolerances/结构化 400）/ HSPICE 探测与路由（→ngspice，fail-closed）/ 配置优先级 / 扫描统计与对账 / 网表改写 / runner 边界 / TINA 提取 / TINA 静态解密（Blowfish + RIPEMD-256 + CFB8 尾）/ TINA 产物校验（`--check` + `--baseline` 可信哈希）/ TINA .TSC 导出后处理（规范化 + 多分析拆分）/ TSC 静态记录扫描（组件/导线/引脚）/ TSC 静态网表原型（RTD3/Divider 拓扑对账）/ TSC 纯静态 CLI 导出 / TSC fail-closed（0 组件旧布局 + 缺模型 opt-in）/ TSC 模型依赖解析（PARAMS/`_0` 宏命名）/ **TSC PWL(type9) 打包变体（单记录多对/逗号/括号/尾空记录）** / TSC 全流程（静态导出 → LTspice/ngspice AC → f3dB）/ TINA 安装路径探测（env / C:/D: known-path）/ 进程安全（禁止 /IM 批量杀）/ TSM 解析 / 解密 CLI 路由 / run 生命周期（workDir 清理 + manifest）/ sweep 输入目录隔离 / 仿真契约（分析拆分 + 任务矩阵）/ 原生引擎（DC/TRAN/AC + 非线性器件；`.tran tstart/tmax` 输出窗口与步长钳制；`.meas` 常用子集求值 + fail-closed）/ 原生 Monte Carlo（采样/统计/良率）/ 原生模型参数白名单与 fail-closed（默认 error + 离线 override `NON-DELIVERABLE`）/ WASM 构建 pin（PINS.json + size/sha256）/ MCP 工具层（含渐进式发现：暴露面 ≤5、catalog search/describe/call、stdio JSON-RPC e2e、models/measure/jobs）

---

## 3. 立刻能跑起来

```bash
cd D:\MyProjects\AI\SpiceHappy\SpiceHappy
npm install
npm run spicehappy -- setup     # 校验内置工具 + 自动创建 Frida 环境（需 uv）
npm run spicehappy -- doctor    # 看环境就绪状态与路径来源
npm test                        # 全量回归（数量随修复增长）
```

冒烟测试（应该全通过）：

```bash
# 单求解器
npm run spicehappy -- run examples/smoke/rc_ac.net -s ltspice

# 交叉验证（LTspice vs ngspice）
npm run spicehappy -- compare examples/smoke/rc_ac.net -s ltspice,ngspice

# 参数扫描（RC 截止频率随 R 变化）
npm run spicehappy -- sweep examples/sweep/rc_sweep.net --sweep Rval=log:1k:100k:3

# 蒙特卡洛
npm run spicehappy -- sweep examples/sweep/rc_sweep.net --mc "Rval:1k:0.05,Cval:1u:0.1" --runs 20 --seed 42

# 解密（TINA 加密库 → 明文）
npm run spicehappy -- tina-decrypt DAC882X   # 静态解密；别名请用文件路径或 all

# 统一解密入口（自动识别格式）
npm run spicehappy -- decrypt <file>

# TINA .TSC → 可跑网表（每个分析一份 + manifest）
npm run spicehappy -- tina-export <file.tsc> -o <dir>

# TSC 纯静态导出（不依赖 TINA/Frida；beta，未覆盖项 fail-closed）
npm run spicehappy -- tsc-export <file.tsc> -o <dir> [--analysis ".ac dec 10 1 1meg"]
```

---

## 4. 下一步做什么（推荐顺序）

### 首选：TSC 剩余 8 文件 + ASC 边界

`.asc` v1.1 + 跨文件层次图已交付（平面/层次；CLI/core/HTTP/MCP 入口都通），e2e 与 LTspice 直接跑
指标差 0。TSC 分析属性/typeId 已在 v0.7–v0.9 大幅收口。下一步：
1. TSC 真实器件映射：43/44/64/87/88/20/161 已生成（v0.13）；36/89/12/17/85 仍 fail-closed（12 文件）：属性块无内嵌 pin，需符号库 pin 表/差分标定；`.DC` 源/启用位维持“只解 start/stop、不出卡”；
2. ASC 边界：跨文件层次已支持；剩余 `.meas` 块内语义、块名冲突自动改名、厂商符号库；
3. 真实 LTspice 26 输出形态需在装有 26 的机器跑一次（本机 24.1.3；远程改动已合入并语义断言）。

### 性能（v0.10 现状）

- native 5k AC engine 已降至 **82.2ms**（v0.7 位置表 + v0.10 WASM 符号复用 1.48×）；
  analyze 118.6ms；剩余是 WASM 分解本身与 JS 装配，继续需评估整段 sweep 单次 ABI/多线程；
- MCP 冷启动 ~193–212ms（CJS interop + lazy zod + 轻量 Protocol server；剩余 Node/SDK 地板）；
- 外部求解器启动地板：LTspice ~630ms、ngspice ~57ms（100 点外部扫描 6–14s，native MC 100 样本 2–3ms）。
- 基准入口：`node bench/run-bench.mjs`（报告 `audit/exec/perf-baseline.md`、`perf-phase2.md`、
  `perf-wasm-lu-spike.md`、`perf-mcp-coldstart.md`）。

### 发布硬化（v0.12.0 后）

- `npm pack` 安装冒烟已过；GitHub Actions 两平台矩阵绿；wasm 原型构建 workflow 已落地。
- v0.12.0 起增加发布门槛：`bench/solver-comparison` 的负面结论必须随版本披露；展示页由
  `results.json` 生成；独立验证通过后才做 GitHub Release。
- 剩余：GitHub Release notes、npm registry 发布（需傅师傅确认）、tag 同步（已 push
  v0.3.0–v0.10.0，本轮 v0.11.0 待 push）。
- `docs/deliverable-design.md` v0.6–v0.10 验收项已达成；v1.0：打包/CI/文档完整。

### TSC 静态导出（beta）覆盖率（M4 延续）

**为什么**：`.tsc` 是 TINA 线的入口；原 389 oracle 缓存已丢失，历史 16/271 不可复现。
当前以 1482 文件静态 survey 为基线：分析属性解码后 **build ok 1380 / error 90 / periodic 0**
（旧口径 error 206；PWL 类已清零），分析卡解码覆盖 1482/1482。

**下一步**：剩余 typeId（87 文件）→ `.DC`/TRAN 参数解码 → 二极管/子电路模型名偏移；
不支持项继续 fail-closed 并回退 `tina-export`/`tina-run`。

### MCP 后续增强（渐进式发现已落地）

`spicehappy mcp` 已按 `docs/mcp-design.md` §2.10 收敛为 **5 个暴露工具 + 14 项内部 catalog**：
`models_*`（inventory/decrypt/extract/find）、`measure`、`jobs_*` 均已可用，经网关
`action=search/describe/call` 调用。后续可选：`MeasurementSpec` 分发层、jobs 持久化、
`decryptModel` 下沉到 `core/decrypt/`（分层债）。

### 次选：TPS61376 完整启动验证

用 `.tran` + `uic`（跳过难收敛的 `.op`）后台跑几小时，验证 VOUT 稳态调节。
外围电路需按数据表搭（之前的测试电路 ILIM 接 0 导致失控）。

### 再次：TINA 私有模型转换（原型已落地）与引擎测绘（可选）

纯静态解密已覆盖 388/388 加密库，原“剩余 39 库触发电路”计划已关闭。
`tools/tina-private-convert/` 已覆盖 `Y`+COMP/AMPLI 与 9 个 B 类依赖名的转换原型：
`TPS61020_AVG.lib` 完整转换并通过 ngspice，`TINA_SMPSM.lib` 子集可用；
剩余阻塞是 TINA 引擎 VCO/CNTN 家族（无忠实等效）与 `TPS40055_TRANS` 文本损坏区，
均 fail-closed。下一步若继续：VCO 行为模型或改用原厂 PSpice 模型替代这 6 个文件。
TSC 侧另有覆盖率研究报告（PWL 打包变体 117 文件、分析属性 116 文件、比较器口径）
见 `audit/exec/research-tsc-coverage.md`。

---

## 5. 关键决策与陷阱（避免重走弯路）

### 已确认的架构决策

| 决策 | 理由 | 文档 |
|---|---|---|
| LTspice 主力后端 | 收敛/速度实测最优（同模型 611s vs ngspice 跑不完） | `docs/architecture.md` |
| TINA-TI 只提供模型文件 | 无法程序化驱动仿真（CLI 是商业版独有）；静态解密只读 SPICELIB，不需要 TINA 运行时 | `docs/tina-research.md` |
| TINA 解密用纯静态 Blowfish-CBC | 2026-10-17 逆向确认算法（key=RIPEMD-256(40B 常量)，IV 常量，CFB8 尾）；不复依赖 TINA/Frida/窗口；Frida 仅作兜底 | `docs/tina-research.md` |
| 模型不随工具分发 | 网表自带 `.include` 路径；模型量大用 Everything 检索 | `docs/architecture.md` |
| sweep 用确定性 LCG | LTspice `rand()` 每次不同，无法复现 | `docs/measurement-playbook.md` |
| TSC 静态导出 fail-closed | 不猜值/不猜波形；未覆盖记录/0 组件旧布局/外部模型缺失默认都非零退出（缺模型需显式 opt-in） | `docs/tsc-static-plan.md` |
| MCP 渐进式发现（5 暴露 / 14 catalog） | 用户要求 tools/list ≤5；search 只给短描述省 context，describe 返回完整 schema + call 同 schema 校验，避免 KiCAD 式"猜 schema" | `docs/mcp-design.md` §2.10 |

### 硬性陷阱（都踩过，务必先读）

1. **`.meas` 引用不存在节点 → LTspice 26 静默跳过整个瞬态分析**（现象：改拓扑结果 8 位小数不变）
2. **`.options plotwinsize=0` 必须写**（默认有损压缩 raw，解析器会读错位）
3. **`.meas ac` 不支持 `vdb()`** → 用 `mag(v(out))` + 幅值阈值
4. **PS 脚本一律用 pwsh 7**（PS 5.1 编码/引号坑太多）—— 见 `docs/DEVELOPMENT.md`
5. **TINA 隐藏窗口会破坏库加载**（`SW_HIDE` 导致解密缓冲不完整）—— 只能隐形不隐藏（仅 Frida 兜底/tina-run；静态解密不涉及窗口）

完整清单见 `docs/patches-and-convergence.md` 与 `docs/measurement-playbook.md`。

---

## 6. 项目地图

```
SpiceHappy/
├── HANDOVER.md          ← 本文（接手起点）
├── README.md            ← 项目概览 + 命令速查
├── docs/
│   ├── README.md        ← 文档地图与阅读顺序
│   ├── DEVELOPMENT.md   ← 开发规范 + 文档维护机制 ← 改代码前必读
│   ├── architecture.md  ← 架构与选型依据
│   ├── measurement-playbook.md  ← 测量/扫描/MC 实操经验
│   ├── patches-and-convergence.md ← 补丁账本 + 收敛技巧
│   ├── tina-issues.md ⭐ TINA 问题清单（唯一权威）
│   ├── tina-research.md ← TINA 逆向研究总账
│   ├── tina-automation.md ← TINA 自动化配方
│   ├── tsc-static-design.md ← TSC 格式/架构/边界
│   ├── tsc-static-plan.md ← TSC 计划/决策/状态
│   └── tsc-static-history.md ← TSC 历史批跑/修复记录
├── src/
│   ├── core/     ← 纯逻辑（无 IO 依赖，可单测）
│   │   ├── raw/       raw 文件解析（三方方言）
│   │   ├── measure/   测量语义层
│   │   ├── sim/       子进程运行器
│   │   ├── validate/  交叉验证引擎
│   │   ├── sweep/     扫描/MC
│   │   ├── compat/    方言探测
│   │   └── tina/      .TSC 提取 / .tld 索引
│   ├── solvers/  ← 三求解器驱动（统一接口）
│   ├── cli/      ← CLI 薄壳
│   ├── server/   ← HTTP API 薄壳
│   └── config.ts ← 路径解析（带来源标注）
├── tools/        ← 内置工具（ngspice 24MB / tina-decrypt / tina-run）
├── spice-crypt/  ← vendored（AGPL，PSpice/LTspice 解密）
├── examples/     ← 可运行示例（smoke / sweep / tia-ada4530-composite）
└── tests/        ← 测试 + probes（一次性实验脚本）
```

---

## 7. 联系上下文（如果接手者也是 AI agent）

- 项目根 `AGENTS.md`（若无则参照）与用户全局规则
- 用户偏好记录在 `.zcode/cli/memories/projects/chatworkspace-*/memory/`：
  - `spicehappy-project.md` —— 本项目调研结论汇总
  - `spicehappy-tina-automation.md` —— TINA 自动化实证细节
  - `use-pwsh7-not-powershell5.md` —— PowerShell 版本要求
- 用户是硬件/模拟电路工程师，重视：实测验证 > 声称、可复现性、不过度设计






