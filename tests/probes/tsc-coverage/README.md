# TSC 覆盖率研究脚本（研究/复核用，不是产品代码）

本目录来自 task-16 覆盖率归因研究（报告：`audit/exec/research-tsc-coverage.md`，仓库外），
在 `fix/tsc-pwl-comparator` 分支上精简为三个可复现脚本。

## 脚本

| 脚本 | 用途 |
|---|---|
| `survey.ts` | 全量静态 survey：1482 个 TSC 的版本/大小/typeId 分布 + 静态构建状态（error 分类计数），用于量化 PWL 修复前后的 error 数变化 |
| `signature.ts` | **修正后的 oracle 比较器**：合并 `+` 续行、数值归一（1K/1000、1u/1e-6、10M=0.01）、V/I 无值按 0（TINA ammeter 形态）；`compareNetlists()` 给出 MATCH/DIFF/EMPTY/ONE_EMPTY |
| `recheck.ts` | 抽样 11 例 A/B：旧比较器（内嵌快照）vs 修正比较器 vs 修正比较器+新静态导出，输出每文件三列状态与汇总 |

> ⚠️ 历史 `tests/probes/netlist-signature.ts` 仍是**旧口径**（不合并续行、无隐式 0 值），
> 只用于复现历史批次结果；新的对比请用本目录 `signature.ts`。

## 用法

```powershell
# 环境变量（有默认值；默认指向本机 TINA 与项目 audit/scratch）
$env:TSC_COVERAGE_DIR   = 'D:\MyProjects\AI\SpiceHappy\audit\scratch\tsc-coverage'
$env:TSC_TINA_EXAMPLES  = 'D:\Program Files (x86)\DesignSoft\Tina 9 - TI\EXAMPLES'

npx tsx tests/probes/tsc-coverage/survey.ts <out.json>     # 全量静态 survey（~1-2 min）
npx tsx tests/probes/tsc-coverage/recheck.ts               # 需要 task-16 的 baseline-sample 缓存
```

`recheck.ts` 依赖 `<TSC_COVERAGE_DIR>/baseline-sample/{results.jsonl,static/,oracle/}`
（task-16 研究期间用 TINA GUI 导出的 11 个样例；oracle 缓存未入库）。

## 注意

- oracle 导出使用 `tests/probes/tsc-batch-regress.ts`（TINA GUI 自动化，隐藏窗口，
  单文件 ~14–20 s）。TINA 导出结束/超时后必须确认 `tina.exe` 已退出（按 PID 精确清理）。
- 原始 389 oracle 缓存已丢失（未入库），历史 16/271/97/2/3 无法复现；
  本目录数字只代表本次全量静态分布或 11 例抽样。
- `survey.ts` 的静态构建统一补 `.TRAN 1U 1M`（否则周期波形会因缺分析卡报错，
  与研究口径保持一致）。
