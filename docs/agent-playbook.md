# Agent 设计辅助手册（Agent Playbook）

> 给 AI Agent 的 SpiceHappy 使用配方：目标不是"跑一次仿真"，而是**用最少 token 提高电路设计的效率与准确度**。
> 接口原则见 `docs/deliverable-design.md` §6、MCP 设计见 `docs/mcp-design.md` §2.10。

## 0. 先发现，再调用（MCP 渐进式）

```jsonc
// tools/list 只暴露 5 个工具：sim_run / sim_compare / sim_sweep / inspect / spicehappy
{ "name": "spicehappy", "arguments": { "action": "search", "query": "decrypt model" } }
// → 只返回名字+短描述（无 schema），按需 describe
{ "name": "spicehappy", "arguments": { "action": "describe", "name": "models_decrypt" } }
// → 完整 inputSchema；再用 call 执行
{ "name": "spicehappy", "arguments": { "action": "call", "name": "models_decrypt", "arguments": { "file": "...", "check": true } } }
```

**规则**：不要凭猜测传参；先 `search`/`describe`，再 `call`。`isError:true` 时读 `issues/error` 修正。

## 1. 设计检查（先看结构，再仿真）

1. `inspect`（kind=`models`）确认模型目录/TINA 安装/解密目录；
2. 对原理图 `.asc`：走 MCP catalog `schematic_import`（与 CLI `spicehappy schematic` 同一入口），
   检查返回的 `ImportReport`：器件数、网络、未支持符号（fail-closed 会给出符号名/错误码）、
   `unconnectedPins`、warnings；需要落盘时传 `out`。
3. 对 `.tsc`：走 MCP catalog `tsc_export`（纯静态，无 TINA/Frida），看 `manifest` 的
   `modelsMissing`/warnings/每个分析的文件；缺少外部模型时先解密/补库，
   不要忽略 warning 直接仿真。
4. 2/3 都通过后，把同一 `.asc` 路径或导出的 `.cir` 交给 `sim_run`。

## 2. 仿真与可信度（准确度核心）

```jsonc
// 1) 原理图先 import 检查（catalog：search → describe → call；不仿真、token 更省）
{ "name": "spicehappy", "arguments": { "action": "call", "name": "schematic_import",
  "arguments": { "file": "rc_sim.asc", "builtinSymbolsOnly": true } } }
// 2) sim_run：多引擎 + 交叉验证（.asc 可直接作为 circuit.path）
{ "circuit": { "path": "rc_sim.asc" },
  "analyses": [".ac dec 20 1 1meg"],
  "solvers": ["ltspice", "ngspice"] }
```

- `.asc`/`.tsc` 也可以直接进仿真：`circuit.path` 传 `.asc` 时 core 无头导入（结果带
  `circuit.importedFrom="asc"`）；`.tsc` 先用 `tsc_export` 导出 `.cir` 再仿真。
- 看 `comparisons.verdict`：`pass` 才作为设计结论；`fail` 要读 `details`（哪个指标/差多少）。
- 单引擎结果不作为最终结论（外部引擎也可能"收敛但错"）。
- 已知护栏：LTspice 24 `.meas` 的 `999999` 哨兵会被剔除并 warning；native `.meas` 不支持语法
  fail-closed；QSPICE beta 过期会显式 skip。

## 3. 设计目标 → 测量

- 带宽/增益：`.ac` + `.meas ac ... FIND mag(v(out)) WHEN ...`（不要用 LTspice 不支持的 `vdb()`）。
- 瞬态：`.tran` + FINAL/MAX/MIN/AVG/RMS/TRIG-TARG；native 与外部口径一致。
- 开关电源：先 `.tran ... uic` 跳过难收敛 `.op`；长仿真用 `--timeout` 与 `keepArtifacts=false`。
- 失败先看 `warnings`（模型缺失/不收敛/哨兵），再改电路或求解器选项，不要盲目加迭代。

## 4. 参数敏感度与良率

```jsonc
{ "circuit": {...}, "sweep": { "kind": "param", "name": "Rval", "values": ["1k","5k","10k"] } }
{ "circuit": {...}, "mc": { "runs": 1000, "seed": 7, "tolerances": [{"device":"R1","pct":0.01}] } }
```

- 同 `seed` 完全可复现；`yield` 必须带 spec 才输出。
- 扫描结果读 `report.samples[].measures`、`accounting`、`warnings`；`noMeasures>0` 说明有测量没算出来。

## 5. 模型与环境

- 解密：`decrypt` 统一入口（自动识别 TINA/PSpice/LTspice）；`--check` 做结构校验；
  有可信基线时加 `--baseline`（bytes+sha256 硬校验）。
- 私有模型（TINA `Y`/COMP/AMPLI）：`tools/tina-private-convert/` 转换；不支持项会 fail-closed，
  不要用"看起来像"的模型替代。
- 路径问题：`doctor` 报告每个求解器路径来源；不要硬编码安装路径。

## 6. 推荐工作流（一次设计迭代）

```
读需求 → inspect/models → schematic_import / tsc_export 导入检查
  → sim（多引擎 + 交叉验证）→ 若不满足指标：sweep/MC 找敏感参数
  → 修改电路/模型 → 再 sim 对比（同 seed/同 analyses）
  → 输出：DesignResult JSON + 关键指标表 + 结论与风险（warnings）
```

## 7. 输出纪律

- 向用户汇报时引用 **DesignResult 的字段**（status/runs/comparisons/measurements/warnings），
  不编造未运行的结果；失败就按结构化错误说明原因与修复方向。
- 大 raw/产物默认不保留；需要复现时 `keepArtifacts`/`--keep` 并给出路径与哈希。
