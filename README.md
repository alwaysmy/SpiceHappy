# SpiceHappy

多求解器 SPICE agent 工具链：驱动外部求解器（**LTspice / ngspice / QSPICE**）做无头仿真、交叉验证、参数扫描与模型库管理，并通过 MCP 暴露给 LLM agent；同时内置一个可选的**原生引擎**（TypeScript MNA + WASM 稀疏 LU），不依赖任何外部求解器。

> **新手/接手者先看**：[HANDOVER.md](HANDOVER.md)（现状 · 待办 · 关键决策）·
> [docs/README.md](docs/README.md)（文档地图）·
> [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)（开发规范与文档维护机制）

## 架构决策（调研结论）

- **形态**：TypeScript/Node 核心库 + 多层外壳（CLI / HTTP API / MCP）
- **TINA-TI 不做仿真后端**：命令行/批处理是商业版 TINA v12+ 独有功能，TINA-TI（引擎冻结 v9.3）无 CLI/COM/脚本接口，`.TSC` 为封闭二进制格式。它的角色是**模型库来源**（SPICELIB 加密模型；解密已纯静态，不需要 TINA 运行时），见下文 TINA 小节。
- **PSpice for TI 不做无人值守后端**：登录激活 + 3 设备上限 + 许可证年检，agent 场景不可靠。
- **解密**（`spicehappy decrypt <file>` 统一入口，自动识别格式并路由）：
  - `**$ENCRYPTED_LIB`（PSpice）→ `spice-crypt`（内置，AGPL-3.0）
  - `* LTspice Encrypted File` → `spice-crypt`
  - `<Encrypted Library>`（TINA）→ 纯静态 Blowfish-CBC（离线毫秒级，不需要 TINA/Frida）
  - `OBSS`（TINA `.TSM` 宏容器）→ 提取 `.SUBCKT..ENDS` 网表
  - 明文模型 → 复制到输出目录并报告"无需解密"

  **模型不随工具分发**：解密产物与厂商模型都是本地资产，输出目录可配置
  （`decryptedDir` / `SPICEHAPPY_DECRYPTED_DIR`，默认 `./decrypted-tina`）；
  仿真网表自带 `.include`/`.LIB` 路径，工具不接管模型解析——模型量大时用 Everything 之类检索即可。

  **可信基线（可选，防局部损坏）**：`--check` 的强信号能拦错误密钥/整段乱码，但少数密文块被翻时
  仍可能结构完整。对已确认正确的产物生成基线后，`decrypt`/`tina-decrypt` 加 `--baseline` 会对命中
  模型做 bytes+sha256 硬校验（未命中的模型不受影响，明文库不会误杀）：

  ```powershell
  node scripts/gen-tina-baseline.mjs --dir decrypted-tina --out tina-baseline.json
  npm run spicehappy -- decrypt DAC882X.LIB --check --baseline tina-baseline.json
  ```
