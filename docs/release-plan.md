# SpiceHappy v1.0 发布规划（2026-10-20 更新）

> 目标：把当前的原型/研究线收敛成一个**可发布**的工具链：
> 解密 → 模型/网表 → 多求解器仿真（外部 + 原生 WASM）→ 对比/扫描/MC → CLI/HTTP/MCP。
> 运行时零 TINA（TSC 静态导出为 beta，未覆盖时明确回退）。
> 2026-10-20 集成 checkpoint 已合入 `feat/tsc-static` 与 2026-10-19 审计的 P0/P1 修复，见 `docs/audit-20261020.md`。

## 1. 现状盘点

| 工作流 | 状态 | 证据/数字 |
|---|---|---|
| TINA 加密库解密 | ✅ 完成 | 388/388；DAC882X 地面真值 0 差异；CFB8 尾部；TS 实现与 Python 485/485 逐字节一致；`--baseline` bytes+sha256 可信校验（可选） |
| TSM 宏容器 | ✅ 完成 | 34 个样本；文本记录/网表提取；与 Python 解析一致 |
| TINA 私有模型转换 | 🟡 原型 | `tools/tina-private-convert/`：Y+COMP/AMPLI→E 行为源、B 类 9 名内联、PSpice/ngspice 双方言；TPS61020_AVG 完整转换 + ngspice 15/15，TINA_SMPSM 子集；VCO/CNTN 与 TPS40055 损坏区 fail-closed |
| TSC 静态导出 | ⚠️ beta（已合入主线） | Divider 全流程一致（ngspice 465903.646 Hz / LTspice 465903.009 Hz）；389 oracle 基线 16 MATCH / 271 DIFF / 97 ONE_EMPTY / 2 EMPTY / 3 ERROR；0 组件/缺模型已 fail-closed（`--allow-missing-models` 显式放行） |
| 原生仿真引擎 | ✅ M2 | TS MNA + WASM LU；DC/TRAN/AC、R/L/C/V/I/E/G/F/H/D/Q/M；23 项自测 + native↔ngspice 契约/容差测试；`.dc` 分类、UIC t=0、`.tran tstart/tmax` 已修 |
| WASM 求解器 | ✅ 已构建 + 已有自动化测试/pin | Eigen SparseLU 实数+复数；产物 ~200 KB；测试覆盖加载/求解/奇异/复数/回退；`wasm/PINS.json`+`verify-pins.mjs` 固定构建工具链与产物（真实重编未在本机验证） |
| 外部求解器适配 | ✅ 可用 | LTspice/ngspice/QSPICE；run/compare/sweep；LTspice 24.x 哨兵与 QSPICE 过期已显式处理；HSPICE 方言经 `sim -s hspice` 路由到 ngspice（`routedFrom`，不支持语法 fail-closed） |
| 仿真 API 契约 | ✅ 已实现 | `SimRequest/SimResult`、分析拆分、任务池、CLI `sim`、HTTP `POST /sim`；契约测试全过 |
| CLI/HTTP/MCP | ✅ 已实现 | 17 个 CLI 命令；`sim`/`mc`/`mcp`；HTTP 4 路由 + 共享校验/结构化 400；MCP 渐进式发现：`tools/list` 5 个工具（4 核心 + `spicehappy` 网关），内部 catalog 14 项（`models_*`/`measure`/`jobs_*` 全部可用） |
| 质量/发布 | 🟡 部分 | **48 个测试文件 / 459 个测试（458 passed / 1 skipped：QSPICE beta 过期）**；`npm run check` 绿；CI 已有基础；npm 打包安装冒烟 ✅（v0.4.1：pack 397 文件 / 干净安装 / 外部 cwd CLI+MCP+native+ngspice+doctor）；GitHub runner 首跑待推送 |

## 2. v1.0 范围

### 做
- `decrypt`（TINA/PSpice/LTspice）、`tina-extract/inventory`、`tsc-export`（beta）
- `sim` 统一契约：`SimRequest/SimResult`、分析拆分、并行任务池、结果内联
- 外部求解器：LTspice / ngspice / QSPICE（现有能力收敛到 `sim`）
- 原生引擎（feature flag）：DC/TRAN/AC、R/L/C/V/I/E/G/F/H/D/Q/M、Monte Carlo
- WASM 稀疏求解器随包分发
- CLI + HTTP `/sim` + MCP（`tools/list` 5 工具：`sim_run/sim_compare/sim_sweep/inspect` + `spicehappy` 网关）
- 文档、CI、打包、发布流程

