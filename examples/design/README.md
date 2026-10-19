# Design 示例（结构化输入/输出）

| 文件 | 说明 |
|---|---|
| `rc-ac.request.json` | DesignRequest 示例：RC 低通 AC 分析 + f3db 测量 + 三引擎交叉验证 |
| `rc-ac.result.json` | DesignResult 示例（字段与 SimResult v1 一致；数值为真实运行摘录，仅作形状参考） |

对应设计：`docs/deliverable-design.md`；Agent 用法：`docs/agent-playbook.md`。

```powershell
# 等价 CLI（当前版本）
npm run spicehappy -- sim examples/smoke/rc_ac.net -s "native,ngspice" --json
```