- **TI 模型**：未加密 PSpice 方言 `.lib` 在 LTspice/ngspice 约 7~8 成可用（运放类），电源类 3~5 成且常无解；加密 PSpice 模型由 spice-crypt 解开。ngspice 喂 TI 模型需 `set ngbehavior=ps`。
- **TINA 私有模型转换（原型）**：`tools/tina-private-convert/` 把 TINA 引擎私有构造（`Y` 器件 + `COMP/COMP_GR/nINP`/`AMPLI` 模型）转换成标准 PSpice 行为源子电路（`E` 源 + R/C），并把 9 个 B 类跨库依赖名从 `TINA_SMPSM.lib` 内联；支持 `--dialect ngspice`（IF→三元、VSWITCH→SW）。实测 `TPS61020_AVG.lib` 完整转换并通过 ngspice，VCO/CNTN 家族与文本损坏文件 **fail-closed**（不产假模型）；详见 `tools/tina-private-convert/README.md`。
- **HSPICE 方言**：不做 LTspice 兼容层，也不做"HSPICE 模型混合仿真"。`sim -s hspice`（**显式请求**；默认 `ltspice` 不自动路由）检测 6 类 HSPICE 信号（`.lib` 角选择 / AGAUSS 等 MC 关键字 / `.ALTER` / `.PROT|.UNPROT` / 单数 `.OPTION` / `.TRAN ... SWEEP`，均行首锚定）→ 少量指令行预处理（`.OPTION`→`.OPTIONS`、剔除 `.PROBE`/`.WIDTH`、整行 `$`→`*`）→ **整张网表交给 ngspice 单引擎**（`hs` 兼容模式）；模型/`.include`/`.lib` 原样给 ngspice，不转换、不逐模型选引擎，native 不参与。`.ALTER`/`.PROT`/`.UNPROT`/`.TRAN ... SWEEP`/MC 关键字 fail-closed；`.FUNC`/`.MACRO`/`.STEP` 等未拦截项有静默风险。结果 run 标 `routedFrom:"hspice"`、`solver:"ngspice"`。支持矩阵/量化/限制见 [`docs/hspice-coverage.md`](docs/hspice-coverage.md)。
- **统一后端**：**LTspice 主力**（收敛/速度实测最优），ngspice 交叉验证，QSPICE 备选。
- **LTspice `.asc` 原理图直接导入（v0.9，支持跨文件层次图）**：`run/sim/compare/sweep` 与 `schematic` 命令可直接吃 `.asc`——解析 SYMBOL/SYMATTR/WIRE/FLAG/BUSTAP/TEXT，按坐标连线成网后输出标准 SPICE 网表。引脚优先读本机 LTspice `lib/sym`（递归按 basename 查找，PIN+SpiceOrder），缺失时用内置 pin map（R/C/L/V/I/D/LED/NPN/PNP/NMOS/PMOS/E/G/F/H/GND）；v1.1 支持 **Prefix X 子电路符号**（SpiceModel/Value/SpiceLine/ModelFile；SpiceOrder 空洞自动网络）、**总线**（`B[0:7]` + BUSTAP → 单比特成员网络 `B[i]`）、**同文件多页平面化**；**跨文件层次图**（块符号 + `IOPIN` 端口 → X 实例 + `.subckt` 块，与 LTspice `-netlist` 逐行一致；循环/深度/缺定义/端口不匹配 fail-closed）。实测：同一 `.asc` 用 LTspice `-Run -b` 直接跑 vs 转换后网表跑，FLAG 命名网络指标与 `.meas` 完全一致（X/总线/多页/层次样例相对差 0；见 `docs/architecture.md` §7c）。
- **交叉验证有真实价值**：两引擎失败集合不重叠，且 ngspice 存在"翻译通过但结果错误"案例（如 LM4562）。

## 环境与部署（分层策略）

可内置的（宽松许可）随仓库分发，专有软件由用户安装：

| 组件 | 体积 | 许可 | 部署方式 |
|---|---|---|---|
| **ngspice** | 24MB | Modified BSD（允许二进制再分发） | **内置**（`tools/ngspice/`，精简版 bin+lib+share，保留 COPYING） |
| **WASM 稀疏求解器** | ~200KB | Eigen MPL-2.0 | **内置**（`wasm/dist/`；`wasm/PINS.json` 锁定 emsdk/Eigen/产物哈希，`wasm/build.ps1` 可复现重建，未构建时回退稠密求解器） |
| **spice-crypt** | 49MB | AGPL-3.0 | **内置**（源码 checkout） |
| Frida venv | 152MB | MIT 等 | **`spicehappy setup` 自动创建**（`.venv-frida/`，不入 git） |
| LTspice | 145MB | ADI 专有 | 用户安装（自动探测常见路径） |
| QSPICE | 140MB | Qorvo 专有 | 用户安装（自动探测） |
| TINA-TI | 595MB | TI/DesignSoft 专有 | 用户安装；提供 SPICELIB 模型（静态解密不需要运行时；仅 `tina-run` 需要） |

首次使用：

```bash
npm install
npm run spicehappy -- setup     # 校验内置工具 + 自动创建 Frida 环境（需 uv）
npm run spicehappy -- doctor    # 查看每个路径的来源与缺失指引
```

### 路径解析优先级

```
config(spicehappy.json) > env(SPICEHAPPY_*) > bundled(项目内 tools/) > known-path(常见安装位置) > PATH
```

`doctor` 会显示每条命中的**来源**（`bundled` / `config` / `known-path` …）。

**ngspice 特别说明**：默认使用内置副本（source 显示 `bundled`）。要改用你自己安装的版本：
在 `spicehappy.json` 的 `solvers.ngspice.exe` 填路径（source 变为 `config`），或设环境变量
`SPICEHAPPY_NGSPICE`（source 变为 `env`）。**配置的路径不存在时报错而非静默回退**——避免
"以为用了自己的版本、实际用了别的"这类静默错误。

示例配置见 [spicehappy.example.json](spicehappy.example.json)。TINA 相关配置在 `decrypt.tina`
块（`exe` / `installDir` / `fridaPython`），与 `solvers` 分离。

## 用法