### 不做（v1.0 明确排除）
- 完整 `.TSC → 网表` 覆盖（只保证“已支持子集 + 失败明确”）
- 数字/混合信号、层次图/多页、总线
- LTspice `.asc` 解析
- GUI 作为运行时依赖（`tina-run` 仅开发期 oracle/兜底）
- 分发厂商模型/加密库
- GPU 求解器

## 3. 质量门槛（发布阻塞项）

### 3.1 正确性
| 组件 | 门槛 |
|---|---|
| 解密 | 388/388；DAC882X 0 差异；`SUBCKT/ENDS` 配平仅已知孤例 |
| TSC 静态 | **已支持子集** oracle 拓扑 MATCH ≥95%；仿真级抽检通过；不支持项 fail-closed |
| 原生引擎 | 与 ngspice 对拍 ≥30 个电路（DC/TRAN/AC），电压误差 ≤1 mV 或相对 1e-6；MC 统计与解析一致 |
| 外部适配 | 现有 215+ 测试全绿；真实求解器 smoke（可跳过） |

### 3.2 性能
- 解密 485 库 <5 s（当前 1.82 s）
- TSC 导出单文件 <1 s（已达标）
- 原生引擎：1000 节点 DC <50 ms；线性瞬态 500 步 <20 ms（当前 3.5 ms）
- WASM 求解器：n=400 分解+求解 <10 ms；对比纯 JS ≥10×

### 3.3 可靠性
- 不按进程名批量终止；只清理自己 spawn 的 PID
- 每个任务独立 workDir、超时、失败隔离
- 所有“不确定”路径 fail-closed（TSC/模型/分析）
- 错误信息包含修复建议

### 3.4 打包与文档
- `npm pack` 内容完整（dist、wasm、tools、docs）；安装后 `doctor` 可运行
- README quickstart、CLI reference、sim API、TSC beta 边界、已知问题
- `docs:check` 通过；release notes

### 3.5 CI
- `tsc --noEmit` + `vitest` + `docs:check` + 构建（Windows）
- 真实求解器测试：可执行性探测 + skip
- WASM 构建产物校验（hash/大小）

## 4. 架构分层

```
输入层      netlist / .tsc(beta) / .lib(decrypt) / .tsm / 外部模型
契约层      SimRequest/SimResult、分析拆分、测量归属、预检查
执行层      任务池（分析×求解器）、每任务 workDir、超时/隔离
求解后端    外部适配（LTspice/ngspice/QSPICE）| 原生引擎（TS 装配 + WASM LU）
表面层      CLI(sim/run/compare/sweep) / HTTP(/sim) / MCP(sim_*)
基础设施    config/doctor/打包/CI/发布
```

## 5. 里程碑（可并行）

| 里程碑 | 内容 | 验收 | 预估 |
|---|---|---|---|
| **M0 现状** | 原型/研究线 | 本文档 | — |
| **M1 契约** | `SimRequest/SimResult` 类型、分析拆分、预检查、任务池、CLI `sim`（先接外部求解器） | 单测覆盖拆分/合并；`sim` 跑通 LTspice+ngspice 双分析；JSON 契约稳定 | ✅ 完成 |
| **M2 原生核心** | TS MNA 装配 + WASM 求解器；R/L/C/V/I/E/G/F/H；DC/TRAN/AC；feature flag | 30 电路 ngspice 对拍门禁**未单独建**；当前覆盖 = 23 项解析/自测 + native↔ngspice 契约与容差测试 + `.dc`/UIC 回归；`sim -s native` 可用 | 🟡 实现完成，门禁未达 |
| **M3 非线性+MC** | D/Q/M + Newton/限幅；Monte Carlo/LHS、良率；TS 端口 | 整流/共射/共源对拍；MC 解析对拍；并行扩展 | ✅ 完成（DC 分压器 4000 样本：本引擎 seed=7 std=0.018214 / yield 80.65%；独立解析 σ=0.018144 / yield 80.71%） |
| **M4 TSC beta 门禁** | 取值/符号/分析字段解码；model resolver；支持子集回归 | 支持子集 MATCH ≥95%；失败信息明确；文档更新 | 2–3 周（与 M2/M3 并行） |
| **M4b MCP** | stdio server：渐进式发现（4 核心 + 网关）+ 内部 catalog | ✅ 已实现：5 暴露工具 / 14 catalog 能力（`models_*`、`measure`、`jobs_*`）；`tests/mcp-stdio.test.ts` 覆盖 tools/list 与 search/describe/call e2e |
| **M5 发布硬化** | 打包、CI、性能、错误处理、许可、release notes | 🟡 npm pack 安装冒烟通过；CI 产物校验已加 |

