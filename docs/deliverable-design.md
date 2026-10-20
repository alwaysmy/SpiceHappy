# SpiceHappy 可交付设计（v0.6 目标）

> 状态：**v0.6 已交付**（2026-10-20）：ASC 导入 v1 + 结构化 I/O + 性能基线/优化 + Agent playbook。
> 后续见 §7（v0.7/v1.0）。设计基线目标：把 SpiceHappy 从"能力集合"收敛为**可交付工具**：
> 明确输入/输出的结构化契约、优秀性能、兼容 LTspice `.asc` 与 TINA `.tsc`、工程师易用、
> Agent 可直接调用以提高电路设计效率与准确度。
>
> 现状参照：`HANDOVER.md`（v0.5.0）、`docs/sim-api-design.md`（SimRequest/SimResult）、
> `docs/architecture.md`、`docs/mcp-design.md` §2.10。

## 1. 定位与交付形态

| 维度 | 定义 |
|---|---|
| 用户 | ① 电路设计工程师（CLI/报告）② AI Agent（MCP/HTTP/库） |
| 交付物 | npm 包（CLI `spicehappy` + 库）+ HTTP API + MCP server + 文档/示例/测试 |
| 核心价值 | 多求解器交叉验证 + 原生引擎兜底 + 模型解密/转换 + 扫描/MC，**一次输入、多引擎结果、可复现报告** |
| 原则 | 结构化 JSON I/O；fail-closed（不静默丢器件/给假值）；确定性（seed/版本/哈希）；headless（无 GUI） |

## 2. 结构化输入/输出契约

### 2.1 输入（DesignRequest）

```jsonc
{
  "schemaVersion": 1,
  "circuit": {
    "kind": "netlist" | "asc" | "tsc" | "inline",
    "path": "examples/smoke/rc_ac.net",      // inline 时用 content
    "content": null,
    "models": ["models/ti.lib"],             // 可选的额外模型库
    "modelDirs": ["decrypted-tina"]          // 模型搜索目录
  },
  "analyses": [".ac dec 20 1 1meg", ".tran 10u 5m"],   // 原样透传 + 归属
  "measures": [".meas ac f3db FIND mag(v(out)) WHEN ..."],
  "solverPolicy": {
    "solvers": ["ltspice", "ngspice", "native"],
    "reference": "ltspice",
    "tolerances": { "gainDbAbs": 0.5, "valueRelPct": 1 },
    "timeoutMs": 120000,
    "maxConcurrency": 4
  },
  "sweep": { "kind": "param", "name": "Rval", "values": ["1k","5k","10k"] },
  "mc":    { "kind": "mc", "runs": 1000, "seed": 7, "tolerances": [{ "device": "R1", "pct": 0.01 }] },
  "output": { "json": true, "dir": null, "keepArtifacts": false }
}
```

- `circuit.kind` 决定导入器：`asc`（LTspice 原理图）→ 网表；`tsc` → 静态导出器；`netlist` 直读。
- 所有 `analyses/measures` 走同一拆分/归属逻辑（`sim-api-design` §分析拆分）。
- 未识别卡片/器件/方言：**非零退出或结构化 error**，永不静默近似。

### 2.2 输出（DesignResult = SimResult v1）

```jsonc
{
  "schemaVersion": 1,
  "status": "ok" | "partial" | "fail",
  "circuit": { "kind": "asc", "name": "rc.asc", "sha256": "...", "netlistSha256": "..." },
  "runs": [{
    "solver": "ltspice", "solverVersion": "...", "analysisId": "ac#1",
    "ok": true, "durationMs": 83,
    "metrics": { "plots": [{ "plotname": "AC Analysis", "kind": "ac", "variables": { "v(out)": { "bw3dB": 158.75 } } }] },
    "measurements": [{ "name": "f3db", "value": 158.75, "source": "external-meas" }],
    "warnings": []
  }],
  "comparisons": [{ "ref": "ltspice", "other": "ngspice", "verdict": "pass", "details": [] }],
  "warnings": [],
  "artifacts": { "root": null, "persisted": false, "hashes": {} },
  "provenance": { "spicehappyVersion": "0.6.0", "node": "...", "seed": null, "startedAt": "...", "durationMs": 0 }
}
```

- `provenance` 与 `artifacts.hashes` 保证可复现/可追溯。
- 同一契约贯穿 CLI `--json` / HTTP `POST /sim` / MCP `sim_run`（工具层只做薄包装）。

## 3. 处理管线

```
输入(asc/tsc/netlist) → 导入器 → 规范化(模型/方言/兼容补丁) → 分析拆分
   → 多求解器执行(并行/隔离/超时) → 指标+测量 → 交叉验证/扫描/MC → 结构化报告
```

| 阶段 | 责任 | fail-closed 边界 |
|---|---|---|
| 导入 asc | `core/import/ltspice-asc`：符号/引脚/导线/flags/指令 → 网表 | 未知符号/层次图/总线/多页 → 明确失败 |
| 导入 tsc | 现有 `tsc-export`（beta） | 0 组件/未支持记录/缺模型 → 非零退出 |
| 模型兼容 | 既有补丁流水线（`patches-and-convergence` #1–#10）+ `tools/tina-private-convert` | 无溯源/无等效 → fail-closed/warning（不造假） |
| 执行 | `core/sim` 统一契约 | 求解器不可用 → skip/error 带原因 |
| 测量 | `.meas` 外部解析 + native 求值 | 哨兵/非法测量剔除并 warning |
| 比较 | 容差档（外部默认 / native 专用） | 失败可见（warnings/status） |

