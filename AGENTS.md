# SpiceHappy —— Agent 工作规则

> 本文件供 AI agent 读取。**每次会话开始先读本文件与 `HANDOVER.md`。**

## 项目速览

多求解器 SPICE 工具链（LTspice / ngspice / QSPICE / native），TypeScript 核心 + CLI + HTTP API + MCP（渐进式发现：5 暴露工具 / 16 项 catalog）。
**当前阶段：v0.12.1 已发布/发布中**（可信边界：齐纳修复、`.ic/.nodeset`、复杂场景对照、TSC 43/44/64/87/88 生成、算法/架构调研；剩余 TSC pin 标定与非线性 AC/器件电荷模型为后续）；后续计划见 `HANDOVER.md` §4。

## 硬性规则

1. **PowerShell 一律用 `pwsh`（PowerShell 7）**，不要用 `powershell.exe`（5.1 编码/引号坑多）。
   ```bash
   pwsh -NoProfile -Command "..."      # 正确
   ```

2. **提交前必须跑** `npm run check`（类型 + 测试 + 文档一致性）。
   基线要求：干净克隆（`npm ci && npm test`）必须全绿——测试 golden 一律入库
   （噪声 golden 见 `tests/fixtures/noise/README.md`），不得依赖开发者机器上的
   未跟踪文件；回归测试只增不减。

3. **文档持续维护**（用户明确要求）。触发即更新，详见 `docs/DEVELOPMENT.md` §4：
   | 改了什么 | 更新哪里 |
   |---|---|
   | CLI 命令 | `README.md` 命令清单 |
   | 架构决策 | `docs/architecture.md`（含实测依据） |
   | 踩新坑 / 新技巧 | `docs/measurement-playbook.md` 或 `patches-and-convergence.md` |
   | 模型补丁 | `docs/patches-and-convergence.md`（A/B/C/D 分级 + 溯源） |
   | 待办状态 | `HANDOVER.md` 状态表 |
   | TINA 问题（完成/新增） | `docs/tina-issues.md`（唯一权威清单） |

4. **实测优先**：任何性能/正确性主张都要有实测数据（例如"误差 <0.3%"而非"精度良好"）。
   失败的方案也要写进文档（避免重走），注明确切原因。

5. **不要重写已验证的部分**。关键结论（求解器选型、解密方案、raw 格式细节）已固化在
   `docs/` 与持久记忆里，改之前先读。

## 关键陷阱（改代码前先扫一眼）

- **ngspice 禁止 GUI**：只能用 `tools/ngspice/Spice64/bin/ngspice_con.exe`（`-b` 批处理）；
  不要执行 `ngspice.exe`（GUI 程序，`--version` 也会弹窗；`-b` 出错仍可能弹 "Ngspice Info"）
- **LTspice 只能无头**：`-Run` / `-b`，不得留下 GUI 窗口
- `.meas` 引用不存在节点 → LTspice 26 **静默跳过整个瞬态分析**（结果看似不变）
- `.options plotwinsize=0` 必须写（否则 raw 有损压缩，解析错位）
- `.meas ac` 不支持 `vdb()` → 用 `mag(v(out))`
- TINA 隐藏窗口会破坏库加载（`SW_HIDE` 导致解密不完整）；只能用 `alpha=0` 隐形
- 相对导入必须带 `.js` 后缀（NodeNext）；`exactOptionalPropertyTypes` 要用展开写法

完整清单：`docs/patches-and-convergence.md`、`docs/measurement-playbook.md`。

## 常跑命令

```bash
npm run spicehappy -- doctor                          # 环境检查（看路径来源）
npm run check                                         # 类型 + 测试 + 文档一致性
npm run spicehappy -- compare examples/smoke/rc_ac.net -s ltspice,ngspice
npm run spicehappy -- sweep examples/sweep/rc_sweep.net --sweep Rval=log:1k:100k:3
```