总周期：**约 10–14 周**（单人 + 代理并行；TSC 线是关键路径）。

## 6. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| TSC 覆盖率低（当前 5/382） | `.tsc` 无法作为卖点 | 先限定“已支持子集”，fail-closed；继续符号表/字段解码；不承诺全量 |
| WASM 构建/性能不达标 | 原生引擎性能受限 | Eigen 先跑通；不行换 SuperLU(BSD)；保留 Python 参考实现 |
| 原生模型覆盖不足 | 不能跑复杂电路 | v1.0 明确器件子集；复杂模型走 TINA/外部求解器 |
| 法律/许可 | 不能分发厂商模型 | 只分发工具；Eigen MPL2 / SuperLU BSD；用户自备 TINA |
| Windows 依赖 | 跨平台受限 | 外部求解器跨平台；TINA 相关链路 Windows-only 并在文档标明 |

## 7. 发布检查清单

- [ ] 第 3 节质量门槛全部通过
- [ ] `npm pack` 安装后 `doctor`/`sim` 冒烟通过
- [ ] 文档：quickstart、CLI、sim API、TSC beta 边界、已知问题
- [ ] CHANGELOG + 版本号 + git tag
- [ ] CI 绿（Windows；可选 Linux）
- [ ] 许可与第三方声明（Eigen/SuperLU/ngspice）
- [ ] 已知问题清单（TPS40055、TSC 未支持项、Frida 兜底）

## 8. 当前差距（按优先级）

1. **P1**：TSC 覆盖率——原 389 oracle 缓存丢失，历史 16/271 不可复现；2026-10-20 全量 1482 静态 survey：build ok 1264 / error 206（PWL 多对修复后 319→206，PWL 类 117→0），含未支持 typeId 器件 241 文件（16.3%）；下一步优先「分析属性解码（116 文件）→ typeId 映射 → 模型名偏移」——M4；未覆盖项已 fail-closed。
2. **P1（已闭环）**：MCP `models`/`measure`/`jobs` 已通过渐进式发现 catalog 补齐（5 暴露 / 14 catalog）；HTTP server 已接共享校验（4 个 POST 路由 + 结构化 400，见 architecture §5.6）。
3. **P1**：原生引擎的非线性器件 AC、子电路/`.include` 未实现（fail-closed）；`.meas` 常用子集与 `.tran tstart/tmax` 已实现（见 native-engine.md）。
4. **P2**：WASM 构建 pin 已落地（`wasm/PINS.json` + `verify-pins.mjs`），但真实 emsdk 重编与 Eigen commit 有网复核未做；CI 的 GitHub runner 首跑与 Linux 真实求解器验收未做。
5. **P2**：npm 打包安装冒烟已通过（v0.4.1；397 文件、外部 cwd CLI/MCP/native/ngspice/doctor）；release notes、已知问题清单（TPS40055 孤例、TSC 未支持项、Frida 兜底）仍待补。
6. **P3**：TPS61376 长算力启动验证（10~30 小时）；TINA 私有模型转换原型已落地（TPS61020_AVG 完整 / TINA_SMPSM 子集；剩余 VCO/CNTN 无等效、TPS40055 文本损坏、PSpice 商业版回归）；TSC 覆盖率提升（M4，先分析属性解码，再 typeId 映射与模型名偏移）。