```bash
# 环境
npm run spicehappy -- doctor                        # 求解器/解密提供者状态 + 路径来源
npm run spicehappy -- setup [--check] [--json]      # 准备内置工具 + Frida 环境

# 仿真与测量
npm run spicehappy -- lint circuit.cir [--subckt <name> --pins a,b,c] [--target native|ngspice|ltspice] [--json]  # 零仿真静态体检（引脚签名/重名器件/缺模型/悬空节点）
npm run spicehappy -- run circuit.cir -s ltspice,ngspice [--diag] [--json]
npm run spicehappy -- run circuit.asc -s ltspice    # .asc 原理图自动转网表后仿真（sim/compare/sweep 同样支持）
npm run spicehappy -- workspace path|status|prune [netlist] [--workspace <dir>] [--dry-run]
#   仿真产物默认写到 <项目>/.spicehappy/workspace/runs/；不再使用系统 %TEMP%。
#   --keep 保留单次运行；workspace prune 按 --max-age-days/--max-runs 清理。
npm run spicehappy -- schematic circuit.asc -o circuit.net [--json]   # 显式"原理图→网表"（结构化 manifest：器件/网络/warnings）
npm run spicehappy -- schema                        # 列出可用的契约 JSON Schema（sim-request / sim-result）
npm run spicehappy -- schema sim-request            # 打印机器可读 Schema（Agent 可据此校验请求/结果）
#   .asc 导入 v0.9：R/C/L/V/I/D/LED/Q/M/E/G/F/H + X 子电路 + GND/FLAG/总线/指令 + 跨文件层次图；
#   同文件多页自动平面化；层次图按 IOPIN 端口展开为 .subckt 块；未知符号、无法展开的总线、
#   未连接引脚非零退出。符号默认读本机 LTspice lib/sym（递归），也可 --symbol-dir <dir> /
#   --ltspice-dir <root>，--no-installed-syms 只用内置 pin map；--allow-unconnected 把未连接引脚降级为 warning
npm run spicehappy -- sim circuit.cir -s "native,ngspice" [--diag] --json   # 统一契约：按分析拆分并行（--diag 输出 .op 工作点与器件工作区诊断）
npm run spicehappy -- sim circuit.cir -s native --analysis ".ac dec 20 1 1meg" --meas ".meas ac f3db WHEN mag(v(out))=0.7079"
npm run spicehappy -- sim hspice_circuit.cir -s hspice   # HSPICE 方言 → 自动预处理 → ngspice（结果标 routedFrom=hspice；不支持的指令 fail-closed）
npm run spicehappy -- mc circuit.cir --mc "R1:0.01,C1:0.05" --runs 1000 --seed 7 --measure "v(out):final" --spec "4.8:5"
npm run spicehappy -- verilog sim examples/digital-mixed/switched_cap_mixed.net --tb examples/digital-mixed/tb_switched_cap.sv -s native
npm run spicehappy -- verilog top examples/digital-mixed/switched_cap_mixed.net -o sc_mixed_top.sv
npm run spicehappy -- compare circuit.cir -s ltspice,ngspice    # 交叉验证（M2）
npm run spicehappy -- compare-raw --ltspice a.raw --ngspice b.raw   # 离线比对
npm run spicehappy -- serve -p 8787                 # HTTP API（/health /sim /run /compare /compare-raw）
#   HTTP 参数校验与 CLI 同源：非法参数 → 400 {code:'invalid_request', details:[{field,message}]}；
#   disabled solver 显式报错（不静默过滤）；v0.3.0 没有 /sweep HTTP 路由（扫描走 CLI/MCP）
npm run spicehappy -- mcp                           # MCP server（stdio：5 暴露 = sim_run/sim_compare/sim_sweep/inspect + spicehappy 网关；catalog 17 项按需 search/describe/call）
# 仿真产物在 <项目>/.spicehappy/workspace/runs（默认报告后清理；--keep 保留目录）
# （含 spicehappy-run.json 运行清单：退出码/时长/产物 sha256，见 docs/architecture.md §5.5）
# solver 列表语义（run/compare/sweep 统一，见 docs/architecture.md §5.6）：
#   all = 所有 enabled 的求解器；显式点名 disabled 的求解器会报错（不静默跳过/硬跑）
#   --timeout 为毫秒（上限 24h），非法值在入口报错，不再 Number() 强转放行

# TINA-TI 挖矿与解密
npm run spicehappy -- tina-extract <file.tsc>       # 从 .TSC 提取内嵌 PSpice 明文
npm run spicehappy -- tina-inventory <dir>          # .tld 库索引（型号/引脚/加密状态）
npm run spicehappy -- tina-run <file.tsc> -e out.cir --analysis 0xA7 --export-cmd 0x19
                                                    # 跑现成 .TSC 并导出（网表/结果）
npm run spicehappy -- tina-export <file.tsc> -o <dir>  # 只导出（TINA 参考 oracle）：每个分析一份可跑网表 + manifest.json
npm run spicehappy -- tsc-export <file.tsc> -o <dir>   # 纯静态导出（不依赖 TINA/Frida）；从 TSC 解码 .TRAN/.AC 分析卡，--analysis 追加/覆盖，--no-analysis-from-tsc 关闭
# tsc-export 是 fail-closed 的：0 组件（TINA 6/7 旧布局）/未支持记录/外部模型缺失都会
# 非零退出且不写网表；缺模型只有显式 --allow-missing-models 才放行（manifest 记 warning）
npm run spicehappy -- models convert <file.lib> [-o <dir>] [--dialect pspice|ngspice] [--smpsm TINA_SMPSM.lib] [--on-unsupported reject-file|warn] [--json]
#   TINA 私有引擎模型（Y + .MODEL COMP/AMPLI）→ 标准 PSpice/ngspice 网表 + JSON 报告（blocks/转换/拒绝/warnings）；
#   bundled 离线 Python 工具（无 TINA/Frida）。默认 fail-closed：不可转换 → 非零退出且不写网表；
#   --on-unsupported warn 才写可转换子集并明确列 rejected（不静默造假）。
#   Python 解析：config `python` / env SPICEHAPPY_PYTHON / PATH；输出默认到 decryptedDir（同 decrypt）
npm run spicehappy -- sweep <netlist> --sweep R=log:1k:100k:11   # 参数扫描（lin/log/list）
npm run spicehappy -- sweep <netlist> --mc "R:1k:0.05,C:1u:0.1" --runs 100 --seed 42  # 蒙特卡洛
npm run spicehappy -- decrypt <file> [--format auto] [--check] [--baseline tina-baseline.json]  # 统一入口：TINA 纯静态 / .TSM 网表 / PSpice|LTspice / 明文；--check 验证 TINA 产物，--baseline 对命中模型做 bytes+sha256 硬校验
npm run spicehappy -- tina-decrypt <model|all|file.lib> [--check] [--allow-known] [--baseline tina-baseline.json]  # 静态优先；--check 验证配平/文本

# 测试
npm test
```

