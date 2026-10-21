# 下一轮计划（Round 4）：静默错误清零 + 验证门禁

> 状态：待傅师傅恢复目标后执行。目标仍是原 v0.12/v0.13 可信度主线；本计划只做一轮，
> 不把 TSC 符号 pin 逆向、LTE/电荷模型等大项混进来，避免再次失控。
>
> 当前基线（会话事实）：v0.13.1 已发布（tag 0dc3292，独立验证 PASS）；当前 master 含
> PDB 解析器、TSC 89 IRFR222 生成；`npm run check` = 63 files / 662 tests（661 passed / 1 skipped）；
> TSC survey = ok 1368 / error 102 / 未覆盖 10；目标因 TSC 私有格式阻塞已标记 blocked。

## 0. 本轮目标（一句话）

**把"能跑但静默错"的风险降到最低，并让页面/文档/验证门禁自动阻止旧矛盾复发。**
不新增功能，不追 TSC 最后 10 文件，不启动大重构。

## 1. 任务与责任人

### A1（P0，fix-tsc）TSC power-source 静默丢失 → fail-closed

- 现象：`PowerSupplyLimit.TSC` 的 `VPos 5 0 28`、`CurrentSink.TSC` 的 `Vps_DC 10 0 50`
  不在 `readTscInventory.components`，生成网表无 warning 地缺电源。
- 步骤：
  1. 在 `tsc-reader` 增加"未解析组件记录扫描"：用已知 magic/记录边界统计与已收集组件数对比；
     对每组未解析记录输出 offset/前 32 字节，先证明不会误报（对全部 1482 文件跑）。
  2. 定位 power 记录类型/值字段（已取证：28.0 double @0x3d71 附近；50.0 @…），能解析则生成
     `V<name> node 0 value`；不能解析则**生成期 error/fail-closed**，禁止静默丢源。
  3. 回归：PowerSupplyLimit/CurrentSink 必须"含 VPos/Vps_DC"或"明确 error"；1482 survey
     不得出现新的静默缺失；加测试。
- 验收：两样本 top-level 器件与 oracle 对齐（或明确 error）；`tsc-typeid`/reader 测试绿；
  survey 数字有解释；报告 `audit/exec/round4-power-source.md`。

### A2（P0，fix-v020）native 模型参数语义：默认严格 fail-closed

- 现状：RS/CJO/TT/M/VAF/GAMMA、实例 TEMP/面积只 warning，结果仍按简化模型算。
- 定义并实现参数矩阵（写入 `docs/native-engine.md`）：
  - `CJO/CJ/TT/TR`：tran/AC 中**默认 fail-closed**（动态行为依赖）；
  - `VAF/GAMMA/RD/RS`：op/tran 中**默认 fail-closed**（DC/增益/导通依赖）；
  - 纯标注类参数（如 `TNOM`、`XTI` 在未实现温度时）→ warning + 页面披露，但必须逐项
    列入"未建模"清单；
  - **不提供默认放行**。仅保留一个显式的离线开关
    `--allow-unsupported-model-params`（名字明确、CHANGELOG/文档标注"结果不可用于交付"）；
    benchmark、回归、发布路径禁止使用该开关。
- 实现：netlist/analysis 入口统一检查；CLI/HTTP/MCP 传递开关；错误信息列出参数名与模型名。
- 回归：新增测试（默认 fail-closed、显式 override 后 warning+运行、纯提示参数）；不得破坏现有
  合法简化模型测试。
- 验收：参数矩阵文档 + 测试 + 错误消息可操作；报告 `audit/exec/round4-model-params.md`。

### A3（P0，Lead）页面/文档自动一致性门禁

- 新增 `npm run check:showcase`（或 vitest 用例）：
  1. 运行 `node docs/showcase/build-showcase.mjs` 后 `git diff --exit-code docs/showcase/`；
  2. 校验 `facts.version === package.json.version`；
  3. 校验 facts.tests 与实际 `vitest` 统计一致（可由 check 日志/JSON 生成）；
  4. 禁止旧矛盾短语（如"不做齐纳击穿"、"87/88/89/161/12/20/36/85/17 仍在进行"），
     要求当前 TSC 短语（"43/44/64/87/88/20/161 已实际生成"）。
- 接入 `npm run check`；更新 DEVELOPMENT 文档。
- 验收：人为改旧句/版本时门禁失败；正常时全绿；报告 `audit/exec/round4-page-gate.md`。

