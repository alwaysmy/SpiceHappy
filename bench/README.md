# SpiceHappy benchmark suite

性能基线 + 回归套件。**所有场景都跑编译后的 `dist/`**（npm 发布的形态），因此先
`npm run build`。纯 Node ESM、无额外依赖；数值结果写 JSON，控制台打印表格。

## 运行

```bash
npm run build
node bench/run-bench.mjs                 # 全量（~40 s，含 ngspice 100 点外部扫描）
node bench/run-bench.mjs --quick         # 快速（外部扫描降为 10 点）
node bench/run-bench.mjs --only native,mcp
node bench/run-bench.mjs --update-baseline   # 刷新 bench/baseline.json（提交用）
```

输出：`bench/results/bench-<timestamp>.json`（git-ignored）+ 控制台表格；
`bench/baseline.json` 是随仓库提交的参考基线（本机实测，环境写在 json 的 `env` 字段）。

## 场景（分组）

| 组 | 场景 | 说明 |
|---|---|---|
| `cli` | `--version` / `--help`，dist vs `--import tsx src` | 冷启动：每次新进程，spawn→exit 墙钟；含 tsx 转译成本对比 |
| `native` | RC 梯形网络 **1k / 5k 节点** 的 parse / engine / analyze / simulate | 分层定位：parse 只解析网表；engine 只求解（WASM solver 注入）；analyze = parse+engine+metrics；simulate = 完整 SimResult 契约（含临时根/WASM 加载） |
| `external` | ngspice / LTspice 小电路端到端 + 最小 `.op` "进程启动地板" | 地板 ≈ 解释器/求解器启动成本，与电路场景之差 ≈ 仿真+raw 解析成本；只用无界面模式（`ngspice_con -b`、LTspice `-Run -b`） |
| `sweep` | native Monte Carlo 100 样本（`.op`）+ ngspice 外部展开 100 点 | native 引擎没有 `.step`，其"100 点扫描"走 native MC 路径；ngspice 无 `.step`，100 点为 100 次独立进程 |
| `mcp` | `spicehappy mcp` spawn→`initialize` 响应、`tools/list` RTT | stdio JSON-RPC；子进程用精确 PID/句柄回收 |

`--quick` 只把外部扫描点数降为 10；其余场景不变。

## 读数约定

- 每个场景 `warmup` 后测 `repeats` 次，报告 **median / min / p95**（避免单次 GC 定义结论）。
- 计时函数会校验运行本身成功（`status==='ok'` / `ok===true` / `completed===N`），
  **失败运行不产生数字**。
- 外部求解器缺失、ASC 导入（`feat/asc-import`）未合并等场景会写入 JSON 的 `notes` 并跳过。

## 当前基线（v0.5.0 / 本机）

见 `bench/baseline.json`；报告 `audit/exec/perf-baseline.md` 给出表格与优化前后对比。

## Native solver correctness gate

`npm run bench:native` requires a usable independent reference (ngspice preferred
over LTspice); `-- --ref=ngspice` or `-- --ref=ltspice` pins it without fallback.
An unavailable required reference exits 2; failed native/reference runs, missing
comparisons, or out-of-tolerance required metrics exit 1. Use
`npm run bench:native -- --native-only` for a convergence smoke plus the two
analytic OP fixtures, which makes no independent accuracy or speed claim.

The switching-circuit checks require finite mean/RMS/final measurements for every
declared output, using absolute error in volts and a threshold of the larger of
100 µV or the declared percentage of the reference value. Additional analyses in
the same netlist still need their own valid comparisons. Explicit convergence-only
cases and analytic exceptions are labeled; timings only pair verified runs with
the same analyses and positive measured durations. These integer-millisecond
run durations do not measure sub-millisecond speedups or pure algorithm time.
