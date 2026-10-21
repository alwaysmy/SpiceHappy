# TSC 剩余 10 个文件：逐项核对（2026-10-22）

> 结论：1482 个 TSC 中，**12 个文件含未映射类型**；其中 **10 个文件的唯一阻塞是这些类型**
> （本文清单），另 2 个文件还有其它错误（不计入 10）。survey 总计 **ok 1368 / error 102**。
> 数据来源：master `6beddbf` 上重跑 1482 survey（`decodeAnalysis` 默认；无额外 `.TRAN`），
> 原始结果 `audit/scratch/fix-tsc-last12/survey-round4.json`。

## 1. 统计口径

| 口径 | 数量 | 说明 |
|---|---:|---|
| 含未映射类型（36/89/12/17/85）的文件 | **12** | 见 §3 全表 |
| 其中"唯一阻塞就是未映射类型"的文件 | **10** | 本文 §2；facts `uncoveredTypeIdFiles=10` |
| 含未映射类型但还有其它错误的文件 | **2** | Window Comparator（还缺 U1A/U1B 模型名）、UC28600（还缺 D3 模型名） |
| 全量 build ok / error | **1368 / 102** | 10 个文件都在这 102 个 error 中 |

## 2. 剩余 10 个文件（唯一阻塞 = 未映射类型）

| # | 文件（相对 TINA `EXAMPLES`） | 类型 | 已解码/已知 | 当前唯一错误 | 还缺什么 |
|---|---|---|---:|---|---|
| 1 | `Difference Amps\Diff Amp CMRR Trim.TSC` | 36 PotMeter | Res=50, Percent=0.01 | 3 引脚顺序未定 → fail-closed | A/B/C 的符号 pin 坐标 |
| 2 | `Difference Amps\Diff Amp CMRR Trim 2.TSC` | 36 PotMeter | Res=50, Percent=0.01 | 同上 | 同上 |
| 3 | `Difference Amps\Diff Amp CMRR Trim 3.TSC` | 36 PotMeter | Res=50, Percent=0.01 | 同上 | 同上 |
| 4 | `Filters_Others\Twin- Tee 60Hz.TSC` | 36 PotMeter | Res=100, Percent=0.01 | 同上 | 同上 |
| 5 | `Misc\Universal Voltage Reference.TSC` | 36 PotMeter | Res=50000, Percent=0.01 | 同上 | 同上 |
| 6 | `Misc\Power Supply Current Limit.TSC` | 89 NMOS (2N6756) | V+ 电源已生成 `V_ n1 0 28`；model=2N6756 | 2N6756 符号布局未标定（IRFR222 已标定，但不适用） | 2N6756 的 D/G/S/B pin 坐标 |
| 7 | `Voltage_to_Current\Constant- Current Sink.TSC` | 89 NMOS (2N6756) | V+ 电源已生成 `V_ n1 0 15`；model=2N6756 | 同上 | 同上 |
| 8 | `Smps\TPS65563\TPS65563A_TRANS.TSC` | 12 变压器/耦合 | oracle 展开为 L+L+K | 绕组节点配对与 L/K 参数未解 | 绕组→节点的配对规则 + L/K 字段 |
| 9 | `Smps\UC1901\UC1901_TRANS.TSC` | 12 变压器/耦合 | oracle 展开为 L+L+K | 同上 | 同上 |
| 10 | `TI Test Circuits\OP07C Test Circuit.TSC` | 85 IC741/OP-07C | PDB 有 OP-07C 8-pin 名；oracle 为 5-pin X | TSC 无引脚记录、5-pin 顺序/模型子电路名不可解（模型="?"） | 5-pin 符号坐标 + 可用的 OP-07C 子电路名 |

> 对应 facts：`unmappedTypeFiles=12`、`uncoveredTypeIdFiles=10`；页面 callout 与
> `tests/showcase-consistency.test.ts` 已按同一口径断言。

## 3. 另有 2 个文件含未映射类型（不计入 10，因为还有其它错误）

| 文件 | 未映射类型 | 其它错误 |
|---|---|---|
| `Comparator\Window Comparator.TSC` | 36 PotMeter | `subckt U1B/U1A: 未识别到模型名字段` |
| `Smps\UC28600\UC28600 PMP1905_TRANS.TSC` | 17 CCCS（增益 0.8 已解码；缺控制电压源名） | `diode D3: 未识别到模型名字段` |

## 4. 每类的下一步（按可执行性排序）

1. **36 PotMeter（5 个在 10 内）**：需要 TINA 内置 PotMeter 符号的 3 pin 局部坐标；现有
   A/B 候选可复用，C（wiper）仍未唯一。可取路径：TINA 符号模板（`CLCF.CAT`/`TINA.PDB`
   的 power/符号记录）或从 TINA 另存/宏向导物化 pin（此前向导路径已证伪）。
2. **89 2N6756（2 个）**：布局与 IRFR222 不同（D≈(16,-80)/G≈(-48,8) 候选，incident 不完整）；
   需 2N6756 符号锚点或先修这两个样本的顶层器件覆盖/命名，再做 4-pin incident jaccard 搜索。
3. **12 变压器（2 个）**：需要 TSC type12 记录的绕组→节点配对与 L/K 字段；oracle 已给出
   L+L+K 目标形态，可作为对账。
4. **85 OP-07C（1 个）**：PDB 已给 8-pin 名称（In-/In+/V-/V+/Out 等），但缺 5-pin 符号坐标与
   TSC 内模型子电路名；需要符号模板或可用的 OP-07C 子电路名。
5. **17 CCCS（不在 10 内）**：增益 0.8 已解码，缺控制电压源名；先修该字段，再生成 F+0V。

## 5. 复现

```powershell
cd D:\MyProjects\AI\SpiceHappy\SpiceHappy
node_modules\.bin\tsx.cmd audit\scratch\fix-tsc-last12\survey-round4.ts
# total=1482 ok=1368 errors=102；JSON 在 audit/scratch/fix-tsc-last12/survey-round4.json
```

筛选口径：错误信息含 `typeId=(36|89|12|17|85)` 的文件为"含未映射类型"；若该文件所有
错误都只来自这些类型，则计入 10。