## MCP

`spicehappy mcp` 在 stdio 上只暴露 **5 个工具**（渐进式发现：客户端启动成本 ≤5 个 schema）：

| 工具 | 作用 |
|---|---|
| `sim_run` | 跑一个电路（可多求解器）；默认 `native` |
| `sim_compare` | 同一电路 ≥2 求解器，按分析对齐比较 |
| `sim_sweep` | 外部求解器的参数扫描 / 蒙特卡洛 |
| `inspect` | 求解器可用性、原生引擎边界、可比指标、模型来源路径 |
| `spicehappy` | **网关**：`action` = `search` / `describe` / `call` |

其余 12 项能力收在内部 catalog（`schematic_import` / `tsc_export` / `models_inventory` /
`models_decrypt` / `models_extract` / `models_find` / `measure` / `jobs_run` / `jobs_status` /
`jobs_wait` / `jobs_cancel` / `jobs_list`），按需发现：

1. `spicehappy` `action=search`（可带 `query`）→ 名字 + 一行描述（**不给 schema**）；
2. `action=describe` `name=models_decrypt` → 完整 JSON Schema（参数唯一权威）；
3. `action=call` `name=models_decrypt` `arguments={file, check}` → 用同一 zod schema 校验后执行。

`measure` 对已有 `.raw` 做后处理（不重跑仿真）；`jobs_*` 提供异步执行/状态/等待/取消/列表；
`models_*` 复用 CLI `decrypt` 路由与 TINA `.tsc/.tsm` 解析。

**原理图导入/导出（v0.7 / `.asc` v1.1）**：`schematic_import` 把 LTspice `.asc` 转成网表并返回结构化
`ImportReport`（器件/网络/总线/指令/符号来源/模型文件/warnings/sha256，未知符号等 fail-closed；
v1.1 支持 Prefix X 子电路、总线、同文件多页，跨文件层次图仍 fail-closed）；
`tsc_export` 纯静态导出 `.tsc` 网表 + manifest（不启动 TINA/Frida）。两者都不暴露为独立工具，
仍走网关发现。推荐 agent 流程：**先 import 检查，再 sim_run**——