### A4（P1，Lead）跨分析回归矩阵补强

- 现有测试已覆盖齐纳 op/dc/tran、非线性 AC、`.four`、`.ic`；本轮补：
  - 齐纳 BV=3.3/4.0/12 + 缺省 IBV 的 `.dc/.tran`（防单点回归）；
  - 温度 fail-closed、PNP/PMOS fail-closed、实例 TEMP/面积 warning（已有部分）；
  - 每条"可信"声明对应至少一个测试/外部对拍引用。
- 验收：新增 6–10 个测试；全部绿；更新 `docs/native-engine.md` 测试矩阵。

### A5（P0，spicehappy-audit）独立复核

- 不接受实现者结论；独立验证 A1/A2/A3：
  - PowerSupply/CurrentSink 是否仍静默缺源；
  - 参数 fail-closed/override 行为；
  - 页面重建哈希、版本、旧句；check 全绿。
- 验收：`audit/exec/verify-round4.md` PASS/FAIL；若有 FAIL，回滚/修复后再验。

## 2. 本轮不做（明确排除）

- TSC 最后 10 文件的符号 pin 逆向（36/2N6756/12/17/85）——单独一轮/需用户授权；
- LTE/自适应步长、gmin/source stepping、器件电荷模型；
- OSDI/Verilog-A 接入、KLU 替换、引擎分层重构；
- 新 benchmark 电路、通用 FFT/时域 FRA；
- 任何"看着像模像样"的演示性功能。

## 3. 顺序与依赖

1. A1 与 A2 并行（不同文件：tsc-reader / native）。
2. A3 可在 A1/A2 期间做（页面/facts 不变也能先建门禁）。
3. A4 在 A1/A2 合并后补测试。
4. A5 在全部合并后独立验证。
5. **发布策略（严格）**：
   - 本轮不自动发布、不自动打 tag、不自动创建 GitHub Release；
   - A1/A2/A3/A4 全部完成且 A5 独立复核 PASS 后，只准备 release candidate（版本/CHANGELOG/
     页面/验证报告），由傅师傅确认后再决定是否打 tag/发布；
   - 任一 P0 未闭环、任一检查 FAIL、页面/文档有旧矛盾 → **不发布**；
   - 不用"部分修复 + 后续补丁"的方式发布；v0.13.1 之前的连续补丁不再重复。

## 4. 验收总门禁（本轮完成定义）

- [ ] `npm run check` 绿（含 A3 新门禁）；
- [ ] A1：两 power 样本不再静默缺源；全量 1482 无误报/无新增静默缺失；
- [ ] A2：参数矩阵文档 + 默认 fail-closed/显式 override 测试；默认不再静默忽略动态/DC 参数；
- [ ] A3：页面可重建哈希一致；旧矛盾短语被禁止；版本/测试计数一致；
- [ ] A5：独立复核 PASS；
- [ ] 文档：`docs/native-engine.md`、`CHANGELOG.md`、`HANDOVER.md`、`docs/spice-research-2026.md` 同步；
- [ ] 不把 TSC 未完成说成完成；survey 数字与实际一致；
- [ ] **未发布**：本轮结束只提交 release candidate，等待傅师傅确认。

## 5. 风险与缓解

| 风险 | 缓解 |
|---|---|
| reader 未解析记录扫描误报 | 先在 1482 文件上统计；按"已收集组件 + 已知跳过类型"对账；误报只 warning |
| 参数 fail-closed 破坏现有测试/用户网表 | 默认严格、错误信息可操作；`--allow-unsupported-model-params` 仅供离线诊断，benchmark/回归/发布禁用；CHANGELOG 写明迁移 |
| 页面门禁因生成顺序/换行误报 | 统一生成脚本、固定格式；CI 中运行；必要时比较规范化后的哈希 |
| 子代理再次超时/未完成 | Lead 拆小任务、每项有可验证产物；A5 独立审计；不把"报告完成"当完成 |
| 版本再次补丁连发 | 本轮不自动发布；只有全部 P0 闭环 + 独立复核 PASS 才准备 release candidate，由傅师傅确认 |

## 6. 恢复目标后 Lead 的第一条命令

```powershell
# 确认基线
git -C D:\MyProjects\AI\SpiceHappy\SpiceHappy status --short
npm run check

# 创建 Round 4 工作分支
git switch -c fix/round4-silent-errors master

# 派发 A1/A2（worktree 隔离），A3 由 Lead 做
```
