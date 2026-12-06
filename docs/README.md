# 文档地图

> 按"你想做什么"选文档。标注 ⭐ 的是必读。

## 我刚开始接手

1. ⭐ [`../HANDOVER.md`](../HANDOVER.md) —— 项目是什么、现在到哪、下一步做什么
2. ⭐ [`../README.md`](../README.md) —— 概览与命令速查，含"立刻能跑起来"
3. ⭐ [`DEVELOPMENT.md`](DEVELOPMENT.md) —— 开发规范与**文档维护机制**

## 我要改代码

| 我要做的事 | 看这里 |
|---|---|
| 新增求解器 | [`architecture.md`](architecture.md)（组件现状）+ [`DEVELOPMENT.md`](DEVELOPMENT.md) §5 |
| 新增 CLI 命令 | [`DEVELOPMENT.md`](DEVELOPMENT.md) §2 分层原则 + §4.2 文档更新要求 |
| 改测量/统计逻辑 | [`measurement-playbook.md`](measurement-playbook.md)（先看有哪些坑） |
| 处理模型补丁 | [`patches-and-convergence.md`](patches-and-convergence.md)（补丁分级与溯源流程） |
| 改 HSPICE 路由 / 评估 HSPICE 兼容性 | [`hspice-coverage.md`](hspice-coverage.md)（支持矩阵 + 实测限制 + 静默风险） |
| 改 native 引擎 / 评估算法差距 | [`native-engine.md`](native-engine.md)（能力边界）+ [`native-engine-architecture.md`](native-engine-architecture.md)（分层/迁移/测试矩阵）+ [`solver-algorithms.md`](solver-algorithms.md)（LTspice/ngspice 算法对照与来源）+ [`known-issues.md`](known-issues.md)（仍存在的缺陷/已修复历史） |
| 仿真产物 / 工作区 | [`workspace.md`](workspace.md)（根目录解析、runs 布局、prune、从 %TEMP% 迁移） |
| 碰 TINA 相关 | [`tina-research.md`](tina-research.md) + [`tina-automation.md`](tina-automation.md) |
| 了解 SPICE 现状 / 复盘本轮错误 | [`spice-research-2026.md`](spice-research-2026.md)（ngspice/Xyce/OpenVAF 进展、静默错误清单、纠偏路线） |

## 我在排查问题

| 症状 | 看这里 |
|---|---|
| 仿真不收敛 / 结果异常 | [`patches-and-convergence.md`](patches-and-convergence.md)（收敛技巧手册） |
| 测量值不对 / `.meas` 不生效 | [`measurement-playbook.md`](measurement-playbook.md)（`.meas` 的 4 个坑） |
| 扫描/MC 结果奇怪 | 同上（采样器设计与可复现性） |
| native 结果可疑 / 想确认已知缺陷 | [`known-issues.md`](known-issues.md)（仍存在的问题 + 已修复历史 + 能力边界） |
| 求解器路径找不到 | [`../HANDOVER.md`](../HANDOVER.md) §3 + `spicehappy doctor` |
| HSPICE 网表结果可疑 / 想确认支持范围 | [`hspice-coverage.md`](hspice-coverage.md)（单引擎事实、fail-closed、静默风险清单） |
| TINA 自动化失败 | [`tina-automation.md`](tina-automation.md)（实现要点与三个坑） |
| TINA 有什么遗留问题 | [`tina-issues.md`](tina-issues.md)（18 项清单 + 处理顺序） |

## 我要做 MCP

[`mcp-design.md`](mcp-design.md) —— 渐进式发现设计（5 暴露工具 + 14 项内部 catalog、search/describe/call 契约、调研与外部评审、与 core 的对应关系）

## 我要改仿真 API

[`sim-api-design.md`](sim-api-design.md) —— 统一 `SimRequest/SimResult`、多分析并行、`.meas` 透传的设计稿（讨论中）

## 我要做可交付设计 / ASC 兼容 / 性能

