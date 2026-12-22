# SpiceHappy — Repository Rules

多求解器 SPICE 工具链（LTspice / ngspice / QSPICE / native），提供 CLI、HTTP API 与 MCP（5 暴露工具 / 16 项 catalog）。会话开始先读本文件与 `HANDOVER.md`。

## 硬规范（由 `npm run check` 自动门禁）

1. **提交前必跑**：`npm run check`（`tsc --noEmit` + `vitest run` + `regression-guard.mjs` + `docs-consistency.mjs` + `build-showcase.mjs --check`）。
2. **原生引擎回归**：改动 `src/core/native/` 或 `src/core/sim/sparse-solver.ts` 后，必须跑 `npm run bench:native` 验证收敛性、精度与耗时不回退。
3. **TS 严格约定**：相对导入必须带 `.js`（NodeNext）；`exactOptionalPropertyTypes` 下可选属性必须使用条件展开 `...(x !== undefined ? { x } : {})`。
4. **单一真相源与方言透传**：原生能力清单统一来自 `NATIVE_CAPABILITIES`；调用 `parseRaw` 时若已知求解器必须直接透传 `solverId`（兼容无 `Command:` 头的 ngspice <44）。
5. **测试与提示词纪律**：测试不得依赖未跟踪本地文件；回归测试只增不减；MCP 暴露面 `<= 5`。
6. **实测与文档同步**：精度/性能主张必须给实测数据；改动 CLI/架构/补丁/待办须同步对应文档（见 `docs/DEVELOPMENT.md` §4）。

## 求解器硬陷阱

- **ngspice**：批处理模式运行（Windows 只用 `ngspice_con.exe -b`，严禁调用弹窗 GUI `ngspice.exe`）。
- **LTspice**：仅无头模式（`-Run` / `-b`）；`.meas` 引用不存在节点会静默跳过瞬态；必须写 `.options plotwinsize=0`；`.meas ac` 用 `mag(v(out))` 而非 `vdb()`。
- **TINA**：隐藏窗口用 `alpha=0`，不要用 `SW_HIDE`（会破坏库加载）。

## 开发完成回归验收条件（Definition of Done）

任意涉及引擎、求解器路由或解析器的改动，必须**全部**满足以下 5 项定量门禁方可合入：
1. **静态与单测全绿**：`npm run check` 零报错退出（`tsc --noEmit` + 全量 `vitest` + `regression-guard` + `docs-consistency` + `showcase --check`），且新增功能必须配至少 1 个不依赖外部未跟踪文件的自包含单测。
2. **原生回归基准全绿**：`npm run bench:native`（ngspice 参考）与 `npm run bench:native -- --ref=ltspice`（有 LTspice 环境时）均 `exit 0`；无任何回归电路出现不收敛（`conv=100%`）。
3. **精度门禁**：OP/DC/AC/TRAN 主输出节点误差满足 `bench:native` 容差（线性/小信号 `<= 0.1%`，开关/整流/厂商宏模型主输出 `<= 0.5%`，解析基准 `<= 0.01%`）；放宽或排除节点必须在脚本注释与 `docs/known-issues.md` 写明物理/求解器差异原因。
4. **性能不回退**：`bench:native` 整体耗时相对参考求解器保持加速且单片回归用例无数量级退化；`Native LHS Normal MC (200 runs)` `< 20 ms`。
5. **契约与能力一致性**：`NATIVE_CAPABILITIES`、`canNativeHandleCircuit`（`-s auto`）、`docs/native-engine.md` 与 `docs/known-issues.md` 四处保持同步；未实现能力（如 MOS `Level!=1`、`.control`、`.tran startup`、缺失 `.include`）保持显式 fail-closed 报错而非静默近似。

## 常用命令

```bash
npm run check                                           # 全量门禁（类型/单测/硬规范/文档）
npm run bench:native                                    # 原生引擎收敛/精度/耗时回归基准
npm run spicehappy -- doctor                            # 求解器环境检查
npm run spicehappy -- compare examples/smoke/rc_ac.net -s ltspice,ngspice
```