```jsonc
// 1) 发现并检查 .asc（可选：out 落盘同一份网表）
{ "name": "spicehappy", "arguments": { "action": "call", "name": "schematic_import",
  "arguments": { "file": "design.asc", "builtinSymbolsOnly": true, "out": "out/design.net" } } }
// 2) 同一 .asc 路径直接仿真（结果带 circuit.importedFrom="asc" 与 import warnings）
{ "name": "sim_run", "arguments": { "circuit": { "path": "design.asc" }, "solvers": ["native"] } }
```

配置示例（OpenCode / Claude Desktop 等使用 `mcpServers` 的客户端）：

```json
{
  "mcpServers": {
    "spicehappy": {
      "command": "npx",
      "args": ["-y", "spicehappy", "mcp"]
    }
  }
}
```

工具返回结构化 JSON（`SimResult` / 扫描统计），测量值内联；不需要先读 raw 文件。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/architecture.md](docs/architecture.md) | 项目定位、后端选型与实测依据、组件现状、M2 交叉验证引擎 |
| [docs/native-engine.md](docs/native-engine.md) | 原生引擎：器件/分析子集、WASM 求解器、对拍与性能、明确边界 |
| [docs/known-issues.md](docs/known-issues.md) | 原生引擎已知问题：仍存在的缺陷、已修复历史、与外部求解器的边界 |
| [docs/measurement-playbook.md](docs/measurement-playbook.md) | 测量闭环经验：带宽/噪声（含等效输入噪声）/MC/FFT 四类 + 17 条实测踩坑 |
| [docs/tina-research.md](docs/tina-research.md) | TINA-TI 逆向与自动化（能力边界、消息自动化、加密库解密、触发电路） |
| [docs/tsc-static-plan.md](docs/tsc-static-plan.md) | TSC 纯静态导出：目标、阶段、决策、当前状态 |
| [docs/tsc-static-design.md](docs/tsc-static-design.md) | TSC `.TSC` 格式、实现架构、边界与验收 |
| [docs/patches-and-convergence.md](docs/patches-and-convergence.md) | 补丁账本（A/B/C/D 分级 + 溯源流程）与收敛技巧手册 |
| [examples/tia-ada4530-composite/](examples/tia-ada4530-composite/) | 复合 TIA 案例（ADA4530 + 高压输出级，自包含） |

## 里程碑

- [x] M0 环境就绪（ngspice-46 / LTspice 26.0.2 / QSPICE / spice-crypt v3）
- [x] M1 基础仿真闭环：三求解器驱动 + 三方 raw 解析 + 测量语义层 + `run`
- [x] TINA-TI 挖矿：`.TSC` 提取、`.tld` 索引、加密库纯静态解密（Blowfish-CBC）
- [x] **M2 交叉验证引擎**（core + CLI + HTTP API 三层，噪声/AC/瞬态指标可比对）+ 测量闭环（带宽/噪声/MC/FFT）
- [x] **适配性**：分层部署 + 路径来源标注 + setup 命令
- [x] **现成图运行**：LTspice 原生支持；TINA 消息驱动 + Frida 导出（`tina-run`）
- [x] **模型查找（M3 轻量版）**： 列出各来源与加密统计（不做索引库，符合"用时知道在哪"的需求）
- [x] **原生引擎 v0.1**：TS MNA + WASM Eigen SparseLU；DC/TRAN/AC、R/L/C/V/I/E/G/F/H/D/Q/M、PULSE/SIN/PWL；`sim -s native`，可与外部求解器同表对拍
- [x] **TSC 纯静态导出（beta）**：`.TSC → 网表`（不依赖 TINA/Frida）；未覆盖项 fail-closed；Divider 全流程 LTspice/ngspice 一致
- [x] **v0.3.0 集成**：多工作区成果合并 + 2026-10-19 审计 P0/P1 修复（TSC fail-closed、路径可移植、spice-crypt 分块边界、`.dc`/UIC、LTspice 24 哨兵、`--check` 强信号、QSPICE 探针）
- [x] **M4 MCP server**：渐进式发现表面（5 个暴露工具 = 4 核心 + 网关；内部 catalog 17 项，含 `netlist_lint` / `schematic_import` / `tsc_export` / `models_*` / `measure` / `jobs_*`）
- [x] **2026-10-20 硬化**：解密 `--baseline` 可信产物校验（`scripts/gen-tina-baseline.mjs`）、WASM 构建 pin（`wasm/PINS.json`）、HSPICE 路由（`sim -s hspice` → ngspice，fail-closed + `routedFrom`）

