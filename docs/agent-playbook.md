# Agent Playbook

面向 AI Agent 的 SpiceHappy 最小工作流（少 token、高可靠）。

## 1. MCP 工具调用规则

- `tools/list` 暴露 5 个工具：`sim_run`、`sim_compare`、`sim_sweep`、`inspect`、`spicehappy`（网关）。
- 其余能力通过网关按需发现：`action="search"` → `action="describe"` → `action="call"`。
- **严禁猜参数**：调用前必须先 `describe` 获取 schema；遇到 `isError:true` 按 `issues` 修正。

## 2. 推荐工作流

1. **查环境**：`inspect(kind="solvers")` / `inspect(kind="models")`。
2. **原理图预检**（可选）：`.asc` 用 `schematic_import`、`.tsc` 用 `tsc_export` 确认无缺库/悬空引脚；也可直接传路径给 `sim_run`。
3. **仿真与验证**：
   - 快速验证或不确定引擎时用 `sim_run` + `solvers: ["auto"]`（基础电路走 `native`，含 `.subckt`/`.include` 自动切外部求解器）。
   - 关键结论必须用 `sim_compare`（至少 2 个求解器），以顶层 `comparisonVerdict === "pass"` 为准，不要单凭 `status === "ok"` 下结论。
4. **扫描与良率**：
   - 外部参数扫描/MC：`sim_sweep`（默认并发，可用 `maxConcurrency` 控制）。
   - 原生快速 MC/LHS：`sim_sweep` + `solver: "native"` + `mc` + `measure`（支持 `sampling: "lhs"` 与 `distribution: "normal"`）。
   - 长任务走 `jobs_run` → `jobs_wait` / `jobs_status` / `jobs_cancel`。

## 3. 常见约束与排错

- **测量语法**：`.meas ac` 用 `mag(v(out))`，不要用 `vdb()`；瞬态开关电源难收敛时先加 `uic`。
- **文本网表含相对 `.include`**：传 `circuit.baseDir` 或改用 `circuit.path`。
- **模型解密**：统一走 `models_decrypt`（`check: true` 校验结构）；缺模型时不要随意替换近似模型。
- **输出纪律**：只汇报 `SimResult` 实测字段（`status`、`comparisonVerdict`、`runs`、`measurements`、`warnings`）；默认不保留大产物，复现时传 `keepArtifacts: true`。