## 4. 兼容性矩阵（v0.9 已达成）

| 功能 | v0.5.0 | v0.6（已交付） | v0.7（已交付） | v0.9（已交付） |
|---|---|---|---|
| LTspice 网表 | ✅ | ✅ | ✅ | ✅ |
| LTspice `.asc` 原理图 | ⛔ 未支持 | ✅ 平面图 v1（R/C/L/V/I/D/LED/Q/M/E/G/F/H + GND/FLAG/指令）；CLI/core/HTTP/MCP 入口均可直接吃 `.asc`；层次/总线 fail-closed | ✅ **v1.1**：+ Prefix X 子电路符号（SpiceModel/Value/SpiceLine/ModelFile、SpiceOrder 空洞）、总线（`B[0:7]` + BUSTAP → 单比特成员网络）、同文件多页平面化 |
| TINA `.tsc` → 网表 | ✅ beta（`tsc-export`） | 覆盖率提升（分析属性/typeId）列为 v0.7 | ✅ 分析属性/typeId 解码 |
| TINA 加密库解密 | ✅ 485/485 | 保持 | ✅ 保持 |
| TINA 私有模型转换 | 🟡 原型 | 集成进 `spicehappy models convert`（v0.7） | ✅ 已集成（v0.7 收尾） |
| PSpice/LTspice 方言补丁 | ✅ 补丁流水线（文档化） | 保持（自动应用 + manifest 记录待 v0.7） | ✅ 保持 |
| HSPICE 路由 | ✅ → ngspice | 保持 | ✅ 保持 |
| 原生引擎 | ✅ DC/TRAN/AC/MC/`.meas` | ✅ 性能基线 + 5k AC/TRAN 2.3–3.4× 优化 | ✅ AC 二阶段（5k `.ac` 1.73×）+ MCP 冷启动优化 |

> `.asc` v0.9 的跨文件层次语义以本机 LTspice `-netlist` 为 oracle 校准（两块 .subckt 结构与 oracle 逐行一致）；v1.1 的 X / 总线 / 多页同样；
> 并用 `-Run -b` 直跑 vs 转换网表做 e2e 指标对拍（全部相对差 0）；
> 边界与 fail-closed 清单见 `docs/architecture.md` §7c、`audit/exec/fix-asc-v11.md`。

## 5. 性能目标与基准

| 指标 | 目标（本机基线待测） |
|---|---|
| `spicehappy --version` 冷启动 | < 300 ms（dist 运行，非 tsx） |
| 1k 节点 RC AC（native） | < 150 ms 端到端 |
| 5k 点瞬态（native） | < 1 s |
| 100 点参数扫描（3 求解器，4 并发） | 记录基线并优化 20% |
| MCP `tools/list` | < 50 ms |
| ASC→网表（典型 50 器件） | < 100 ms |

基准套件：`bench/`（Node 脚本，JSON 输出 + 可重复命令）；结果写 `audit/exec/perf-baseline.md`；
热点优化以"前后对比 + 不牺牲正确性"为验收。

## 6. Agent 调用设计

- **渐进式发现**（已落地）：MCP 暴露 5 个工具（4 核心 + 网关），catalog 14 项；`search` 只给短描述、
  `describe` 给 schema、`call` 校验执行——避免一次性塞满上下文。
- **稳定契约**：SimResult schemaVersion；错误含 `code/field/message`；所有路径/版本/哈希可追溯。
- **提高设计效率的配方**（写入 `docs/agent-playbook.md`）：
  1. 读 `.asc`/网表 → 结构检查（器件/节点/模型缺失）；
  2. `sim` 多引擎 + 交叉验证（判定结果可信度，而非单引擎盲信）；
  3. `.meas`/指标 → 设计目标（带宽/增益/纹波/良率）；
  4. `sweep`/`mc` → 参数敏感度与良率；
  5. 失败时按结构化 warning 定向修复（sentinel/模型缺失/不收敛）。
- **准确性护栏**：交叉验证 verdict + 失败可见 + 哨兵过滤 + fail-closed；Agent 不拿到"假成功"。

## 7. 里程碑与验收

| 版本 | 内容 | 验收 |
|---|---|---|
| v0.6.0 | ASC 导入 v1 + 结构化 I/O 文档/样例 + 性能基准报告 + Agent playbook | `.asc` 与 LTspice 直接跑对照通过；`npm run check` 全绿；bench 有基线数字 |
| v0.7.0 | 私有模型转换集成 CLI + TSC 分析属性/typeId 提升 | 转换/导出有矩阵与实测；不造假 |
| v1.0 | 打包/CI/发布硬化、文档完整、示例库 | 干净安装 + 外部 cwd 冒烟 + 独立验证 PASS |

## 8. 风险

1. `.asc` 符号库依赖（`.asy` 来自用户 LTspice 安装；内置最小 pin map + 可配置 sym 目录，缺失 fail-closed）。
2. 层次/多页原理图与厂商专属符号：v1 明确不支持，报错指路。
3. 性能目标受外部求解器主导（LTspice 启动成本），native/WASM 是可控部分；基准需区分冷/热启动。
4. Agent 误用风险：结构化错误 + 示例 + search/describe 降低猜 schema。