[`deliverable-design.md`](deliverable-design.md) —— 可交付设计基线：结构化 DesignRequest/DesignResult、asc/tsc 导入管线、性能目标与基准、Agent 调用配方、v0.6/v0.7/v1.0 里程碑

## 我要做 TSC 纯静态导出

- [`tsc-static-plan.md`](tsc-static-plan.md) —— 目标、阶段、当前状态、决策、开放问题
- [`tsc-static-design.md`](tsc-static-design.md) —— `.TSC` 记录结构、实现架构、边界、验收标准
- [`tsc-static-history.md`](tsc-static-history.md) —— 历史批跑结果与修复记录
- [`tsc-remaining-10.md`](tsc-remaining-10.md) —— 剩余 10 个未映射文件逐项核对（12 含 / 10 唯一阻塞）

## 我要把仿真接给 Agent / 做设计自动化

- [`agent-playbook.md`](agent-playbook.md) —— Agent 使用配方：渐进式发现、设计检查、交叉验证、扫描/MC、输出纪律
- [`../examples/design/`](../examples/design/) —— DesignRequest/DesignResult 结构化示例


## 我要了解为什么这么设计

[`architecture.md`](architecture.md) —— 每个选型都有实测依据（含失败方案的对比数据）

## 文档清单

| 文档 | 性质 | 更新时机 |
|---|---|---|
| [`../HANDOVER.md`](../HANDOVER.md) | 状态快照 | 完成/放弃待办时 |
| [`../README.md`](../README.md) | 面向用户 | 新增命令/部署方式变化时 |
| [`DEVELOPMENT.md`](DEVELOPMENT.md) | 规范（稳定） | 规范本身变化时 |
| [`architecture.md`](architecture.md) | 决策记录 | 新架构决策时（含依据） |
| [`mcp-design.md`](mcp-design.md) | MCP 设计（已定稿） | MCP 工具面变化时 |
| [`measurement-playbook.md`](measurement-playbook.md) | 实操经验（累积） | 踩新坑/学新技巧时 |
| [`patches-and-convergence.md`](patches-and-convergence.md) | 补丁账本 + 收敛技巧 | 对模型做补丁时 |
| [`tina-issues.md`](tina-issues.md) | 问题清单（唯一权威） | 完成/新增 TINA 问题时 |
| [`tina-research.md`](tina-research.md) | 逆向研究总账 | 研究有进展时 |
| [`tina-automation.md`](tina-automation.md) | 自动化配方 | 自动化改动时 |
| [`spice-crypt-issues.md`](spice-crypt-issues.md) | spice-crypt 分块/格式问题（SC-1/2/3） | 发现/修复分块边界问题时 |
| [`audit-20261003.md`](audit-20261003.md) | 2026-10-03 外部审计修复台账 | 审计修复状态变化时 |
| [`audit-20261020.md`](audit-20261020.md) | 2026-10-20 多工作区合并与 P1 修复台账 | 本次集成的修复/验收状态变化时 |
| [`tsc-static-plan.md`](tsc-static-plan.md) | 计划/决策/状态 | 决策、阶段、状态变化时 |
| [`tsc-static-design.md`](tsc-static-design.md) | 格式与架构 | 格式事实/架构变化时 |
| [`tsc-static-history.md`](tsc-static-history.md) | 历史结果 | 新批跑/修复归档时 |
| [`solver-algorithms.md`](solver-algorithms.md) | 算法调研（含来源分级） | 新增参考实现事实/差距变化时 |
| [`native-engine-architecture.md`](native-engine-architecture.md) | 架构评审 + 迁移步骤 + 可靠性矩阵 | 分层/迁移/测试计划变化时 |
| [`known-issues.md`](known-issues.md) | 原生引擎已知问题清单（唯一权威） | 新增/修复 native 缺陷时 |

**维护机制细则见 [`DEVELOPMENT.md`](DEVELOPMENT.md) §4**（含提交前检查清单）。
