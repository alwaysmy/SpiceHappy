# SpiceHappy

多求解器 SPICE agent 工具链：驱动外部求解器（**LTspice / ngspice / QSPICE**）做无头仿真、交叉验证、参数扫描与模型库管理，并通过 MCP 暴露给 LLM agent。不自研求解内核。

## 架构决策（调研结论）

- **形态**：TypeScript/Node 核心库 + 双外壳（MCP server、CLI）
- **TINA-TI 不做仿真后端**：命令行/批处理是商业版 TINA v12+ 独有功能，TINA-TI（引擎冻结 v9.3）无 CLI/COM/脚本接口，`.TSC` 为封闭二进制格式。定位为模型来源 + 人工 GUI 验证环节。
- **PSpice for TI 不做无人值守后端**：登录激活 + 3 设备上限 + 许可证年检，agent 场景不可靠。
- **spice-crypt 解密集成**：以子进程调用（`uv run spice-decrypt`），保持 AGPL-3.0 许可边界，不移植其代码。
- **TI 模型**：未加密 PSpice 方言 `.lib` 在 LTspice/ngspice 约 7~8 成可用（运放类），电源类 3~5 成且常无解；加密 PSpice 模型是硬墙。ngspice 喂 TI 模型需 `set ngbehavior=ps`。
- **raw 解析**：参照 Python spicelib 移植。LTspice=UTF-16LE 头+二进制（time f64/值 f32）；ngspice-46 Windows 默认 ASCII raw（`\r\n` 换行）；AC 全家都是 complex128（2×f64）。
- **交叉验证有真实价值**：LTspice/ngspice 失败集合不重叠，且 ngspice 存在"翻译通过但结果错误"案例（如 LM4562）。

## 环境要求

- Node 20+，uv（spice-crypt 用）
- LTspice（自动探测 `%LOCALAPPDATA%\Programs\ADI\LTspice\LTspice.exe`）
- ngspice：解压官方包到 `tools/ngspice/`（含 `Spice64/bin/ngspice_con.exe`）
- QSPICE：从 https://p.qorvo.com/qspice 下载安装（免费，需邮箱注册）
- spice-crypt：`git clone` 到项目根目录，`uv sync`

所有路径都可用 `spicehappy.json` 或环境变量（`SPICEHAPPY_LTSPICE` / `SPICEHAPPY_NGSPICE` / `SPICEHAPPY_QSPICE` / `SPICEHAPPY_SPICE_CRYPT`）覆盖。

## 用法

```bash
npm install
npm run spicehappy -- doctor          # 检测求解器/解密工具就绪状态
npm run spicehappy -- run circuit.cir -s ltspice,ngspice          # 跑仿真 + 结构化测量
npm run spicehappy -- run circuit.cir -s all --json               # 机器可读输出
npm test                              # 单元测试（golden raw 固化解析器行为）
```

## 里程碑

- [x] M0 环境就绪（ngspice-46 / LTspice 26.0.2 / spice-crypt；QSPICE 待安装）
- [x] M1 基础仿真闭环：Solver 驱动 + raw 解析（LTspice 二进制 / ngspice ASCII）+ 测量层 + `run` 命令
- [x] TINA-TI 挖矿：`tina-extract`（.TSC 内嵌 PSpice 模型明文提取）/ `tina-inventory`（.tld 库索引，标记加密状态）
- [ ] M2 交叉验证 + 参数扫描 / Monte Carlo
- [ ] M3 模型库管理 + spice-crypt 解密集成 + PSpice→ngspice 兼容层
- [ ] M4 MCP server（6 工具面）+ agent 全流程验证
