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

## 常用命令

```bash
npm run check                                           # 全量门禁（类型/单测/硬规范/文档）
npm run bench:native                                    # 原生引擎收敛/精度/耗时回归基准
npm run spicehappy -- doctor                            # 求解器环境检查
npm run spicehappy -- compare examples/smoke/rc_ac.net -s ltspice,ngspice
```
